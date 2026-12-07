using System.Collections.Concurrent;
using System.Text.RegularExpressions;
using Hangar.Server.FileSystem;

namespace Hangar.Server.Sessions;

/// <summary>
/// The notes the user keeps on a session — what is left to do, what to ask about, where the work was
/// left — as a plain Markdown file, <c>.hangar/notes/&lt;conversation&gt;.md</c> under its working
/// directory. Plain Markdown so it is a file like any other: Claude can be pointed at it with
/// <c>@.hangar/notes/….md</c>, and the session's own Files tab opens it too.
///
/// <para>Keyed by <b>Claude's conversation id</b>, for the reason <see cref="ChatMarkStore"/> gives: a
/// reopen mints a new session id, and the notes are about the work, which the resumed conversation
/// carries on. A session younger than its first hook has no conversation id yet and writes under
/// <c>session-&lt;id&gt;</c>, which <see cref="Rekey"/> moves onto the conversation the moment it arrives
/// (and onto the next one after a <c>/clear</c>, as a pin moves). The file outlives the session: a
/// closed session's notes stay editable, and one taken out of the list keeps them for its Recent entry
/// and for whichever session resumes that conversation next.</para>
/// </summary>
public static partial class SessionNoteStore
{
    /// <summary>The most a session's notes may hold, in characters.</summary>
    public const int MaxChars = 256 * 1024;

    private const string Dir = SessionDataFolder.Name + "/notes";
    private const int PreviewLines = 3;
    private const int PreviewChars = 240;

    private static readonly object _gate = new();

    [GeneratedRegex("^[A-Za-z0-9_-]{1,64}$")]
    private static partial Regex SessionIdPattern();

    /// <summary>
    /// The file name (without <c>.md</c>) a session's notes are kept under: its conversation's id once
    /// there is one, else its own id. Null for an id that could not be a file name of ours.
    /// </summary>
    public static string? KeyFor(string sessionId, string? conversationId) =>
        ClaudeProjectData.IsConversationId(conversationId) ? conversationId
        : SessionIdPattern().IsMatch(sessionId) ? "session-" + sessionId
        : null;

    /// <summary>Whether <paramref name="key"/> is a key <see cref="KeyFor"/> could have made.</summary>
    public static bool IsKey(string? key) =>
        key is not null
        && (ClaudeProjectData.IsConversationId(key)
            || (key.StartsWith("session-", StringComparison.Ordinal) && SessionIdPattern().IsMatch(key["session-".Length..])));

    private static string RelPathFor(string key) => $"{Dir}/{key}.md";

    private static string? FullPathFor(string workingDirectory, string key) =>
        IsKey(key) ? SessionFileBrowser.ResolveSafe(workingDirectory, RelPathFor(key)) : null;

    // Where a write may go: a folder that is still there. A closed session's folder may have been
    // deleted since, and writing its notes must not bring the whole path back to hold them.
    private static string? WritablePathFor(string workingDirectory, string key) =>
        Directory.Exists(workingDirectory) ? FullPathFor(workingDirectory, key) : null;

    /// <summary>The notes as written, or null when there are none.</summary>
    public static string? Read(string workingDirectory, string key) =>
        IsKey(key) ? SessionFileBrowser.ReadTextSafe(workingDirectory, RelPathFor(key)) : null;

    /// <summary>
    /// When the notes were last written (Unix ms), or 0 when there are none. Every write moves it on
    /// (see <see cref="Write"/>), so it doubles as the revision a browser saves against.
    /// </summary>
    public static long Revision(string workingDirectory, string key)
    {
        var full = FullPathFor(workingDirectory, key);
        return full is null ? 0 : RevisionOf(full);
    }

    private static long RevisionOf(string full)
    {
        try
        {
            var fi = new FileInfo(full);
            return fi.Exists ? new DateTimeOffset(fi.LastWriteTimeUtc).ToUnixTimeMilliseconds() : 0;
        }
        catch { return 0; }
    }

    /// <summary>The outcome of a <see cref="Write"/>: whether it was saved, and the revision now on disk.</summary>
    public readonly record struct WriteResult(bool Saved, bool Conflict, long Rev);

    /// <summary>
    /// Replace the notes, or forget them when <paramref name="text"/> is blank. With
    /// <paramref name="baseRev"/> the write only goes ahead when the notes are still at that revision —
    /// another device, or Claude, may have written since the caller last read them — and answers
    /// <c>Conflict</c> otherwise. Written to a temp file and moved over, so a reader never sees half of
    /// it; the new revision is always later than the one it replaced, even within the same millisecond.
    /// </summary>
    public static WriteResult Write(string workingDirectory, string key, string? text, long? baseRev = null)
    {
        var full = WritablePathFor(workingDirectory, key);
        if (full is null) return new(false, false, 0);
        lock (_gate)
        {
            var before = RevisionOf(full);
            if (baseRev is { } expected && expected != before) return new(false, true, before);
            return WriteLocked(full, text, before);
        }
    }

    /// <summary>
    /// Add <paramref name="text"/> at the end of the notes, a blank line after what is there — what
    /// Claude does when told to note something down.
    /// </summary>
    public static WriteResult Append(string workingDirectory, string key, string text)
    {
        var full = WritablePathFor(workingDirectory, key);
        if (full is null) return new(false, false, 0);
        lock (_gate)
        {
            var before = RevisionOf(full);
            var current = before == 0 ? "" : ReadFull(full) ?? "";
            var joined = current.TrimEnd().Length == 0 ? text.Trim('\r', '\n') : current.TrimEnd() + "\n\n" + text.Trim('\r', '\n');
            if (joined.Length > MaxChars) return new(false, false, before);
            return WriteLocked(full, joined + "\n", before);
        }
    }

