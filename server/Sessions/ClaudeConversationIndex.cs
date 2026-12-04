using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Hangar.Server.Sessions;

/// <summary>
/// One of Claude Code's own conversations on this machine, as the search lists it: enough to find it
/// again and to resume it in its folder (<c>claude --resume &lt;id&gt;</c>).
/// </summary>
public sealed record ClaudeConversation(
    /// <summary>Claude's session id: the transcript's file name.</summary>
    string Id,
    /// <summary>The folder it was started in, as Claude recorded it.</summary>
    string WorkingDirectory,
    /// <summary>The name it was given (<c>--name</c>, <c>/rename</c>), or Claude's own summary. Null for neither.</summary>
    string? Title,
    /// <summary>The first thing the user said, cut to a line or two.</summary>
    string? FirstPrompt,
    /// <summary>The latest thing the user said, as Claude keeps it for <c>/resume</c>.</summary>
    string? LastPrompt,
    string? GitBranch,
    DateTimeOffset? StartedAt,
    /// <summary>When the transcript was last written.</summary>
    DateTimeOffset UpdatedAt,
    long Size);

/// <summary>
/// Every conversation in Claude Code's transcripts (<c>~/.claude/projects/&lt;folder&gt;/&lt;id&gt;.jsonl</c>),
/// whether or not Hangar ever had a session for it. This is what lets a conversation come back after
/// Hangar has lost its own record of it, for example to a sessions file a power cut destroyed, or that
/// was only ever run from a plain terminal.
/// </summary>
/// <remarks>
/// The transcripts add up to gigabytes, so only the head and the tail of each are read: the head for
/// where and when it started and what it opened with, the tail for its latest name and prompt (both are
/// re-appended as the conversation goes on). Each answer is kept until the file's length or write time
/// changes, so after the first listing only the conversations that moved are read again.
/// </remarks>
public static class ClaudeConversationIndex
{
    /// <summary>How much of each end of a transcript is read. Long tool outputs aside, a few turns fit.</summary>
    private const int Window = 256 * 1024;
    private const int MaxPrompt = 300;

    private static readonly ConcurrentDictionary<string, (long Length, DateTime Written, ClaudeConversation? Entry)> Cache =
        new(StringComparer.OrdinalIgnoreCase);

    /// <summary>All conversations with anything said in them, the most recently written first.</summary>
    public static List<ClaudeConversation> List()
    {
        var root = ClaudeProjectData.ProjectsDir();
        if (!Directory.Exists(root)) return [];
        // Only each folder's own transcripts: the <id>/ directories beside them hold subagents' and
        // tool results, which are parts of a conversation, not conversations.
        var files = Directory.EnumerateDirectories(root)
            .SelectMany(d =>
            {
                try { return Directory.EnumerateFiles(d, "*.jsonl", SearchOption.TopDirectoryOnly); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return []; }
            })
            .ToList();

        var found = new ConcurrentBag<ClaudeConversation>();
        Parallel.ForEach(files, new ParallelOptions { MaxDegreeOfParallelism = 4 }, path =>
        {
            if (Cached(path) is { } c) found.Add(c);
        });

        // Forget files that are gone, so a pruned folder doesn't keep its entries for the life of the process.
        var present = files.ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var key in Cache.Keys)
            if (!present.Contains(key)) Cache.TryRemove(key, out _);

