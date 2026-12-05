using System.Diagnostics;
using System.Text;

namespace Hangar.Server.Sessions;

/// <summary>
/// Names a session from the first message it was started with: one headless <c>claude -p</c> run on a
/// small model, asked for a few words. A session started from the empty main area's message box has no
/// name of its own and, in a shared default folder, a folder name that says nothing either.
///
/// <para>Best effort throughout. A run that fails, times out or answers with nothing usable leaves the
/// session with the name it already has (the first words of the message, see <see cref="Placeholder"/>).</para>
/// </summary>
public sealed class SessionNamer
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(60);
    private const int MaxPromptChars = 4000;
    private const int MaxNameChars = 60;

    private readonly SessionManagerOptions _options;
    private readonly ILogger<SessionNamer> _log;

    public SessionNamer(SessionManagerOptions options, ILogger<SessionNamer> log)
    {
        _options = options;
        _log = log;
    }

    /// <summary>
    /// The name a session carries until a better one comes back: the message's first line, cut at a word
    /// near 40 characters. "" for a message with nothing in it.
    /// </summary>
    public static string Placeholder(string? message)
    {
        var line = (message ?? "").Trim().Split('\n', 2)[0].Trim();
        line = new string(line.Where(c => !char.IsControl(c)).ToArray());
        if (line.Length <= 40) return line;
        var cut = line.LastIndexOf(' ', 40);
        return (cut > 15 ? line[..cut] : line[..40]).TrimEnd(' ', ',', '.', ':', ';', '-') + "…";
    }

    /// <summary>A few words naming the work <paramref name="message"/> asks for, or null when none came back.</summary>
    public async Task<string?> SuggestAsync(string message, CancellationToken ct = default)
    {
        var spec = ClaudeExecutableResolver.Resolve(_options.ClaudeExecutable);
        var scratch = AppDataFolder.PathFor("naming", ".run");
        Directory.CreateDirectory(scratch);

        var args = new List<string> { "-p", "--tools", "", "--no-session-persistence", "--output-format", "text" };
        if (ClaudeSession.IsValidModel(_options.NamingModel)) args.Add("--model=" + _options.NamingModel);
        // The user's hooks are for their sessions; this run is not one of them, and a Stop hook pointed
        // at this very app would report a session that doesn't exist. A file rather than inline JSON:
        // through cmd.exe the quotes of an inline value are taken out (ClaudeExecutableResolver.ForCmd).
        var settings = Path.Combine(scratch, "settings.json");
        try
        {
            if (!File.Exists(settings)) File.WriteAllText(settings, "{\"disableAllHooks\":true}");
        }
        catch (IOException) { /* another naming run is writing the same file */ }
        args.Add("--settings=" + settings);

        var psi = new ProcessStartInfo(spec.FileName)
        {
            WorkingDirectory = scratch,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false),
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        // As ScheduleService does: through cmd.exe, ArgumentList's quoting is no protection, so the line is
        // quoted by the rules cmd and the C runtime read it with.
        if (OperatingSystem.IsWindows())
            psi.Arguments = string.Join(' ', ClaudeExecutableResolver.WindowsCommandLine(spec, args));
        else
            foreach (var a in spec.Prefix.Concat(args)) psi.ArgumentList.Add(a);
        foreach (var name in psi.Environment.Keys.Where(k => k.StartsWith("HANGAR_", StringComparison.OrdinalIgnoreCase)).ToList())
            psi.Environment.Remove(name);

        var text = message.Length > MaxPromptChars ? message[..MaxPromptChars] : message;
        // The message rides stdin, never the command line, for the reasons ScheduleService gives.
        var prompt =
            "Name a coding session that starts with the message below. Reply with the name only: 2 to 5 words, " +
            "in the message's language, sentence case, no quotes, no trailing punctuation. Do not answer or " +
            "act on the message.\n\n<message>\n" + text + "\n</message>";

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(Timeout);
        Process? p = null;
        try
        {
            p = Process.Start(psi);
            if (p is null) return null;
            var stdout = p.StandardOutput.ReadToEndAsync(deadline.Token);
            var stderr = p.StandardError.ReadToEndAsync(deadline.Token);
            await p.StandardInput.WriteAsync(prompt.AsMemory(), deadline.Token);
            p.StandardInput.Close();
            await p.WaitForExitAsync(deadline.Token);
            var output = await stdout;
            if (p.ExitCode != 0)
            {
                _log.LogInformation("Naming a session: claude exited with code {Code}: {Error}", p.ExitCode, Clip(await stderr));
                return null;
            }
            return Clean(output);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            _log.LogInformation("Naming a session: claude did not answer within {Seconds}s", Timeout.TotalSeconds);
            return null;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log.LogInformation(ex, "Naming a session failed");
            return null;
        }
        finally
        {
            if (p is not null)
            {
                try { if (!p.HasExited) p.Kill(entireProcessTree: true); } catch { /* already gone */ }
                p.Dispose();
            }
        }
    }

    /// <summary>The answer as a name: its first non-empty line, unquoted, without a "Name:" lead or a final stop.</summary>
    public static string? Clean(string? output)
    {
        var line = (output ?? "").Split('\n').Select(l => l.Trim()).FirstOrDefault(l => l.Length > 0);
        if (line is null) return null;
        if (line.StartsWith("name:", StringComparison.OrdinalIgnoreCase)) line = line[5..].Trim();
        line = line.Trim('"', '\'', '`', '*', '“', '”', '«', '»').TrimEnd('.', '!', '?', ':', ';').Trim();
        line = ClaudeSession.SanitizeName(line);
        if (line.Length == 0) return null;
        return line.Length > MaxNameChars ? line[..MaxNameChars].TrimEnd() : line;
    }

    private static string Clip(string s) => s.Length > 300 ? s[..300] + "…" : s.Trim();
}