    private static WriteResult WriteLocked(string full, string? text, long before)
    {
        var tmp = full + ".tmp";
        try
        {
            if (string.IsNullOrWhiteSpace(text))
            {
                if (File.Exists(full)) File.Delete(full);
                _previews.TryRemove(full, out _);
                return new(true, false, 0);
            }
            var dir = Path.GetDirectoryName(full)!;
            Directory.CreateDirectory(dir);
            SessionDataFolder.Claim(dir);
            StateFile.WriteFlushed(tmp, System.Text.Encoding.UTF8.GetBytes(text));
            File.Move(tmp, full, overwrite: true);
            // Two saves inside one millisecond would otherwise share a revision, and a browser holding
            // the first would take the second for its own.
            var after = RevisionOf(full);
            if (after <= before)
            {
                File.SetLastWriteTimeUtc(full, DateTimeOffset.FromUnixTimeMilliseconds(before + 1).UtcDateTime);
                after = before + 1;
            }
            return new(true, false, after);
        }
        catch
        {
            try { File.Delete(tmp); } catch { /* best-effort */ }
            return new(false, false, before);
        }
    }

    private static string? ReadFull(string full)
    {
        try { return File.Exists(full) ? File.ReadAllText(full) : null; } catch { return null; }
    }

    /// <summary>
    /// Move the notes kept under one key onto another: a session's own-id notes onto its conversation
    /// once that is known, or a conversation's onto the one a <c>/clear</c> moved on to. When both have
    /// notes, the moved ones go after what is there rather than over it — or, without
    /// <paramref name="merge"/>, stay where they are.
    /// </summary>
    public static void Rekey(string workingDirectory, string? from, string? to, bool merge = true)
    {
        if (from is null || to is null || from == to) return;
        var src = FullPathFor(workingDirectory, from);
        var dst = FullPathFor(workingDirectory, to);
        if (src is null || dst is null) return;
        lock (_gate)
        {
            try
            {
                if (!File.Exists(src)) return;
                if (!merge && File.Exists(dst)) return;
                var moved = File.ReadAllText(src);
                if (File.Exists(dst))
                {
                    var there = File.ReadAllText(dst);
                    if (there.TrimEnd().Length > 0 && moved.Trim().Length > 0)
                        moved = there.TrimEnd() + "\n\n" + moved.TrimStart('\r', '\n');
                    else if (moved.Trim().Length == 0)
                        moved = there;
                }
                var result = WriteLocked(dst, moved, RevisionOf(dst));
                if (result.Saved) File.Delete(src);
                _previews.TryRemove(src, out _);
            }
            catch { /* best-effort: the notes stay where they were */ }
        }
    }

    private sealed record Preview(long WriteTicks, long Length, string? Text);

    private static readonly ConcurrentDictionary<string, Preview> _previews = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// The notes' revision and their first few lines, for the mark on the session's row and its
    /// tooltip: (0, null) when there are none. Asked for every session on every ~1s tick of the hub,
    /// so the preview is cached by the file's last-write time and size, as
    /// <see cref="ChatMarkStore.OpenTodos"/> is.
    /// </summary>
    public static (long Rev, string? Preview) Summary(string workingDirectory, string? key)
    {
        if (key is null) return (0, null);
        var full = FullPathFor(workingDirectory, key);
        if (full is null) return (0, null);
        FileInfo fi;
        try
        {
            fi = new FileInfo(full);
            if (!fi.Exists)
            {
                _previews.TryRemove(full, out _);
                return (0, null);
            }
        }
        catch { return (0, null); }

        var rev = new DateTimeOffset(fi.LastWriteTimeUtc).ToUnixTimeMilliseconds();
        var ticks = fi.LastWriteTimeUtc.Ticks;
        if (_previews.TryGetValue(full, out var cached) && cached.WriteTicks == ticks && cached.Length == fi.Length)
            return (rev, cached.Text);
        var preview = PreviewOf(ReadFull(full));
        _previews[full] = new Preview(ticks, fi.Length, preview);
        return (rev, preview);
    }

    /// <summary>The first few lines that say something, cut short; null for notes that say nothing.</summary>
    public static string? PreviewOf(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        var lines = text.Split('\n')
            .Select(l => l.TrimEnd('\r').TrimEnd())
            .Where(l => l.Trim().Length > 0)
            .Take(PreviewLines)
            .ToList();
        if (lines.Count == 0) return null;
        var joined = string.Join("\n", lines);
        return joined.Length > PreviewChars ? joined[..PreviewChars].TrimEnd() + "…" : joined;
    }

    /// <summary>A note found by <see cref="ListIn"/>: its key, revision and text.</summary>
    public sealed record Found(string Key, long Rev, string Text);

    /// <summary>
    /// Every note kept in <paramref name="workingDirectory"/>, for the session search and the Recent
    /// tab. Text is cut at <paramref name="maxChars"/>: it is searched, not edited, from here.
    /// </summary>
    public static IEnumerable<Found> ListIn(string workingDirectory, int maxChars)
    {
        var dir = SessionFileBrowser.ResolveSafe(workingDirectory, Dir);
        if (dir is null) yield break;
        string[] files;
        try { files = Directory.Exists(dir) ? Directory.GetFiles(dir, "*.md") : []; }
        catch { yield break; }
        foreach (var file in files)
        {
            var key = Path.GetFileNameWithoutExtension(file);
            if (!IsKey(key)) continue;
            var text = ReadFull(file);
            if (string.IsNullOrWhiteSpace(text)) continue;
            yield return new Found(key, RevisionOf(file), text.Length > maxChars ? text[..maxChars] : text);
        }
    }
}