        return found.OrderByDescending(c => c.UpdatedAt).ToList();
    }

    private static ClaudeConversation? Cached(string path)
    {
        FileInfo info;
        try
        {
            info = new FileInfo(path);
            if (!info.Exists) return null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }

        if (Cache.TryGetValue(path, out var c) && c.Length == info.Length && c.Written == info.LastWriteTimeUtc)
            return c.Entry;
        ClaudeConversation? entry;
        try { entry = Read(path, info); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; } // not cached: try again next time
        Cache[path] = (info.Length, info.LastWriteTimeUtc, entry);
        return entry;
    }

    /// <summary>What one transcript says about its conversation; null when it holds no conversation at all.</summary>
    internal static ClaudeConversation? Read(string path, FileInfo info)
    {
        var id = Path.GetFileNameWithoutExtension(path);
        string? cwd = null, branch = null, first = null, title = null, summary = null, last = null;
        DateTimeOffset? started = null;

        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var length = fs.Length;

        // Head: the first lines that name the folder, the branch and the opening prompt.
        var head = ReadAt(fs, 0, (int)Math.Min(length, length <= 2L * Window ? length : Window));
        foreach (var line in Lines(head, skipFirst: false, fromEnd: false))
        {
            using var doc = Parse(line);
            if (doc is null) continue;
            var d = doc.RootElement;
            cwd ??= Str(d, "cwd");
            branch ??= Str(d, "gitBranch");
            if (started is null && Str(d, "timestamp") is { } ts
                && DateTimeOffset.TryParse(ts, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t))
                started = t;
            switch (Str(d, "type"))
            {
                case "user" when first is null: first = Prompt(d); break;
                case "custom-title": title = Str(d, "customTitle") ?? title; break;
                case "summary": summary ??= Str(d, "summary"); break;
                case "last-prompt": last = Str(d, "lastPrompt") ?? last; break;
            }
        }

        // Tail: the latest name and prompt, read from the end back. A short file was read whole above.
        if (length > 2L * Window)
        {
            var tail = ReadAt(fs, length - Window, Window);
            string? tailTitle = null, tailLast = null;
            foreach (var line in Lines(tail, skipFirst: true, fromEnd: true))
            {
                if (tailTitle is not null && tailLast is not null) break;
                // Cheap test before a parse: most of a tail is tool output that names neither.
                if (line.Span.IndexOf(TitleMark) < 0 && line.Span.IndexOf(LastPromptMark) < 0) continue;
                using var doc = Parse(line);
                if (doc is null) continue;
                var d = doc.RootElement;
                switch (Str(d, "type"))
                {
                    case "custom-title": tailTitle ??= Str(d, "customTitle"); break;
                    case "last-prompt": tailLast ??= Str(d, "lastPrompt"); break;
                }
            }
            title = tailTitle ?? title;
            last = tailLast ?? last;
        }

        // Nothing said and nowhere to resume it: a transcript Claude started and never used.
        if (cwd is null || (first is null && last is null)) return null;
        return new ClaudeConversation(
            id, cwd, Cut(title ?? summary), Cut(first), Cut(last), branch, started,
            new DateTimeOffset(info.LastWriteTimeUtc, TimeSpan.Zero), length);
    }

    private static byte[] ReadAt(FileStream fs, long at, int count)
    {
        var buf = new byte[count];
        fs.Position = at;
        var got = 0;
        while (got < count)
        {
            var n = fs.Read(buf, got, count - got);
            if (n == 0) break;
            got += n;
        }
        return got == count ? buf : buf[..got];
    }

    /// <summary>
    /// The complete lines in a window. <paramref name="skipFirst"/> drops the first, which a window
    /// starting mid-file cuts; the last line of a window ending mid-file fails to parse and is skipped.
    /// </summary>
    private static IEnumerable<ReadOnlyMemory<byte>> Lines(byte[] buf, bool skipFirst, bool fromEnd)
    {
        var lines = new List<ReadOnlyMemory<byte>>();
        var start = 0;
        if (skipFirst)
        {
            var nl = Array.IndexOf(buf, (byte)'\n');
            start = nl < 0 ? buf.Length : nl + 1;
        }
        for (var i = start; i < buf.Length; i++)
        {
            if (buf[i] != '\n') continue;
            if (i > start) lines.Add(buf.AsMemory(start, i - start));
            start = i + 1;
        }
        if (start < buf.Length) lines.Add(buf.AsMemory(start));
        if (fromEnd) lines.Reverse();
        return lines;
    }

    private static ReadOnlySpan<byte> TitleMark => "\"custom-title\""u8;
    private static ReadOnlySpan<byte> LastPromptMark => "\"last-prompt\""u8;

    private static JsonDocument? Parse(ReadOnlyMemory<byte> line)
    {
        try { return JsonDocument.Parse(line); }
        catch (JsonException) { return null; }
    }

    /// <summary>
    /// The text of a user record that the user actually typed. Tool results, Claude Code's own
    /// injections (<c>isMeta</c>) and slash-command echoes are records of type "user" too, and are not.
    /// </summary>
    private static string? Prompt(JsonElement d)
    {
        if (d.TryGetProperty("isMeta", out var meta) && meta.ValueKind == JsonValueKind.True) return null;
        if (!d.TryGetProperty("message", out var msg) || msg.ValueKind != JsonValueKind.Object) return null;
        if (!msg.TryGetProperty("content", out var content)) return null;
        string? text = null;
        if (content.ValueKind == JsonValueKind.String) text = JsonText.Get(content);
        else if (content.ValueKind == JsonValueKind.Array)
            foreach (var b in content.EnumerateArray())
                if (b.ValueKind == JsonValueKind.Object && Str(b, "type") == "text") { text = Str(b, "text"); break; }
        if (string.IsNullOrWhiteSpace(text)) return null;
        // A slash command is recorded as tags; what was typed was "/name args".
        if (CommandName.Match(text) is { Success: true } cmd)
        {
            var args = CommandArgs.Match(text) is { Success: true } a ? a.Groups[1].Value.Trim() : "";
            var name = cmd.Groups[1].Value.Trim();
            return args.Length == 0 ? name : $"{name} {args}";
        }
        text = Wrapper.Replace(text, " ").Trim();
        if (text.Length == 0 || text.StartsWith('<') || text.StartsWith("Caveat:", StringComparison.Ordinal)) return null;
        return text;
    }

    // Tags a client wraps pasted text in; what's inside them is the prompt.
    private static readonly Regex Wrapper = new("</?pasted_content[^>]*>", RegexOptions.Compiled);
    private static readonly Regex CommandName = new("<command-name>(.*?)</command-name>", RegexOptions.Compiled | RegexOptions.Singleline);
    private static readonly Regex CommandArgs = new("<command-args>(.*?)</command-args>", RegexOptions.Compiled | RegexOptions.Singleline);
    private static readonly Regex Spaces = new(@"\s+", RegexOptions.Compiled);

    private static string? Cut(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        text = Spaces.Replace(text, " ").Trim();
        return text.Length <= MaxPrompt ? text : text[..MaxPrompt] + "…";
    }

    private static string? Str(JsonElement obj, string name) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
            ? JsonText.Get(v)
            : null;
}
