using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using Hangar.Server.Auth;
using Microsoft.Extensions.Hosting.WindowsServices;

namespace Hangar.Server.FileSystem;

/// <summary>
/// Hands a file on this machine's disk to this machine's desktop: shows it selected in the file manager
/// (Explorer, Finder) or opens it in the app the system has for it. Only worth offering to a person sitting
/// at this machine — the window opens here, on this desktop, not in front of whoever clicked — so both the
/// offer (<c>GET /api/desktop</c>) and the actions answer only a browser on this machine.
/// </summary>
/// <remarks>
/// <para>"On this machine" is <see cref="FromThisMachine"/>: looser than <see cref="LocalRequest"/>, which is
/// the gate for an instance with no password and is held that strictly for it. Here the caller is already
/// signed in (the token middleware sits in front of all of <c>/api</c>), and the question is only where their
/// screen is. So a browser on this machine that reaches it by its LAN or tailnet address counts as well as
/// one on <c>localhost</c>, and so does one behind a reverse proxy on the home network or tailnet that says
/// it is forwarding for this machine.</para>
/// <para>Opening a file runs whatever the system has registered for it, and for a program that is the
/// program itself. Hangar won't do that from a click in a browser (<see cref="IsProgram"/>): showing it in
/// the file manager is always offered, and running it is one double-click from there.</para>
/// </remarks>
public static class DesktopShell
{
    // What runs rather than opens, on any of the three: Windows executes (or installs, or merges into the
    // registry) the first lot on a double-click, on top of whatever PATHEXT names (an installed Python adds
    // .py to it); `open` on an .app bundle launches it, a .command or .tool runs in Terminal, and Wine makes
    // an .exe run on Linux too. One list for all, since a name that is a program anywhere is no document.
    private static readonly HashSet<string> Programs = new(StringComparer.OrdinalIgnoreCase)
    {
        ".exe", ".com", ".bat", ".cmd", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".wsc", ".sct", ".msc",
        ".msi", ".msp", ".scr", ".pif", ".cpl", ".hta", ".lnk", ".url", ".reg", ".inf", ".chm", ".gadget",
        ".appref-ms", ".application", ".jar", ".ps1", ".psm1", ".py", ".pyw", ".pyz", ".appx", ".msix",
        ".appxbundle", ".msixbundle", ".settingcontent-ms", ".library-ms", ".search-ms", ".searchconnector-ms",
        ".diagcab", ".scf",
        ".app", ".command", ".tool", ".sh", ".bash", ".zsh", ".csh", ".fish", ".pkg", ".mpkg", ".dmg",
        ".prefpane", ".fileloc", ".inetloc", ".webloc", ".desktop", ".run", ".appimage", ".terminal",
        ".workflow", ".scpt", ".applescript",
    };

