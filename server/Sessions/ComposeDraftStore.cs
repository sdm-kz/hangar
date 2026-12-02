using Hangar.Server.FileSystem;

namespace Hangar.Server.Sessions;

/// <summary>
/// The message being written in a session's Compose window and not sent or postponed yet, in
/// <c>.hangar/compose/&lt;id&gt;.json</c> under its working directory — so a long prompt survives a page
/// reload, and is there to carry on with when the session is opened on another device. The file is the
/// browser's own (<c>{ text, images, source }</c>, rewritten whole as it is typed): the server only
/// keeps it. Keyed by session id, as the postponed pool is, for the same reason: sessions sharing a
/// folder each have a Compose window of their own.
/// </summary>
public static class ComposeDraftStore
{
    private static readonly object _gate = new();

    private static string RelPathFor(string sessionId) => $"{SessionDataFolder.Name}/compose/{sessionId}.json";

    /// <summary>The session's unsent message as stored, or null if there is none.</summary>
    public static string? ReadJson(string workingDirectory, string sessionId) =>
        SessionFileBrowser.ReadTextSafe(workingDirectory, RelPathFor(sessionId));

    /// <summary>
    /// Replace the session's unsent message, or forget it when <paramref name="bytes"/> is null (sent,
    /// postponed, discarded or emptied). Written to a temp file and moved over, so a reader never sees
    /// half of it. False if the path escapes the folder or the write failed.
    /// </summary>
    public static bool Write(string workingDirectory, string sessionId, byte[]? bytes)
    {
        var full = SessionFileBrowser.ResolveSafe(workingDirectory, RelPathFor(sessionId));
        if (full is null) return false;
        var tmp = full + ".tmp";
        lock (_gate)
        {
            try
            {
                if (bytes is null)
                {
                    if (File.Exists(full)) File.Delete(full);
                    return true;
                }
                var dir = Path.GetDirectoryName(full)!;
                Directory.CreateDirectory(dir);
                SessionDataFolder.Claim(dir);
                StateFile.WriteFlushed(tmp, bytes);
                File.Move(tmp, full, overwrite: true);
                return true;
            }
            catch
            {
                try { File.Delete(tmp); } catch { /* best-effort */ }
                return false;
            }
        }
    }

    /// <summary>
    /// When the session's unsent message was last written (Unix ms), or 0 when there is none. Rides the
    /// session list, so a browser that holds an older one knows another device has typed since and
    /// re-reads it. Asked for every session on every ~1s tick of the hub: one stat, no read.
    /// </summary>
    public static long Revision(string workingDirectory, string sessionId)
    {
        var full = SessionFileBrowser.ResolveSafe(workingDirectory, RelPathFor(sessionId));
        if (full is null) return 0;
        try
        {
            var fi = new FileInfo(full);
            return fi.Exists ? new DateTimeOffset(fi.LastWriteTimeUtc).ToUnixTimeMilliseconds() : 0;
        }
        catch { return 0; }
    }
}