    private static readonly Lazy<HashSet<string>> PathExt = new(() => new HashSet<string>(
        (Environment.GetEnvironmentVariable("PATHEXT") ?? "")
            .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries),
        StringComparer.OrdinalIgnoreCase));

    private static readonly Lazy<bool> HasDesktop = new(() =>
    {
        // A Windows service runs in session 0, which has no desktop anyone can see.
        if (OperatingSystem.IsWindows()) return !WindowsServiceHelpers.IsWindowsService();
        if (OperatingSystem.IsMacOS()) return true;
        // Linux: only under a graphical session (a tray started from one), never a headless daemon.
        return !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("DISPLAY"))
               || !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("WAYLAND_DISPLAY"));
    });

    /// <summary>What the page needs to offer the actions: whether they work for this caller, and what to call them.</summary>
    public static object Describe(HttpContext ctx) => new
    {
        available = Available(ctx),
        os = OperatingSystem.IsWindows() ? "windows" : OperatingSystem.IsMacOS() ? "macos" : "linux",
    };

    public static bool Available(HttpContext ctx) => HasDesktop.Value && FromThisMachine(ctx);

    /// <summary>
    /// Whether the browser that sent this runs on this machine: it connects from loopback or from one of this
    /// machine's own addresses, or a reverse proxy on a private network says it is forwarding for one of them.
    /// </summary>
    /// <remarks>
    /// The proxy case is the PC reached by its public name (<c>https://hangar.example</c>) from a browser on that
    /// PC, with Caddy on another box of the home network in between: the connection is the proxy's, and only
    /// the address it appended to <c>X-Forwarded-For</c> (or <c>Forwarded: for=</c>) says whose screen this is.
    /// A forwarded loopback address counts only from a proxy on this machine, since on any other it is that
    /// machine's own. Anyone on the network could send such a header straight here, but only once signed in,
    /// and then they hold a terminal on this machine anyway: this decides where a window would appear, not
    /// who may act.
    /// </remarks>
    public static bool FromThisMachine(HttpContext ctx)
    {
        // A paired node calling, or relaying its own visitor: from this machine, perhaps (a second instance, a
        // WSL or container peer), but for someone who is at that node, not here.
        if (TokenAuthMiddleware.PeerOf(ctx) is not null || ctx.Request.Headers.ContainsKey(Nodes.NodeProxy.ViaHeader))
            return false;
        if (ctx.Connection.RemoteIpAddress is not { } connected) return false;
        var remote = Plain(connected);
        var direct = IPAddress.IsLoopback(remote) || IsOwnAddress(remote);

        if (!LocalRequest.ProxyHeaders.Any(header => ctx.Request.Headers.ContainsKey(header))) return direct;
        if (!direct && !IsPrivate(remote)) return false;
        if (LoginThrottle.ForwardedClient(ctx.Request) is not { } forwarded) return false;
        var client = Plain(forwarded);
        return IPAddress.IsLoopback(client) ? direct : IsOwnAddress(client);
    }

    private static IPAddress Plain(IPAddress address) => address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;

    private static bool IsOwnAddress(IPAddress remote)
    {
        try
        {
            foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (nic.OperationalStatus != OperationalStatus.Up) continue;
                foreach (var address in nic.GetIPProperties().UnicastAddresses)
                {
                    var own = Plain(address.Address);
                    // Link-local IPv6 carries a scope id the remote end may not; compare the address alone.
                    if (own.AddressFamily == remote.AddressFamily
                        && own.GetAddressBytes().AsSpan().SequenceEqual(remote.GetAddressBytes()))
                        return true;
                }
            }
        }
        catch (NetworkInformationException) { }
        return false;
    }

    /// <summary>A home or tailnet address: RFC 1918, CGNAT (100.64/10, where Tailscale lives), link-local, IPv6 ULA.</summary>
    private static bool IsPrivate(IPAddress address)
    {
        var b = address.GetAddressBytes();
        if (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
            return b[0] == 10 || (b[0] == 172 && (b[1] & 0xF0) == 16) || (b[0] == 192 && b[1] == 168)
                   || (b[0] == 100 && (b[1] & 0xC0) == 64) || (b[0] == 169 && b[1] == 254);
        return (b[0] & 0xFE) == 0xFC || address.IsIPv6LinkLocal;
    }

    /// <summary>
    /// Whether opening this file or folder would run something: by its own name, by the name of what a link
    /// points at, and off Windows by an execute bit (`open` runs an executable file in Terminal).
    /// </summary>
    public static bool IsProgram(string full)
    {
        if (IsProgramName(full)) return true;
        try
        {
            FileSystemInfo info = Directory.Exists(full) ? new DirectoryInfo(full) : new FileInfo(full);
            if (info.LinkTarget is not null)
            {
                var target = info.ResolveLinkTarget(returnFinalTarget: true);
                if (target is null || IsProgramName(target.FullName)) return true;
                info = target;
            }
            if (!OperatingSystem.IsWindows() && info is FileInfo file
                && (file.UnixFileMode & (UnixFileMode.UserExecute | UnixFileMode.GroupExecute | UnixFileMode.OtherExecute)) != 0)
                return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return true; // can't tell, so don't
        }
        return false;
    }

    private static bool IsProgramName(string path)
    {
        var ext = Path.GetExtension(path.TrimEnd('/', '\\'));
        return !string.IsNullOrEmpty(ext)
               && (Programs.Contains(ext) || (OperatingSystem.IsWindows() && PathExt.Value.Contains(ext)));
    }

    /// <summary>Show a file or folder selected in its folder, in Explorer, Finder or the file manager.</summary>
    public static string? Reveal(string full)
    {
        if (OperatingSystem.IsWindows())
        {
            // A drive has no folder to be selected in: it opens on its own.
            if (Path.GetPathRoot(full) is { } root && root.Equals(full, StringComparison.OrdinalIgnoreCase))
                return Start(new ProcessStartInfo("explorer.exe", $"\"{full}\"") { UseShellExecute = false });
            // explorer.exe parses its own command line: "/select," then the path, quoted as a whole. A
            // Windows path can't hold a quote, so there is nothing to escape.
            return Start(new ProcessStartInfo("explorer.exe", $"/select,\"{full}\"") { UseShellExecute = false });
        }
        if (OperatingSystem.IsMacOS())
            return Start(Psi("open", "-R", full));

        // Linux: the freedesktop file-manager interface selects the item (Nautilus, Dolphin, Nemo, Thunar…);
        // with none listening, the folder opens instead.
        // Built by hand: Uri would read a '#' or '?' in a name as the start of a fragment or a query.
        var uri = "file://" + string.Join('/', full.Split('/').Select(Uri.EscapeDataString));
        if (Run(Psi("gdbus", "call", "--session", "--dest", "org.freedesktop.FileManager1",
                "--object-path", "/org/freedesktop/FileManager1",
                "--method", "org.freedesktop.FileManager1.ShowItems", $"['{uri.Replace("'", "%27")}']", "")))
            return null;
        var folder = Directory.Exists(full) ? full : Path.GetDirectoryName(full) ?? full;
        return Start(Psi("xdg-open", folder));
    }

    /// <summary>Open a file in its default app, or a folder in the file manager.</summary>
    public static string? Open(string full)
    {
        if (OperatingSystem.IsWindows())
            return Start(new ProcessStartInfo(full)
            {
                UseShellExecute = true,
                WorkingDirectory = Directory.Exists(full) ? full : Path.GetDirectoryName(full) ?? "",
            });
        return Start(Psi(OperatingSystem.IsMacOS() ? "open" : "xdg-open", full));
    }

    private static ProcessStartInfo Psi(string file, params string[] args)
    {
        var psi = new ProcessStartInfo(file) { UseShellExecute = false, CreateNoWindow = true };
        foreach (var arg in args) psi.ArgumentList.Add(arg);
        return psi;
    }

    // Started and let go: the file manager or app lives on after this. Null on success, else the reason.
    private static string? Start(ProcessStartInfo psi)
    {
        try
        {
            using var _ = Process.Start(psi);
            return null;
        }
        catch (Exception e)
        {
            return e.Message;
        }
    }

    // Run to the end (briefly), for a helper whose answer decides what to try next.
    private static bool Run(ProcessStartInfo psi)
    {
        try
        {
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            using var p = Process.Start(psi);
            if (p is null) return false;
            if (!p.WaitForExit(3000))
            {
                try { p.Kill(); } catch { }
                return false;
            }
            return p.ExitCode == 0;
        }
        catch
        {
            return false;
        }
    }
}
