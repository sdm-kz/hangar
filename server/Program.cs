using System.Diagnostics;
using System.IO.Compression;
using System.Text.Json;
using Hangar.Pty;
using Hangar.Server.Auth;
using Hangar.Server.Diagnostics;
using Hangar.Server.FileSystem;
using Hangar.Server.Logging;
using Hangar.Server.Push;
using Hangar.Server.Sessions;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.WindowsServices;

namespace Hangar.Server;

/// <summary>
/// The daemon: a headless web host that owns every session, store and endpoint. It has no UI of its own —
/// the browser is the UI, and the Windows tray (<c>tray\</c>) is just another client of this API. It runs
/// as the user: started at logon (scripts\register-autostart.ps1), or as a Windows service under the
/// user's own account when it has to keep running while nobody is signed in.
/// </summary>
internal static class Program
{
    // Ceiling on a previewed HTML document we will hold in memory to append the scroll bridge to.
    // Buffering costs twice this — the file, then the copy with the tag on the end — and both land
    // on the large-object heap, with nothing limiting how many previews load at once. 8 MB is still
    // far above any page a person reads; past it the file is streamed unbridged (see the endpoint).
    private const long MaxBridgedDocument = 8L * 1024 * 1024;

    // No [STAThread], on purpose: SystemEvents (below) only creates its hidden window on a thread of its
    // own — one that pumps messages — when the thread that first touches it is MTA. On an STA thread it
    // would put the window here, where nothing pumps, and a logoff would never be heard.
    private static void Main(string[] args)
    {
        // Linux and macOS: the data folder has to exist before the crash log can go in it.
        PrepareDataFolder();
        // Install the runtime-wide crash handlers before anything else runs, so any fault during
        // startup (or later, on a background thread) is written to crash.log instead of vanishing.
        CrashHandler.Install(LogDirectory());
        Update.UpdateService.CaptureServiceManager();
        ScrubLaunchingSessionEnvironment();

        var isService = OperatingSystem.IsWindows() && WindowsServiceHelpers.IsWindowsService();
        var contentRoot = ResolveContentRoot();
        var port = GetPort(contentRoot, args);
        // Where a person gets sent: the local loopback, unless Server:PublicUrl names an externally
        // reachable hostname. Clients read it from the instance file; a second launch opens it.
        var openUrl = ResolveOpenUrl(contentRoot, args, port);

        // Single instance: a second launch just opens the UI and exits. (A service can't collide with
        // itself — the SCM runs one — and has no desktop to open a browser on.)
        Mutex? mutex = null;
        if (!isService)
        {
            // Port-specific so a debug instance on another port can coexist with the live app.
            mutex = new Mutex(true, $"Hangar.SingleInstance.v1.{port}", out var isNew);
            if (!isNew)
            {
                OpenBrowser(openUrl);
                return;
            }
        }

        var app = BuildApp(args, contentRoot);

        // Register Hangar's Claude Code hooks in ~/.claude/settings.json so launched sessions report
        // their lifecycle back to /api/hooks (driving reliable busy/idle/waiting status). Opt out with
        // Hooks:Enabled=false; the app then falls back to terminal-scraping heuristics.
        // Hooks:Force overrides the "another instance is live on the registered port" guard — see
        // ClaudeHookStore.EnsureConfigured. ClaudeHookStatus keeps the outcome for the UI.
        app.Services.GetRequiredService<Sessions.ClaudeHookStatus>().Start(
            port, app.Configuration.GetValue("Hooks:Enabled", true), app.Configuration.GetValue("Hooks:Force", false));

        // Install Hangar's /hgr-* slash commands in ~/.claude/commands, refreshed on every start so they
        // match this build's self-service API. Opt out with ClaudeCommands:Enabled=false.
        if (app.Configuration.GetValue("ClaudeCommands:Enabled", true))
            Sessions.ClaudeCommandStore.EnsureInstalled(app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("ClaudeCommands"));

        // Freeze the session state file the moment anything says we're going down, so the entries stay
        // marked as running and are there to be matched against the live pty hosts on the next start.
        // ApplicationStopping covers a service stop, the tray's Stop server, the updater and Ctrl+C.
        // SessionEnding covers shutdown/logoff for a daemon started at logon, which the host never hears
        // about any other way (no console, no SCM) — and it matters, because a Windows shutdown kills the
        // claude children before we get there, and each of those deaths would otherwise persist "not
        // running". A service gets its stop from the SCM instead.
        {
            var sessionManager = app.Services.GetRequiredService<SessionManager>();
            app.Lifetime.ApplicationStopping.Register(sessionManager.BeginShutdown);
            if (!isService && OperatingSystem.IsWindows())
                Microsoft.Win32.SystemEvents.SessionEnding += (_, _) => sessionManager.BeginShutdown();
        }

        var resumeSessions = app.Configuration.GetValue("Sessions:ResumeOnStart", true);
        if (args.Contains("--resume-sessions", StringComparer.OrdinalIgnoreCase)) resumeSessions = true;
        if (args.Contains("--no-resume-sessions", StringComparer.OrdinalIgnoreCase)) resumeSessions = false;

        // Startup session recovery, in two steps that must happen in this order:
        //
        //   1. RE-ATTACH to every session whose pty host is still running. An in-app update, a
        //      redeploy, a stop of this daemon or a crash leaves those alive, and they come back with
        //      their scrollback and their in-flight conversation intact — no relaunch, no --resume.
        //   2. AUTO-RESUME whatever is genuinely gone (the machine rebooted: a ConPTY child can't
        //      survive that), relaunching each with --resume/--continue. On by default; turn it off
        //      with Sessions:ResumeOnStart=false or --no-resume-sessions, and --resume-sessions forces
        //      it on for one launch (deploy.ps1 still passes it).
        //
        // Step 1 runs even when auto-resume is off: adopting a live session is not a relaunch, and a
        // dev instance with ResumeOnStart=false still wants its own sessions back. It is also why
        // step 2 no longer finds them — which is the entire point.
        app.Lifetime.ApplicationStarted.Register(() =>
        {
            var manager = app.Services.GetRequiredService<SessionManager>();
            var startupLog = app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("Startup");
            // Off the startup path: adoption talks to each host over a pipe and resuming staggers its
            // launches, neither of which may hold up the host's startup (or the service's start
            // handshake).
            _ = Task.Run(async () =>
            {
                var ct = app.Lifetime.ApplicationStopping;
                try { await manager.AdoptRunningHostsAsync(ct); }
                catch (OperationCanceledException) { manager.MarkSettled(); return; }
                catch (Exception ex) { startupLog.LogWarning(ex, "Could not re-attach to running pty hosts"); }

                // Shell tabs come back the same way — a build or a tail left running in one is
                // exactly the thing a restart must not interrupt. There is no resume half for them:
                // a shell whose process is gone has nothing left worth relaunching.
                try { await app.Services.GetRequiredService<Sessions.Shells.ShellManager>().AdoptRunningHostsAsync(ct); }
                catch (OperationCanceledException) { manager.MarkSettled(); return; }
                catch (Exception ex) { startupLog.LogWarning(ex, "Could not re-attach to running shells"); }

                try
                {
                    if (!resumeSessions) return;
                    try { await manager.ResumePersistedAsync(ct); }
                    catch (OperationCanceledException) { /* app is shutting down */ }
                    catch (Exception ex) { startupLog.LogWarning(ex, "Could not resume sessions"); }
                }
                finally
                {
                    // Whatever happened above, the list is now as good as it is going to get, and
                    // anything waiting to act on a session being dead may go (SessionManager.Settled).
                    // In a finally, and after the early return for resumeSessions=false: a waiter left
                    // hanging by either would never run again.
                    manager.MarkSettled();
                }
            });
        });

        // The port of the instance file this run wrote, if it wrote one (see OnStarted).
        int? instancePort = null;
        app.Lifetime.ApplicationStarted.Register(() => instancePort = OnStarted(app, port, openUrl));

        // Blocks until the host stops, then disposes it. Disposal runs SessionManager.Dispose(), which
        // only DETACHES from each session's pty host — the claude processes are meant to keep running
        // past a stop of this daemon and be re-attached on the next start.
        app.Run();

        // Release the single-instance lock, then remove the instance file — in that order, and only now that
        // the host is fully disposed. A client offers to start a server the moment the file is gone, and a
        // start that still met the lock would just open a browser and exit. (Delete checks the pid, so a
        // daemon that took the lock in between keeps its own file.)
        mutex?.Dispose();
        if (instancePort is { } written) DaemonInstance.Delete(written, Environment.ProcessId);
    }

    /// <summary>
    /// The host is listening. Publish the instance file the tray (or anything else local) finds this daemon
    /// by, then say who we are running as — the first thing to read when sessions misbehave.
    /// </summary>
    /// <returns>The port the instance file was written for; null when none was.</returns>
    private static int? OnStarted(WebApplication app, int port, string openUrl)
    {
        var loggers = app.Services.GetRequiredService<ILoggerFactory>();
        CrashHandler.AttachLogger(loggers.CreateLogger("Crash"));
        var log = loggers.CreateLogger("Startup");
        log.LogInformation("Hangar started on port {Port}. Logs: {LogDir} (crash log: {CrashLog}).",
            port, LogDirectory(), CrashHandler.CrashLogPath);

        // Bound where other machines can reach it, with nothing to let them in: say why they get a 403.
        if (app.Services.GetRequiredService<TokenStore>().AuthDisabled
            && app.Urls.Where(LocalRequest.ExposedBeyondLoopback).ToList() is { Count: > 0 } exposed)
            log.LogWarning("No password is set (Auth:Password), yet this instance listens on {Urls}. Only requests " +
                           "made on this machine are answered; everyone else — through a reverse proxy too — gets a " +
                           "403 until a password is set.", string.Join(", ", exposed));

        // The instance file first, and on its own: it is what the tray is waiting for.
        int? written = null;
        var local = LoopbackUrl(app.Urls);
        if (local is null)
        {
            log.LogWarning("No instance file written: none of {Urls} is reachable on loopback, and a local client only " +
                           "sends its token to this machine. Include 0.0.0.0 or a loopback address in Server:Urls.",
                string.Join(", ", app.Urls));
        }
        else
        {
            try
            {
                using var me = Process.GetCurrentProcess();
                new DaemonInstance(
                    Environment.ProcessId,
                    local.Port,
                    LocalUrl: local.GetLeftPart(UriPartial.Authority),
                    OpenUrl: openUrl,
                    Token: app.Services.GetRequiredService<TokenStore>().LocalToken,
                    ExePath: Environment.ProcessPath,
                    BuildId: app.Services.GetRequiredService<Update.UpdateService>().Status.Current?.BuildId,
                    StartedAt: new DateTimeOffset(me.StartTime)).Write();
                written = local.Port;
            }
            catch (Exception ex)
            {
                log.LogWarning(ex, "Could not write {InstanceFile}; the tray won't find this daemon.", DaemonInstance.PathFor(local.Port));
            }
        }

        // Off the startup thread: it walks PATH, and an entry on a share that isn't there can take seconds a
        // lookup — while the other startup callbacks, session adoption among them, wait their turn.
        var claudeExecutable = app.Services.GetRequiredService<SessionManagerOptions>().ClaudeExecutable;
        _ = Task.Run(() =>
        {
            try
            {
                var environment = EnvironmentReport.Collect(claudeExecutable);
                log.LogInformation("Environment: {Summary}", environment.Summary());
                foreach (var problem in environment.Problems) log.LogWarning("Environment: {Problem}", problem);
            }
            catch (Exception ex) { log.LogWarning(ex, "Could not collect the environment report."); }
        });
        return written;
    }

    /// <summary>
    /// A loopback URL this host is really listening on, taken from the addresses it bound rather than
    /// assumed from the configured port: the instance file's token goes wherever this points, so it has to
    /// be this process. A wildcard binding (0.0.0.0, [::]) answers on loopback too. Null when every binding
    /// is some other specific address.
    /// </summary>
    private static Uri? LoopbackUrl(IEnumerable<string> addresses)
    {
        foreach (var address in addresses)
        {
            if (!Uri.TryCreate(address, UriKind.Absolute, out var uri)) continue;
            var host = uri.IsLoopback ? uri.Host
                : uri.Host == "0.0.0.0" ? "127.0.0.1"
                : uri.Host == "[::]" ? "[::1]"
                : null;
            if (host is not null) return new UriBuilder(uri) { Host = host }.Uri;
        }
        return null;
    }

    private static WebApplication BuildApp(string[] args, string contentRoot)
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            Args = args,
            ContentRootPath = contentRoot,
        });
        // This machine's own settings on top of the shipped ones (see AddLocalSettings), and the
        // environment and command line on top of both again, as they are over appsettings.json.
        builder.Configuration
            .AddLocalSettings(contentRoot)
            .AddEnvironmentVariables()
            .AddCommandLine(args);

        // Run as a Windows service when hosted by the SCM; a no-op when launched interactively.
        builder.Host.UseWindowsService(o => o.ServiceName = "Hangar");

        // A faulting hosted service (e.g. the push notifier) must NOT tear the whole host down — the
        // default is StopHost, which would take the app with it. Isolate it so one loop dying can't
        // exit the process; the fault is logged instead (and the crash handlers capture the detail).
        builder.Services.Configure<HostOptions>(o =>
            o.BackgroundServiceExceptionBehavior = BackgroundServiceExceptionBehavior.Ignore);

        // No console in the WinExe build — keep a diagnostic trail on disk.
        var logDir = LogDirectory();
        builder.Logging.AddProvider(new FileLoggerProvider(Path.Combine(logDir, "hangar.log")));
        // YARP logs every request it forwards (/n/{id}/…) at Information, URL and all — and a URL can carry a
        // preview ticket, a credential. Its warnings and errors are the part worth keeping.
        builder.Logging.AddFilter("Yarp", LogLevel.Warning);

        var urls = builder.Configuration["Server:Urls"] ?? DefaultUrls;
        builder.WebHost.UseUrls(urls.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));

        var authOptions = builder.Configuration.GetSection("Auth").Get<AuthOptions>() ?? new AuthOptions();
        var sessionOptions = builder.Configuration.GetSection("Sessions").Get<SessionManagerOptions>() ?? new SessionManagerOptions();
        var updateOptions = builder.Configuration.GetSection("Update").Get<Update.UpdateOptions>() ?? new Update.UpdateOptions();
        // A relative staging folder means one beside the install, where the settings naming it are read
        // from — as the staging scripts take it (scripts\_paths.ps1) — not the process's working
        // directory, which for a daemon started at sign-in is System32.
        if (string.IsNullOrWhiteSpace(updateOptions.StagingPath))
            updateOptions.StagingPath = new Update.UpdateOptions().StagingPath;
        else if (!Path.IsPathRooted(updateOptions.StagingPath))
            updateOptions.StagingPath = Path.GetFullPath(Path.Combine(contentRoot, updateOptions.StagingPath));
        var ptyHostOptions = builder.Configuration.GetSection("Pty").Get<Sessions.Pty.PtyHostOptions>() ?? new Sessions.Pty.PtyHostOptions();
        var scheduleOptions = builder.Configuration.GetSection("Schedules").Get<ScheduleOptions>() ?? new ScheduleOptions();
        var uiOptions = builder.Configuration.GetSection("Ui").Get<Web.UiOptions>() ?? new Web.UiOptions();

        // The URL a launched session calls back on (HANGAR_URL in its environment). Derived from the
        // bound port unless the operator pinned Sessions:SelfUrl; always loopback, since the session's
        // process runs on this machine.
        if (string.IsNullOrWhiteSpace(sessionOptions.SelfUrl))
            sessionOptions.SelfUrl = $"http://127.0.0.1:{PortFromUrls(urls)}";

        // Namespace this instance's pty pipes and state directory by the bound port, matching the
        // port-scoped single-instance mutex above. %LocalAppData%\Hangar is shared by every
        // instance on the machine, so without this a dev instance would adopt the live app's hosts —
        // and stopping a session there would stop a real one. Pty:InstanceKey overrides it.
        if (string.IsNullOrWhiteSpace(ptyHostOptions.InstanceKey))
            ptyHostOptions.InstanceKey = PortFromUrls(urls).ToString();

        builder.Services.AddSingleton(authOptions);
        builder.Services.AddSingleton<TokenStore>();
        builder.Services.AddSingleton<LoginThrottle>();
        builder.Services.AddSingleton(sessionOptions);
        builder.Services.AddSingleton(ptyHostOptions);
        // Collects Claude hook callbacks and derives live busy/waiting status; consumed by SessionManager
        // and pushed by SessionHub.
        builder.Services.AddSingleton<HookEventStore>();
        builder.Services.AddSingleton<ClaudeHookStatus>();
        builder.Services.AddSingleton<StatusLineStore>();
        builder.Services.AddSingleton<SessionManager>();
        // The session-list push hub is one instance shared as both a singleton (so the endpoint can
        // reach it) and a hosted service (so its broadcast loop runs for the app's lifetime).
        builder.Services.AddSingleton<SessionHub>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<SessionHub>());
        // Watches the update staging folder and, on request, hands off to the external updater. One
        // instance shared as a singleton (the endpoints and the hub read its status) and as a hosted
        // service (its watch loop runs for the app's lifetime).
        builder.Services.AddSingleton(updateOptions);
        builder.Services.AddSingleton<Update.UpdateService>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<Update.UpdateService>());
        // For a build made from a release: newer releases on GitHub, staged into the same folder.
        builder.Services.AddSingleton<Update.GitHubReleaseSource>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<Update.GitHubReleaseSource>());
        builder.Services.AddSingleton<RecentsStore>();
        // Pinned sessions, keyed by conversation id so a pin survives a reopen and follows the user
        // between browsers (it rides the session list as SessionInfo.Pinned).
        builder.Services.AddSingleton<PinStore>();
        builder.Services.AddSingleton<SessionNoticeStore>();
        // Sessions whose activity is paused — left out of the marks and totals above them — keyed and
        // carried the same way (SessionInfo.ActivityPaused).
        builder.Services.AddSingleton<ActivityPauseStore>();
        // How each session was last being looked at (view tab, open file tabs, tree state), keyed by
        // conversation id like the pins, so it follows the user between browsers and devices.
        builder.Services.AddSingleton<SessionUiStore>();
        // Projects: named groupings of folders, shown above the folder groups in the sessions sidebar.
        builder.Services.AddSingleton<ProjectStore>();
        // Where a session goes when it is started from the empty main area with no project picked; see
        // DefaultFolderStore. And what names such a session from its first message.
        builder.Services.AddSingleton<DefaultFolderStore>();
        builder.Services.AddSingleton<SessionNamer>();
        // Widgets: small live views a session opens on anything — their types (personal and per
        // project), the secrets their scripts use, the runner and its cache, and what their views
        // report. See docs/design/widgets.md and Widgets/WidgetEndpoints.cs.
        builder.Services.AddSingleton<Widgets.WidgetStore>();
        builder.Services.AddSingleton<Widgets.WidgetSecrets>();
        builder.Services.AddSingleton<Widgets.WidgetRunner>();
        builder.Services.AddSingleton<Widgets.WidgetLog>();
        // Session templates: named launch presets (project, folder, prompt template) for the errands
        // that come back — the New Session dialog's Templates tab starts sessions from them.
        builder.Services.AddSingleton<TemplateStore>();
        // Colour themes beyond the built-in ones: those the settings file defines (Ui:Themes) and those
        // made in the Themes dialog, which follow the user between browsers like the templates do.
        builder.Services.AddSingleton(uiOptions);
        builder.Services.AddSingleton<Web.ThemeStore>();
        // Schedules: a template plus a clock. The service is the only thing in the app that starts a
        // session without someone asking for one, so it lives here rather than in an external cron —
        // that is what lets a schedule survive a reboot and still be editable from a phone.
        builder.Services.AddSingleton(scheduleOptions);
        builder.Services.AddSingleton<ScheduleStore>();
        builder.Services.AddSingleton<ScheduleService>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<ScheduleService>());
        // Postponed auto-send: works a session's stashed messages through one per finished turn, for
        // the sessions where someone pressed play. Server-side so the queue runs with every tab closed.
        builder.Services.AddHostedService<PostponedAutoSender>();
        // Shell tabs: a plain interactive shell (cmd/PowerShell/Git Bash/WSL) in a session's folder,
        // on its own pty hosts so a build left running survives a restart of this app.
        builder.Services.AddSingleton<Sessions.Shells.ShellManager>();
        // Extra folders attached to a session's working directory, browsable from its Files panel.
        builder.Services.AddSingleton<LinkedFolderStore>();
        builder.Services.AddSingleton<PullViewStore>();
        builder.Services.AddSingleton<SessionRepoStore>();
        // Reads the title, icon and — the part a browser is not allowed to see — the framing policy of
        // a web page a session links to. The links themselves are UI state; only this needs a server.
        builder.Services.AddSingleton<Web.LinkProbeService>();
        // Short-lived, folder-scoped tickets that let a previewed HTML page load the images and
        // stylesheets sitting next to it, without handing the page anything else (see the store).
        builder.Services.AddSingleton<Web.PreviewTicketStore>();
        // Remote files tabs: the live SSH/SFTP connections behind them (in memory, secrets and all —
        // nothing secret is written down) and the host keys the user has accepted (trust on first use).
        builder.Services.AddSingleton<Remote.KnownHostStore>();
        builder.Services.AddSingleton<Remote.RemoteManager>();
        builder.Services.AddSingleton<Remote.SavedConnectionStore>();
        // Web Push: the VAPID keypair, the subscription store, and the notifier that fires a push on
        // the same attention/waiting transitions the UI shows — so alerts arrive with every tab closed.
        builder.Services.AddSingleton<VapidKeyStore>();
        builder.Services.AddSingleton<PushSubscriptionStore>();
        builder.Services.AddHostedService<PushNotifier>();
        // Other machines running Hangar (plans/multi-node.md): this node's identity, the peers it reaches and
        // the tokens it issued to the ones that reach it, pairing, and /n/{id}/… — a peer's API through here.
        var firstUrl = urls.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).FirstOrDefault() ?? "";
        builder.Services.AddSingleton(new Nodes.NodeOptions
        {
            Port = PortFromUrls(urls),
            Scheme = firstUrl.StartsWith("https:", StringComparison.OrdinalIgnoreCase) ? "https" : "http",
        });
        builder.Services.AddSingleton<Nodes.NodeIdentityStore>();
        builder.Services.AddSingleton<Nodes.PeerStore>();
        builder.Services.AddSingleton<Nodes.PeerTokenStore>();
        builder.Services.AddSingleton<Nodes.NodePairing>();
        builder.Services.AddHttpForwarder();
        builder.Services.AddSingleton<Nodes.NodeProxy>();
        // Every peer's live picture, followed from here so the browser, the tray and the push notifier get it
        // off this node's own /hub/events.
        builder.Services.AddSingleton<Nodes.NodeMesh>();
        builder.Services.AddHostedService(sp => sp.GetRequiredService<Nodes.NodeMesh>());
        builder.Services.ConfigureHttpJsonOptions(o =>
            o.SerializerOptions.Converters.Add(new System.Text.Json.Serialization.JsonStringEnumConverter()));
        // Compressed answers, for a phone or another node on a slow link: a long chat's first read is over a
        // megabyte of JSON, the UI's script bundle as much again, and both shrink several times over. Only the
        // text types (the middleware's defaults: JSON, HTML, script, CSS); a file's raw bytes, images and a
        // byte range pass as they are, and so does a peer's answer that comes through here compressed already.
        // Over HTTPS too, which the middleware leaves off for fear of BREACH: that needs another site's page
        // to send requests carrying the user's login, and here the login is a bearer token the page adds
        // itself, never a cookie the browser would attach for someone else.
        builder.Services.AddResponseCompression(o =>
        {
            o.EnableForHttps = true;
            o.Providers.Add<BrotliCompressionProvider>();
            o.Providers.Add<GzipCompressionProvider>();
        });
        builder.Services.Configure<BrotliCompressionProviderOptions>(o =>
            o.Level = CompressionLevel.Fastest);
        builder.Services.Configure<GzipCompressionProviderOptions>(o =>
            o.Level = CompressionLevel.Fastest);

        var app = builder.Build();
        app.UseResponseCompression();
        app.UseWebSockets();
        app.UseMiddleware<TokenAuthMiddleware>();
        MapEndpoints(app);
        app.UseDefaultFiles();
        app.UseStaticFiles();
        // An API path nothing answers is a 404, not the SPA: a script calling an endpoint this build
        // doesn't have (a command newer than the server) would otherwise get 200 and a page of HTML.
        // Most of /api stops at the token check first, but /api/self and /api/hooks don't.
        app.MapFallback("/api/{**path}", () =>
            Results.Json(new { error = "no such endpoint" }, statusCode: StatusCodes.Status404NotFound));
        app.MapFallbackToFile("index.html");
        return app;
    }

    /// <summary>Where upload-image puts an image, under the session's working directory.</summary>
    private const string UploadsFolder = SessionDataFolder.Uploads;

    /// <summary>How many images one message may paste. Each is its own bracketed paste and a moment of
    /// Claude Code reading it in; a screenshot tool sends one.</summary>
    private const int MaxImagesPerMessage = 10;

    /// <summary>upload-image's largest accepted image, decoded.</summary>
    private const int MaxImageBytes = 25 * 1024 * 1024;

    /// <summary>
    /// upload-attachment's largest request: the files dropped on a message box, together. Under the 128 MB
    /// a multipart form may hold by default, so this is the limit that answers.
    /// </summary>
    private const int MaxAttachmentBytes = 100 * 1024 * 1024;

    /// <summary>
    /// Headers for a file served at this origin to be looked at in the browser. <c>nosniff</c>, so a file
    /// is never run as something other than the type it is served as. And for the types that can carry
    /// a script — an SVG, anything HTML or XML — <c>Content-Security-Policy: sandbox</c>, which gives the
    /// document an opaque origin of its own if it is ever opened as a page: a script in it then can't
    /// reach this app's API with this origin's standing, or read its token. (As an <c>&lt;img&gt;</c> an
    /// SVG runs no script anyway, so the viewers lose nothing.) Not for every type: a PDF under
    /// <c>sandbox</c> is one the browser refuses to show.
    /// </summary>
    private static void GuardServedFile(HttpResponse response, string contentType)
    {
        response.Headers.XContentTypeOptions = "nosniff";
        if (contentType.Contains("svg", StringComparison.OrdinalIgnoreCase)
            || contentType.Contains("xml", StringComparison.OrdinalIgnoreCase)
            || contentType.Contains("html", StringComparison.OrdinalIgnoreCase))
            response.Headers.ContentSecurityPolicy = "sandbox";
    }

    private static IResult DesktopAction(FsPathRequest body, HttpContext ctx, bool open)
    {
        if (!DesktopShell.Available(ctx))
            return Results.Json(new { error = "Only a browser on this machine can open files on its desktop." },
                statusCode: StatusCodes.Status403Forbidden);
        // Absolute only: a relative one would be read against the server's own current folder. And on Windows
        // no colon past the drive's: "a.txt:x.exe" or "a.exe::$DATA" name a file's stream, and slip past a
        // check by extension.
        if (string.IsNullOrWhiteSpace(body.Path) || IsDevicePath(body.Path) || !Path.IsPathFullyQualified(body.Path)
            || (OperatingSystem.IsWindows() && body.Path.IndexOf(':', 2) >= 0))
            return Results.BadRequest(new { error = "not a file path" });
        string full;
        try { full = Path.GetFullPath(body.Path); }
        catch (Exception) { return Results.BadRequest(new { error = "not a file path" }); }
        if (!File.Exists(full) && !Directory.Exists(full)) return Results.NotFound(new { error = "no such file" });
        // Folders too: a macOS .app is one, and `open` launches it.
        if (open && DesktopShell.IsProgram(full))
            return Results.BadRequest(new { error = "That is a program: Hangar won't run it. Show it in its folder instead." });
        var failed = open ? DesktopShell.Open(full) : DesktopShell.Reveal(full);
        return failed is null ? Results.Ok() : Results.BadRequest(new { error = failed });
    }

    /// <summary>
    /// A path into the Win32 device namespace (<c>\\?\…</c>, <c>\\.\…</c>, or the same with forward
    /// slashes): raw volumes, pipes and devices rather than files, which nothing in the Files panel has a
    /// use for. Plain UNC paths (<c>\\server\share</c>) are still served — a share is a place people keep
    /// files.
    /// </summary>
    private static bool IsDevicePath(string? path) =>
        path is { Length: >= 4 }
        && path[0] is '\\' or '/' && path[1] is '\\' or '/'
        && path[2] is '?' or '.' && path[3] is '\\' or '/';

    private static readonly HashSet<string> AllowedImageExts =
        new(StringComparer.OrdinalIgnoreCase) { "png", "jpg", "jpeg", "gif", "webp", "bmp" };

    // The shortest password the page will set (POST /api/auth/password). Auth:Password is the operator's
    // own call and isn't held to it.
    private const int MinPasswordLength = 8;

    private static void MapEndpoints(WebApplication app)
    {
        // Throttled per client (LoginThrottle), together with a node pairing's password check: both are
        // guesses at the same password.
        app.MapPost("/api/auth/login", (LoginRequest body, HttpContext ctx, TokenStore tokens, LoginThrottle throttle,
            ILoggerFactory lf) =>
        {
            var client = LoginThrottle.ClientKey(ctx);
            if (!throttle.TryBegin(client, out var wait))
            {
                var seconds = (int)Math.Ceiling(wait.TotalSeconds);
                ctx.Response.Headers.RetryAfter = seconds.ToString();
                return Results.Json(new { error = $"Too many wrong passwords. Try again in {seconds} s." },
                    statusCode: StatusCodes.Status429TooManyRequests);
            }
            var token = tokens.Login(body.Password);
            if (token is null)
            {
                lf.CreateLogger("Auth").LogWarning("A login from {Client} gave the wrong password", client);
                return Results.Unauthorized();
            }
            throttle.Succeeded(client);
            return Results.Ok(new { token });
        });

        app.MapPost("/api/auth/logout", (HttpContext ctx, TokenStore tokens) =>
        {
            var header = ctx.Request.Headers.Authorization.ToString();
            if (header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
                tokens.Revoke(header["Bearer ".Length..].Trim());
            return Results.Ok();
        });

        // canSetPassword: no password is set and the asker is at this machine, so the page may offer to set
        // one (below). Everyone else learns no more than authRequired already says.
        app.MapGet("/api/auth/config", (HttpContext ctx, TokenStore tokens) =>
            Results.Ok(new
            {
                authRequired = !tokens.AuthDisabled,
                canSetPassword = tokens.AuthDisabled && LocalRequest.Is(ctx),
            }));

        // Set the first password from the page instead of Auth:Password and a restart. Only with none set,
        // and only from this machine: an instance with no password answers nobody else anyway (see
        // TokenAuthMiddleware), and that is checked again here rather than leaned on. Changing a password
        // that is set is the endpoint below's. The reply's token is the caller's new login; other browsers
        // sign in when they next connect.
        app.MapPost("/api/auth/password", (LoginRequest body, HttpContext ctx, TokenStore tokens) =>
        {
            if (!LocalRequest.Is(ctx))
                return Results.Json(new { error = "Only a browser on this machine can set the first password." },
                    statusCode: StatusCodes.Status403Forbidden);
            if (!tokens.AuthDisabled)
                return Results.Conflict(new { error = "A password is already set. Change it in Settings → Security." });
            var password = body.Password ?? "";
            if (password.Length < MinPasswordLength)
                return Results.BadRequest(new { error = $"Use at least {MinPasswordLength} characters." });
            if (password.Length > 1024)
                return Results.BadRequest(new { error = "That is longer than a password needs to be." });
            return tokens.SetFirstPassword(password) is { } token
                ? Results.Ok(new { token })
                : Results.Json(new { error = "The password could not be saved; see the server log." },
                    statusCode: StatusCodes.Status500InternalServerError);
        });

        // Change a password that is set, given the current one. From any signed-in browser, here or not: the
        // current password is the check, not where the asker sits. Throttled with the login, since a wrong
        // `current` is a guess at the same password. Refused while Auth:Password holds a plaintext, which
        // would put the old one back on the next start (TokenStore's constructor).
        app.MapPost("/api/auth/password/change", (ChangePasswordRequest body, HttpContext ctx, TokenStore tokens,
            LoginThrottle throttle, ILoggerFactory lf) =>
        {
            if (tokens.AuthUnusable)
                return Results.Json(new { error = "The auth file could not be read, so no password can be checked; see the server log." },
                    statusCode: StatusCodes.Status500InternalServerError);
            if (tokens.AuthDisabled)
                return Results.Conflict(new { error = "No password is set yet." });
            if (tokens.PasswordFromConfig)
                return Results.Conflict(new
                {
                    error = "Auth:Password is set in appsettings, and it is applied again on every start. " +
                        "Remove it there first (see docs/install.md).",
                });
            var password = body.Password ?? "";
            if (password.Length < MinPasswordLength)
                return Results.BadRequest(new { error = $"Use at least {MinPasswordLength} characters." });
            if (password.Length > 1024)
                return Results.BadRequest(new { error = "That is longer than a password needs to be." });

            var client = LoginThrottle.ClientKey(ctx);
            if (!throttle.TryBegin(client, out var wait))
            {
                var seconds = (int)Math.Ceiling(wait.TotalSeconds);
                ctx.Response.Headers.RetryAfter = seconds.ToString();
                return Results.Json(new { error = $"Too many wrong passwords. Try again in {seconds} s." },
                    statusCode: StatusCodes.Status429TooManyRequests);
            }
            var token = tokens.ChangePassword(body.Current, password, out var wrong);
            if (wrong)
            {
                lf.CreateLogger("Auth").LogWarning("A password change from {Client} gave the wrong current password", client);
                // Not 401: the page takes that for "signed out" and drops to the login screen.
                return Results.BadRequest(new { error = "The current password is wrong." });
            }
            throttle.Succeeded(client);
            return token is not null
                ? Results.Ok(new { token })
                : Results.Json(new { error = "The password could not be saved; see the server log." },
                    statusCode: StatusCodes.Status500InternalServerError);
        });

        // Who this daemon is running as, and whether claude's files are where that identity looks for
        // them — the report it also logs at startup (see EnvironmentReport). Behind auth: it names paths.
        app.MapGet("/api/health/environment", (SessionManagerOptions options) =>
            Results.Ok(EnvironmentReport.Collect(options.ClaudeExecutable)));

        // Shut the daemon down. Its sessions keep running in their pty hosts and are re-attached on the
        // next start. Only the local token may ask — it is the tray's Stop server — because a browser
        // that stopped the daemon would be left with nothing to start it again from, auth or no auth.
        // Answered before stopping, so the caller hears back.
        app.MapPost("/api/daemon/stop", (HttpContext ctx, TokenStore tokens, IHostApplicationLifetime lifetime, ILoggerFactory lf) =>
        {
            if (!tokens.IsLocalToken(TokenAuthMiddleware.ExtractToken(ctx.Request)))
                return Results.Json(new { error = "only a local client can stop the server" }, statusCode: StatusCodes.Status403Forbidden);
            lf.CreateLogger("Daemon").LogInformation("Stopping: requested by a local client.");
            _ = Task.Run(async () =>
            {
                await Task.Delay(500);
                lifetime.StopApplication();
            });
            return Results.Accepted();
        });

        // The session list, polled every few seconds by each open page as a backstop to the stream. With a
        // thousand sessions it is most of a megabyte, nearly always the same as last time: so it carries an
        // ETag, and a page that sends back the one it holds gets 304 and nothing else.
        app.MapGet("/api/sessions", (HttpContext http, SessionManager mgr,
            Microsoft.Extensions.Options.IOptions<Microsoft.AspNetCore.Http.Json.JsonOptions> json) =>
        {
            var body = JsonSerializer.SerializeToUtf8Bytes(mgr.List(), json.Value.SerializerOptions);
            var etag = $"\"{Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(body), 0, 8)}\"";
            http.Response.Headers.ETag = etag;
            http.Response.Headers.CacheControl = "no-cache";
            // Compared through the parsed header, so a proxy that compressed the answer and weakened its
            // ETag to W/"…" still gets its 304.
            return http.Request.GetTypedHeaders().IfNoneMatch.Any(t => t.Tag.Equals(etag) || t.Tag.Equals("*"))
                ? Results.StatusCode(StatusCodes.Status304NotModified)
                : Results.Bytes(body, "application/json; charset=utf-8");
        });

        // Whether Claude's hooks in ~/.claude/settings.json point at this instance, for the UI to say so
        // when they don't. Not under /api/hooks, which skips the token check for claude's own callbacks.
        app.MapGet("/api/claude-hooks", async (ClaudeHookStatus status) => Results.Ok(await status.CurrentAsync()));
        // Point them here even though another instance is live on the port they name (Hooks:Force for a
        // running app). That instance's sessions then stop reporting to it.
        app.MapPost("/api/claude-hooks/take-over", async (ClaudeHookStatus status) =>
            status.Enabled
                ? Results.Ok(await status.TakeOverAsync())
                : Results.Json(new { error = "Claude hooks are switched off here (Hooks:Enabled=false)" },
                    statusCode: StatusCodes.Status409Conflict));

        // Claude hook callback: each launched session's http hooks POST their event JSON here, tagged
        // with X-Session-Id (our GUID) and X-Hook-Token (per-run secret), both sourced from env vars we
        // inject at launch. Correlated events feed HookEventStore's live busy/waiting status. A request
        // without a valid token or a known session (e.g. a plain `claude` run elsewhere on the machine)
        // is a quiet no-op — we always return an empty 200 so we never block or error the caller.
        app.MapPost("/api/hooks", async (HttpContext ctx, TokenStore tokens, HookEventStore hooks) =>
        {
            var token = ctx.Request.Headers["X-Hook-Token"].ToString();
            var sessionId = ctx.Request.Headers["X-Session-Id"].ToString();
            if (tokens.IsValidHookToken(token) && !string.IsNullOrEmpty(sessionId))
            {
                try
                {
                    using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
                    hooks.Ingest(sessionId, doc.RootElement);
                }
                catch { /* malformed body — ignore, still ack */ }
            }
            return Results.Ok();
        });

        // Ids of sessions Claude is actively generating in — polled faster than the full list to drive
        // the live "active" dot in the session sidebar. Kept as a fallback for when the push hub
        // (/hub/events) isn't connected.
        app.MapGet("/api/sessions/activity", (SessionManager mgr) => Results.Ok(mgr.BusySessionIds()));

        // Live session-list stream: pushes { sessions, busy } whenever it changes, so the UI reflects
        // new/renamed/exited sessions and busy/idle transitions without polling. Under /hub so the
        // existing TokenAuthMiddleware guards it (via ?access_token=) and the vite dev proxy forwards it.
        //
        // Every socket runs until the client leaves OR the app stops (SocketLifetime). Kestrel lets the
        // host stop only once in-flight requests finish, and a socket never finishes on its own — so
        // tied to the request alone, one open tab (or the tray) held every stop for the host's whole
        // shutdown timeout, 30 s. Ending them on stop is also how the viewers find out straight away.
        app.Map("/hub/events", async (HttpContext ctx, SessionHub hub, IHostApplicationLifetime lifetime) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest) { ctx.Response.StatusCode = StatusCodes.Status400BadRequest; return; }
            using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
            using var life = SocketLifetime(ctx, lifetime);
            // ?client=tray marks a status client: connected all logon, but only drawing on demand. ?client=peer is
            // another node's mesh, which is the same until it asks for more. Whatever came in on a peer token —
            // the mesh, or a browser through a node's proxy — gets this node's own sessions only.
            var kind = ctx.Request.Query["client"].ToString() switch
            {
                "tray" => SessionHub.ClientKind.Indicator,
                "peer" => SessionHub.ClientKind.Peer,
                _ => SessionHub.ClientKind.Browser,
            };
            await hub.ServeAsync(ws, kind, TokenAuthMiddleware.PeerOf(ctx) is not null, life.Token);
        });

        // Live terminal stream for a session. Under /hub so the existing TokenAuthMiddleware guards
        // it (accepting ?access_token= for the WS handshake) and the vite dev proxy forwards the ws.
        app.Map("/hub/sessions/{id}/terminal", async (string id, HttpContext ctx, SessionManager mgr, IHostApplicationLifetime lifetime) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest) { ctx.Response.StatusCode = StatusCodes.Status400BadRequest; return; }
            var term = mgr.GetTerminal(id);
            if (term is null) { ctx.Response.StatusCode = StatusCodes.Status404NotFound; return; }
            using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
            using var life = SocketLifetime(ctx, lifetime);
            await Sessions.Pty.TerminalSocket.PumpAsync(ws, term, life.Token,
                ctx.RequestServices.GetService<ILoggerFactory>()?.CreateLogger("Hangar.Terminal"));
        });

        app.MapGet("/api/sessions/{id}", (string id, SessionManager mgr) =>
        {
            var info = mgr.Get(id);
            return info is null ? Results.NotFound() : Results.Ok(info);
        });

        // Launching is genuinely async now — it spawns the session's pty host and waits for it to
        // answer its pipe — so the request awaits rather than blocking a thread pool thread on it.
        app.MapPost("/api/sessions", async (CreateSessionRequest req, SessionManager mgr, SessionNamer namer) =>
        {
            if (LaunchRequestProblem(req) is { } problem) return Results.BadRequest(new { error = problem });
            // Named from its first message: those words at once, then whatever the namer comes back with
            // (unless the session has been renamed by then; see RenameUnlessRenamedAsync).
            var prompt = req.InitialPrompt?.Trim();
            var placeholder = req.AutoName && string.IsNullOrWhiteSpace(req.Name) && !string.IsNullOrEmpty(prompt)
                ? SessionNamer.Placeholder(prompt)
                : "";
            if (placeholder.Length > 0) req = req with { Name = placeholder };
            try
            {
                var info = await mgr.CreateAsync(req);
                if (placeholder.Length > 0)
                    _ = Task.Run(async () =>
                    {
                        if (await namer.SuggestAsync(prompt!) is { } name)
                            await mgr.RenameUnlessRenamedAsync(info.Id, placeholder, name);
                    });
                return Results.Created($"/api/sessions/{info.Id}", info);
            }
            catch (Exception ex)
            {
                return Results.BadRequest(new { error = ex.Message });
            }
        });

        // External automation: create a session with an API key (X-Api-Key header). Same body as
        // the UI's POST /api/sessions; auth is handled by TokenAuthMiddleware for /api/external/*.
        app.MapPost("/api/external/sessions", async (CreateSessionRequest req, SessionManager mgr) =>
        {
            // Launching one session under another is what hgr-new-session.ps1 -Child does, and the
            // id it nests under comes from a script's environment. A stale one would otherwise be
            // written as a link to nothing and the session would come out at the top level, looking
            // like the request was honoured — so it is refused here, where the caller can still see why.
            // A live one also takes the new session into its host's place in the list — the project
            // its folder is linked to, and the virtual folder inside it; see CreateAsync.
            if (!string.IsNullOrWhiteSpace(req.NestedUnderId) && !mgr.Exists(req.NestedUnderId))
                return Results.BadRequest(new { error = $"No session '{req.NestedUnderId}' to put this one under." });
            if (LaunchRequestProblem(req) is { } problem) return Results.BadRequest(new { error = problem });
            try
            {
                var info = await mgr.CreateAsync(req);
                return Results.Created($"/api/sessions/{info.Id}", info);
            }
            catch (Exception ex)
            {
                return Results.BadRequest(new { error = ex.Message });
            }
        });

        // Reopen a Restorable session from a previous run (relaunch with --continue).
        //
        // Its shells go with it, exactly as stopping it took them: a reopen mints a new session id, and
        // a shell left behind under the old one belongs to a session that no longer exists — listed by
        // nothing, closable by nobody, and re-adopted on every restart of the app. A closed session can
        // be opened and its folder poked around in now, so that is a tab someone can really have open.
        //
        // After the relaunch, not before: a reopen that fails leaves the session closed, and it must
        // leave the tabs where they were rather than charging the user for the attempt.
        app.MapPost("/api/sessions/{id}/restore", async (string id, SessionManager mgr, Sessions.Shells.ShellManager shells) =>
        {
            try
            {
                var info = await mgr.RestoreAsync(id);
                if (info is null) return Results.NotFound();
                await shells.CloseForSessionAsync(id);
                return Results.Created($"/api/sessions/{info.Id}", info);
            }
            catch (Exception ex)
            {
                return Results.BadRequest(new { error = ex.Message });
            }
        });

        // Fork a session: launch a new one in the same folder that branches this session's conversation
        // (claude --resume <convo> --fork-session), leaving the original untouched. The new session
        // records its parent so the UI can nest it underneath, and is filed into the same project and
        // virtual folder as the session it branched from.
        app.MapPost("/api/sessions/{id}/fork", async (string id, ForkRequest body, SessionManager mgr) =>
        {
            try
            {
                var info = await mgr.ForkAsync(id, body.Name);
                return info is null ? Results.NotFound() : Results.Created($"/api/sessions/{info.Id}", info);
            }
            catch (Exception ex)
            {
                return Results.BadRequest(new { error = ex.Message });
            }
        });

        // Stop the process but keep the session: it stays in the list as a closed session, in the
        // project and folder it belongs to, ready to be reopened — or removed, which is what DELETE
        // below still does. Its shell tabs go with the process: they are terminals opened inside this
        // session's workspace, and a reopen mints a new session id for them to belong to anyway.
        app.MapPost("/api/sessions/{id}/stop", async (string id, SessionManager mgr, Sessions.Shells.ShellManager shells) =>
        {
            var stopped = mgr.Stop(id);
            await shells.CloseForSessionAsync(id);
            return stopped is null ? Results.NotFound() : Results.Ok(stopped);
        });

        // Remove the session from the list altogether, saving it as a "recent" launch preset on the
        // way out. Stops the process first when one is still running — closing a live session in one
        // step is still what the bulk remove and a reopen-as-new do.
        app.MapDelete("/api/sessions/{id}", async (string id, SessionManager mgr, Sessions.Shells.ShellManager shells) =>
        {
            var removed = mgr.Remove(id, stopProcess: true);
            await shells.CloseForSessionAsync(id);
            return removed ? Results.Ok() : Results.NotFound();
        });

        // ---- Shell tabs -----------------------------------------------------------------------
        // A plain interactive shell in a folder, streamed over the same terminal socket the Claude
        // session uses. See Sessions/Shells/ShellManager.cs.

        // What this machine can run: cmd, Windows PowerShell, PowerShell 7, Git Bash, each installed
        // WSL distribution. Probed rather than assumed, so the menu never offers a tab that can't open.
        app.MapGet("/api/shells/options", (bool? refresh) => Results.Ok(new
        {
            shells = Sessions.Shells.ShellCatalog.Available(refresh == true),
            @default = Sessions.Shells.ShellCatalog.DefaultId,
        }));

        // The open shells, narrowed to one session's — or, with ?folder=, to the folder shells opened
        // from the Files tree there, or with ?ssh=true to the SSH connections opened outside a session.
        // With none of them, every shell (the sidebar's Shells tab). Server-side, so every browser
        // looking at the same thing sees the same tabs.
        app.MapGet("/api/shells", (string? sessionId, string? folder, bool? ssh, Sessions.Shells.ShellManager shells) =>
            Results.Ok(shells.List(sessionId, folder, ssh == true)));

        app.MapPost("/api/shells", async (Sessions.Shells.CreateShellRequest req, Sessions.Shells.ShellManager shells) =>
        {
            try { return Results.Ok(await shells.CreateAsync(req)); }
            catch (Exception ex) { return Results.BadRequest(new { error = ex.Message }); }
        });

        // Close a shell and kill what is running in it. Unlike a session there is no detach: a shell
        // nobody has a tab for is just a stranded process.
        app.MapDelete("/api/shells/{id}", async (string id, Sessions.Shells.ShellManager shells) =>
            await shells.CloseAsync(id) ? Results.Ok() : Results.NotFound());

        // Live terminal stream for a shell — same framing and same socket pump as a session's, under
        // /hub so TokenAuthMiddleware guards it and the vite dev proxy forwards it.
        app.Map("/hub/shells/{id}/terminal", async (string id, HttpContext ctx, Sessions.Shells.ShellManager shells, IHostApplicationLifetime lifetime) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest) { ctx.Response.StatusCode = StatusCodes.Status400BadRequest; return; }
            var term = shells.GetTerminal(id);
            if (term is null) { ctx.Response.StatusCode = StatusCodes.Status404NotFound; return; }
            using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
            using var life = SocketLifetime(ctx, lifetime);
            await Sessions.Pty.TerminalSocket.PumpAsync(ws, term, life.Token,
                ctx.RequestServices.GetService<ILoggerFactory>()?.CreateLogger("Hangar.Terminal"));
        });

        // A socket's lifetime: until the client leaves or the app stops — see the note above /hub/events.
        static CancellationTokenSource SocketLifetime(HttpContext ctx, IHostApplicationLifetime lifetime) =>
            CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted, lifetime.ApplicationStopping);

        // Pty hosts still running for sessions this app no longer knows about — see PtyOrphanInfo.
        // Listing them is also what cleans up state files whose host is gone.
        app.MapGet("/api/pty/orphans", (SessionManager mgr) => Results.Ok(mgr.ListOrphans()));

        // Stop orphaned hosts, and the claude processes under them. No body (or no id) stops every
        // orphan; {"sessionId":"..."} stops one. Destructive — each is a live conversation — so the
        // UI confirms first and nothing here acts on its own.
        app.MapPost("/api/pty/orphans/stop", async (StopOrphansRequest? body, SessionManager mgr) =>
            Results.Ok(new { stopped = await mgr.StopOrphansAsync(body?.SessionId) }));

        // Detach: forget the session but leave its pty host — and so its claude process — running. It
        // can be adopted again on a later start, since its state file and sessions.json entry both stay.
        app.MapPost("/api/sessions/{id}/detach", (string id, SessionManager mgr) =>
            mgr.Remove(id, stopProcess: false) ? Results.Ok() : Results.NotFound());

        // Rename a session; also injects `/rename <name>` into a live session's terminal so Claude follows.
        app.MapPost("/api/sessions/{id}/name", (string id, RenameRequest body, SessionManager mgr) =>
            mgr.Rename(id, body.Name) ? Results.NoContent() : Results.NotFound());

        // Self-rename from inside a running session: a command the session itself runs (typically
        // `claude` calling curl) POSTs its own new name. It authenticates with the very credentials we
        // injected into its environment at launch — X-Session-Id (HANGAR_SESSION_ID, which also
        // names the session to rename) and X-Hook-Token (HANGAR_HOOK_TOKEN, minted per app run) —
        // so no browser token or API key is involved and a session can only ever rename itself.
        // Beyond the id, this is exactly the UI rename: the display name changes and `/rename <name>`
        // is injected into the terminal so Claude's own conversation title follows.
        app.MapPost("/api/self/name", (HttpContext ctx, RenameRequest body, TokenStore tokens,
            SessionManager mgr, ILoggerFactory lf) =>
        {
            if (SelfCaller(ctx, tokens, lf, "rename") is not { } id)
                return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);
            // Sanitize up front so an all-whitespace/control-character name is a clear 400 rather than
            // being indistinguishable from an unknown session.
            var clean = ClaudeSession.SanitizeName(body.Name);
            if (clean.Length == 0) return Results.BadRequest(new { error = "name is empty" });
            return mgr.Rename(id, clean) ? Results.Ok(new { id, name = clean }) : Results.NotFound();
        });

        // Self-statusline: the status-line command Hangar gives each session (StatusLineStore) posts what
        // Claude piped it — model, context use — and prints the answer, which is the line Claude shows.
        // Plain text back, and never an error body: whatever comes back is drawn under Claude's prompt.
        app.MapPost("/api/self/statusline", async (HttpContext ctx, TokenStore tokens, StatusLineStore status,
            SessionManager mgr, ILoggerFactory lf) =>
        {
            // Only for a session there is: the store is keyed by whatever id arrives.
            if (SelfCaller(ctx, tokens, lf, "statusline") is not { } id || mgr.GetAny(id) is null) return Results.Text("");
            try
            {
                using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
                return Results.Text(status.Ingest(id, doc.RootElement));
            }
            catch (JsonException) { return Results.Text(""); }
        });

        // Self-open: the same deal for the Files panel. A session opens a file as a tab in its own tab
        // bar — the tab a click in the tree would have made — so what Claude is talking about is one
        // click away for whoever is watching. A relative path is taken against the working directory;
        // an absolute one may name a file anywhere on disk: inside the working directory it becomes the
        // tree's relative path, elsewhere it keeps its full path and the tab reads it through the
        // server-wide file API (/api/fs/file), which the browser's token reaches already — so this opens
        // nothing up that the browser couldn't open itself. The last one opened becomes the active file
        // tab. The tabs live in the shared UI bag, so the new tab reaches every device the session is
        // open on, not just one browser.
        app.MapPost("/api/self/open", (HttpContext ctx, SelfOpenRequest body, TokenStore tokens,
            SessionManager mgr, ILoggerFactory lf) =>
        {
            if (SelfCaller(ctx, tokens, lf, "open") is not { } id)
                return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);
            if (mgr.Get(id) is not { } info) return Results.NotFound();

            var asked = (body.Path is null ? Enumerable.Empty<string>() : [body.Path])
                .Concat(body.Paths ?? [])
                .Where(p => !string.IsNullOrWhiteSpace(p))
                .ToList();
            if (asked.Count == 0) return Results.BadRequest(new { error = "no path given" });

            // A path naming a folder or something that isn't there, or a relative one climbing out of
            // the working directory, is reported back rather than opened — a tab pointing at nothing
            // would just fail to load.
            var opened = new List<string>();
            var missing = new List<string>();
            foreach (var p in asked)
            {
                if (SessionFileBrowser.TabPath(info.WorkingDirectory, p) is not { } tab) missing.Add(p);
                else if (!opened.Contains(tab, StringComparer.Ordinal)) opened.Add(tab);
            }
            if (opened.Count == 0)
                return Results.BadRequest(new { error = "no such file", missing });

            return mgr.OpenFileTabs(id, opened, body.Pin) is null
                ? Results.NotFound()
                : Results.Ok(new { id, opened, missing, active = opened[^1] });
        });

        // Self-open for a pull request: the review a session has just opened, or wants looked at,
        // as a tab in its own tab bar — the tab the PR picker would have made. Named by repo and
        // number, or by the URL `gh pr create` printed; no repo means the session folder's own. GitHub
        // is asked for the title before anything is stored, which is also what turns a wrong number
        // into an answer here rather than a tab that can only show an error.
        app.MapPost("/api/self/open-pr", async (HttpContext ctx, SelfOpenPullRequest body, TokenStore tokens,
            SessionManager mgr, ILoggerFactory lf, CancellationToken ct) =>
        {
            if (SelfCaller(ctx, tokens, lf, "open-pr") is not { } id)
                return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);
            if (mgr.Get(id) is not { } info) return Results.NotFound();

            string? repo = null;
            var number = body.Number ?? 0;
            if (!string.IsNullOrWhiteSpace(body.Url))
            {
                if (GitHubService.ParsePullUrl(body.Url) is not { } fromUrl)
                    return Results.BadRequest(new { error = "not a GitHub pull request or GitLab merge request URL" });
                (repo, number) = fromUrl;
            }
            else if (!string.IsNullOrWhiteSpace(body.Repo))
            {
                repo = SessionRepoStore.Clean(body.Repo);
                if (repo is null) return Results.BadRequest(new { error = "repo must be \"owner/name\" (GitHub) or \"host/group/project\" (GitLab)" });
            }
            if (number <= 0) return Results.BadRequest(new { error = "no pull request number given" });

            // The folder's own repo is stored without a name, as the picker stores it, so the same
            // review opened either way is one tab rather than two.
            var own = GitHubService.Repo(info.WorkingDirectory);
            if (repo is not null && own.IsGitHub && string.Equals(repo, own.NameWithOwner, StringComparison.OrdinalIgnoreCase))
                repo = null;
            if (repo is null && !own.IsGitHub)
                return Results.BadRequest(new { error = "the session's folder is not a GitHub or GitLab repository — name the repo" });

            var found = await GitHubService.TitleAsync(info.WorkingDirectory, number, repo, ct);
            if (found.Error is not null) return Results.BadRequest(new { error = found.Error });

            var key = mgr.OpenPullTab(id, repo, number, found.Title);
            return key is null
                ? Results.NotFound()
                : Results.Ok(new { id, repo = repo ?? own.NameWithOwner, number, title = found.Title, key });
        });

        // Self-notify: a session puts a message in front of you on purpose — "the benchmark finished,
        // accuracy held" — instead of you finding it gone quiet and reading back to see why. It goes out
        // as a Web Push to every subscribed device and an OS notification in every open tab, titled with
        // the session's name. Rate-limited per session and overall (429), so a loop that notifies on every pass
        // can't buzz the phone until someone notices. Answers with how many devices get the push, so a
        // caller can say when nothing would reach a phone.
        app.MapPost("/api/self/notify", (HttpContext ctx, SelfNotifyRequest body, TokenStore tokens,
            SessionManager mgr, SessionNoticeStore notices, PushSubscriptionStore subs, VapidKeyStore vapid,
            ILoggerFactory lf) =>
        {
            if (SelfCaller(ctx, tokens, lf, "notify") is not { } id)
                return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);
            if (string.IsNullOrWhiteSpace(body.Message)) return Results.BadRequest(new { error = "message is empty" });
            if (mgr.Get(id) is null) return Results.NotFound();
            if (notices.Add(id, body.Title, body.Message) is not { } notice)
                return Results.Json(new { error = "too many notifications from this session; try again in a minute" },
                    statusCode: StatusCodes.Status429TooManyRequests);
            // None on a stand-in signing key: nothing can be sent to anyone (see VapidKeyStore).
            return Results.Ok(new { id = notice.Id, devices = vapid.Ephemeral ? 0 : subs.All().Count });
        });

        // Self-notes: the session reads, adds to or rewrites its own notes (SessionNoteStore) — "note down
        // what is left before I stop you". Append (the default) puts the text after what is there; replace
        // rewrites the whole file. The browsers showing the session pick it up through SessionInfo.NotesRev.
        app.MapGet("/api/self/notes", (HttpContext ctx, TokenStore tokens, SessionManager mgr, ILoggerFactory lf) =>
        {
            if (SelfCaller(ctx, tokens, lf, "notes") is not { } id)
                return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);
            if (mgr.GetAny(id) is not { } info
                || SessionNoteStore.KeyFor(info.Id, info.ClaudeSessionId) is not { } key) return Results.NotFound();
            return Results.Ok(NotesBody(info.WorkingDirectory, key));
        });

        app.MapPost("/api/self/notes", (HttpContext ctx, SelfNotesRequest body, TokenStore tokens,
            SessionManager mgr, ILoggerFactory lf) =>
        {
            if (SelfCaller(ctx, tokens, lf, "notes") is not { } id)
                return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);
            if (mgr.GetAny(id) is not { } info
                || SessionNoteStore.KeyFor(info.Id, info.ClaudeSessionId) is not { } key) return Results.NotFound();
            var mode = string.IsNullOrWhiteSpace(body.Mode) ? "append" : body.Mode.Trim().ToLowerInvariant();
            if (mode is not ("append" or "replace")) return Results.BadRequest(new { error = "mode is append or replace" });
            var text = body.Text ?? "";
            if (text.Length > SessionNoteStore.MaxChars) return Results.BadRequest(new { error = "too large" });
            if (mode == "append" && string.IsNullOrWhiteSpace(text)) return Results.BadRequest(new { error = "text is empty" });
            var result = mode == "append"
                ? SessionNoteStore.Append(info.WorkingDirectory, key, text)
                : SessionNoteStore.Write(info.WorkingDirectory, key, text);
            return result.Saved
                ? Results.Ok(new { id, mode, rev = result.Rev, path = $".hangar/notes/{key}.md" })
                : Results.BadRequest(new { error = "Could not save the notes (too large, or the folder is not writable)." });
        });

        // Self-select a worktree: a session that has just started a task in a worktree of its own
        // repo says so, and its header follows the branch the work is on instead of the folder's.
        app.MapPost("/api/self/worktree", (HttpContext ctx, SelectWorktreeRequest body, TokenStore tokens,
            SessionManager mgr, ILoggerFactory lf) =>
        {
            if (SelfCaller(ctx, tokens, lf, "worktree") is not { } id)
                return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);
            return SelectWorktree(mgr, id, body);
        });

        // Self-list: the sessions drawn under the calling one, at any depth — what it launched (or
        // forked) and what those launched in turn. This is the set POST /api/self/close may act on,
        // so a command that closes "the review session" or "all children" resolves names to ids
        // here first and closes by id, rather than the server guessing what a phrase meant.
        app.MapGet("/api/self/children", (HttpContext ctx, TokenStore tokens, SessionManager mgr, ILoggerFactory lf) =>
        {
            if (SelfCaller(ctx, tokens, lf, "children") is not { } id)
                return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);
            if (mgr.GetAny(id) is not { } self) return Results.NotFound();

            var all = mgr.List().ToDictionary(s => s.Id, StringComparer.Ordinal);
            var busy = mgr.BusySessionIds().ToHashSet(StringComparer.Ordinal);
            var children = mgr.Subtree(id)
                .Where(t => all.ContainsKey(t.Id))
                .Select(t => (Tree: t, Info: all[t.Id]))
                .Select(x => new
                {
                    id = x.Info.Id, name = x.Info.Name, parentId = x.Tree.ParentId, depth = x.Tree.Depth,
                    state = x.Info.State, busy = busy.Contains(x.Info.Id), folder = x.Info.WorkingDirectory,
                    createdAt = x.Info.CreatedAt,
                });
            return Results.Ok(new { id, name = self.Name, children });
        });

        // Self-close: a session closes sessions under it — or itself — when the work they were for is
        // done. Closing is the sidebar's: the process stops and the row stays, reopenable, unless
        // `remove` takes the row out of the list too. The reach is the caller and its subtree only:
        // the hook token is held by every session on the machine, so an endpoint that took any id
        // would let any of them end any other. Closing a session takes everything under it with it,
        // deepest first, since a child left running under a closed parent is work nobody is watching.
        // A session mid-turn is skipped unless `force` says otherwise. The caller's own process goes
        // last and only after the answer is out — it is the process waiting for the answer.
        app.MapPost("/api/self/close", async (HttpContext ctx, SelfCloseRequest body, TokenStore tokens,
            SessionManager mgr, Sessions.Shells.ShellManager shells, ILoggerFactory lf) =>
        {
            if (SelfCaller(ctx, tokens, lf, "close") is not { } caller)
                return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);
            if (mgr.GetAny(caller) is not { } self) return Results.NotFound();

            var asked = (body.Id is null ? Enumerable.Empty<string>() : [body.Id])
                .Concat(body.Ids ?? [])
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .Select(x => x.Trim() is var t && t.Equals("self", StringComparison.OrdinalIgnoreCase) ? caller : t)
                .Distinct(StringComparer.Ordinal)
                .ToList();
            if (asked.Count == 0) return Results.BadRequest(new { error = "no session given" });

            var depth = mgr.Subtree(caller).ToDictionary(t => t.Id, t => t.Depth, StringComparer.Ordinal);
            depth[caller] = 0;
            var skipped = new List<object>();
            var targets = new HashSet<string>(StringComparer.Ordinal);
            foreach (var a in asked)
            {
                // Refused without saying whether the id exists elsewhere: that is not this session's business.
                if (!depth.ContainsKey(a)) { skipped.Add(new { id = a, reason = "not this session or one under it" }); continue; }
                targets.Add(a);
                foreach (var d in mgr.Subtree(a)) targets.Add(d.Id);
            }

            var all = mgr.List().ToDictionary(s => s.Id, StringComparer.Ordinal);
            var busy = mgr.BusySessionIds().ToHashSet(StringComparer.Ordinal);
            var log = lf.CreateLogger("SelfApi");
            var closed = new List<object>();
            var removed = new List<object>();
            var closeSelf = targets.Remove(caller);
            foreach (var t in targets.OrderByDescending(t => depth[t]))
            {
                if (!all.TryGetValue(t, out var s)) continue; // gone since the subtree was read
                if (busy.Contains(t) && !body.Force) { skipped.Add(new { id = t, name = s.Name, reason = "busy" }); continue; }
                if (body.Remove)
                {
                    if (!mgr.Remove(t, stopProcess: true)) continue;
                    removed.Add(new { id = t, name = s.Name });
                }
                else if (s.State == SessionState.Restorable)
                {
                    skipped.Add(new { id = t, name = s.Name, reason = "already closed" });
                    continue;
                }
                else if (mgr.Stop(t) is null) continue;
                else closed.Add(new { id = t, name = s.Name });
                await shells.CloseForSessionAsync(t);
                log.LogInformation("Session {Caller} ('{CallerName}') {Verb} session {Id} ('{Name}') via self-close",
                    caller, self.Name, body.Remove ? "removed" : "closed", t, s.Name);
            }

            if (closeSelf)
            {
                var remove = body.Remove;
                // After the response has gone, and off the request: stopping waits on the process,
                // and the process is the one reading this response.
                ctx.Response.OnCompleted(() =>
                {
                    _ = Task.Run(async () =>
                    {
                        await Task.Delay(500);
                        var done = remove ? mgr.Remove(caller, stopProcess: true) : mgr.Stop(caller) is not null;
                        if (done) await shells.CloseForSessionAsync(caller);
                        log.LogInformation("Session {Caller} ('{CallerName}') {Verb} itself via self-close",
                            caller, self.Name, remove ? "removed" : "closed");
                    });
                    return Task.CompletedTask;
                });
            }

            return Results.Ok(new { id = caller, closed, removed, skipped, self = closeSelf });
        });

        // Resolve and store a session's worktree pick. A worktree that is the session's own folder is
        // stored as "" -- the same as asking for none -- so its header doesn't hold on to a path that
        // means "here".
        static IResult SelectWorktree(SessionManager mgr, string id, SelectWorktreeRequest body)
        {
            if (mgr.GetAny(id) is not { } info) return Results.NotFound();
            var byPath = !string.IsNullOrWhiteSpace(body.Path);
            var byBranch = !string.IsNullOrWhiteSpace(body.Branch);
            if (byPath && byBranch) return Results.BadRequest(new { error = "give a path or a branch, not both" });

            string folder = "", branch;
            if (byPath || byBranch)
            {
                var (tree, error) = GitService.FindWorktree(info.WorkingDirectory, body.Path, body.Branch);
                if (tree is null) return Results.BadRequest(new { error });
                if (!tree.IsCurrent) folder = tree.Path;
                branch = tree.Branch ?? "";
            }
            else branch = GitService.Status(info.WorkingDirectory).Branch ?? "";

            return mgr.SetGitWorktree(id, folder) is null
                ? Results.NotFound()
                : Results.Ok(new { id, worktree = folder.Length == 0 ? null : folder, branch });
        }

        // What a notes read answers: the text ("" when there is none), its revision, and where it is kept.
        static object NotesBody(string folder, string key) => new
        {
            text = SessionNoteStore.Read(folder, key) ?? "",
            rev = SessionNoteStore.Revision(folder, key),
            path = $".hangar/notes/{key}.md",
        };

        static IResult WriteNotes(string folder, string key, NotesWriteRequest body)
        {
            if ((body.Text?.Length ?? 0) > SessionNoteStore.MaxChars)
                return Results.BadRequest(new { error = "Notes are too long." });
            var result = SessionNoteStore.Write(folder, key, body.Text, body.BaseRev);
            if (result.Conflict)
                return Results.Json(new { text = SessionNoteStore.Read(folder, key) ?? "", rev = result.Rev },
                    statusCode: StatusCodes.Status409Conflict);
            return result.Saved ? Results.Ok(new { rev = result.Rev }) : Results.BadRequest(new { error = "Could not save the notes." });
        }

        // Whether a folder and conversation are ones the user has: a Recent entry's, or a listed session's.
        static bool KnownConversation(string folder, string conversation, RecentsStore recents, SessionManager mgr)
        {
            if (string.IsNullOrWhiteSpace(folder) || !ClaudeProjectData.IsConversationId(conversation)) return false;
            static string Norm(string p)
            {
                try { return Path.GetFullPath(p).TrimEnd('\\', '/'); } catch { return p; }
            }
            var want = Norm(folder);
            bool Same(string? f) => f is not null && string.Equals(Norm(f), want, StringComparison.OrdinalIgnoreCase);
            return recents.Get().Sessions.Any(r => r.ClaudeSessionId == conversation && Same(r.WorkingDirectory))
                || mgr.List().Any(x => x.ClaudeSessionId == conversation && Same(x.WorkingDirectory));
        }

        // Which session is calling an /api/self endpoint: the id it was launched with, once the hook
        // token it was launched with checks out. Null — and a logged line, because from inside a
        // session this otherwise reads as a bare 401 with nothing to chase — when either is missing or
        // stale. The token is persisted now, so the remaining cause is a session started against a
        // different state directory, or one launched before that changed and still carrying a per-run
        // token that no longer exists.
        static string? SelfCaller(HttpContext ctx, TokenStore tokens, ILoggerFactory lf, string what)
        {
            var id = ctx.Request.Headers["X-Session-Id"].ToString();
            if (id.Length > 0 && tokens.IsValidHookToken(ctx.Request.Headers["X-Hook-Token"].ToString()))
                return id;
            lf.CreateLogger("SelfApi").LogWarning(
                "Self-{What} rejected: stale or missing X-Hook-Token/X-Session-Id from session {Id}", what, id);
            return null;
        }

        // Pin/unpin a session. The manager resolves which conversation the pin belongs to; the client
        // only ever names a session, and reads the result back off the session list.
        app.MapPost("/api/sessions/{id}/pin", (string id, PinRequest body, SessionManager mgr) =>
            mgr.SetPinned(id, body.Pinned) ? Results.Ok() : Results.NotFound());

        // Pause/resume a session's activity: whether it counts in the marks and totals above it. Keyed
        // like a pin, and read back off the session list the same way.
        app.MapPost("/api/sessions/{id}/activity-paused", (string id, ActivityPausedRequest body, SessionManager mgr) =>
            mgr.SetActivityPaused(id, body.Paused) ? Results.Ok() : Results.NotFound());

        // How a session was last being looked at. GET seeds a browser on load; POST merges a patch
        // into the saved bag and answers with the merged result, so the caller adopts the server's
        // version rather than assuming its own. Other browsers notice through SessionInfo.UiRev.
        app.MapGet("/api/sessions/{id}/ui", (string id, SessionManager mgr) =>
            mgr.GetUi(id) is { } ui ? Results.Ok(ui) : Results.NotFound());

        app.MapPost("/api/sessions/{id}/ui", (string id, SessionUiRequest body, SessionManager mgr) =>
            mgr.MergeUi(id, body.State, body.Quiet) is { } ui ? Results.Ok(ui) : Results.NotFound());


        // Send one message to a session's Claude, as typing it into the terminal would. The browser
        // has always been able to do this over the terminal socket; this is the same thing for
        // everything that isn't a browser — the scheduler, the screenshot app, and anything driving a
        // session from a script. Images go up first through fs/upload-image, and the paths it
        // answered with come back here in Images, to be pasted after the text the way the pane pastes
        // them.
        app.MapPost("/api/sessions/{id}/message", async (string id, MessageRequest body, SessionManager mgr) =>
            await SendMessage(id, body, mgr));

        // The same thing for automation, behind the API key rather than a browser token — the twin of
        // POST /api/external/sessions, and what makes "start a session, then talk to it" a thing a
        // script can do on its own.
        app.MapPost("/api/external/sessions/{id}/message", async (string id, MessageRequest body, SessionManager mgr) =>
            await SendMessage(id, body, mgr));

        static async Task<IResult> SendMessage(string id, MessageRequest body, SessionManager mgr)
        {
            var images = (body.Images ?? []).Distinct().ToArray();
            if (string.IsNullOrWhiteSpace(body.Text) && images.Length == 0)
                return Results.BadRequest(new { error = "Nothing to send." });
            if (images.Length > MaxImagesPerMessage)
                return Results.BadRequest(new { error = $"At most {MaxImagesPerMessage} images per message." });
            if (images.Length > 0)
            {
                var info = mgr.GetAny(id);
                if (info is null) return Results.NotFound(new { error = "No running session with that id." });
                var resolved = new List<string>(images.Length);
                foreach (var image in images)
                {
                    var full = UploadedImagePath(info.WorkingDirectory, image);
                    if (full is null)
                        return Results.BadRequest(new { error = $"Not an uploaded image: {image}" });
                    resolved.Add(full);
                }
                return await mgr.SendMessageAsync(id, body.Text ?? "", resolved)
                    ? Results.Ok()
                    : Results.NotFound(new { error = "No running session with that id." });
            }
            return await mgr.SendMessageAsync(id, body.Text!)
                ? Results.Ok()
                : Results.NotFound(new { error = "No running session with that id." });
        }

        // An image named in a message must be one upload-image wrote: a file in the session's
        // .hangar/uploads/. Anything else would make the message endpoint a way to have Claude read
        // an arbitrary path — and /api/external carries only an API key, not the run of the disk. The
        // checks above are on the path's text, so a link (a symlink or junction, at the file or at the
        // uploads folder) could still point it elsewhere; upload-image never writes one, so none is
        // accepted.
        static string? UploadedImagePath(string workingDirectory, string rel)
        {
            var full = SessionFileBrowser.ResolveSafe(workingDirectory, rel);
            if (full is null) return null;
            var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
            var uploads = SessionFileBrowser.ResolveSafe(workingDirectory, UploadsFolder);
            if (uploads is null || !string.Equals(Path.GetDirectoryName(full), uploads, comparison)
                || !AllowedImageExts.Contains(Path.GetExtension(full).TrimStart('.'))) return null;
            var file = new FileInfo(full);
            return file.Exists && file.LinkTarget is null && new DirectoryInfo(uploads).LinkTarget is null
                ? full
                : null;
        }

        // The session's conversation as Claude writes it down, for the chat view of its terminal. The view
        // passes back the conversation and offset of its last read and gets only what was added since; a
        // conversation that changed under it (a /clear starts a new one) comes back from the top, marked reset.
        app.MapGet("/api/sessions/{id}/chat", (string id, string? conversation, long? offset, SessionManager mgr,
            StatusLineStore status, HookEventStore hooks) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var conv = info.ClaudeSessionId;
            try
            {
                // No transcript yet (nothing said so far): empty, and only a reset if the reader had
                // another conversation — not on every read until Claude writes its first line.
                var chunk = conv is null || ChatTranscriptPath(info.WorkingDirectory, conv) is not { } path
                    ? new ChatChunk(conv, 0, conversation is not null && conversation != conv, false, [])
                    : ChatTranscript.Read(path, conv, conversation, offset ?? 0);
                return Results.Ok(chunk with { Status = status.Get(id), Asked = hooks.Asked(id) });
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                return Results.Problem(ex.Message, statusCode: StatusCodes.Status503ServiceUnavailable);
            }
        });

        // The latest message of each of these sessions' conversations, cut to a line, for the session switcher's
        // rows (Alt+`). Only the sessions with something said are in the answer; one whose transcript can't be read
        // just isn't. A handful at a time — the switcher shows a dozen.
        app.MapGet("/api/sessions/last-said", (string? ids, SessionManager mgr) =>
        {
            var said = new Dictionary<string, LastSaid>();
            foreach (var id in (ids ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Distinct().Take(50))
            {
                if (mgr.GetAny(id) is not { ClaudeSessionId: { } conv } info
                    || ChatTranscriptPath(info.WorkingDirectory, conv) is not { } path) continue;
                try
                {
                    if (ChatTranscript.LastSaidCached(path) is { } s) said[id] = s;
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
            return Results.Ok(said);
        });

        // One image of the conversation, for the chat's thumbnails: the chat read passes on where each one is
        // (the line's offset and uuid, and its place among the line's images) rather than the image — pasted
        // ones are stored inline as base64, megabytes on every read. Only the session's current conversation:
        // a chat showing another one has been reset away from it already. Where an image is never changes, so
        // the browser may keep it for good.
        app.MapGet("/api/sessions/{id}/chat/image", async (string id, string conversation, long at, string uuid, int n,
            SessionManager mgr, HttpContext http) =>
        {
            var info = mgr.GetAny(id);
            if (info is null || info.ClaudeSessionId != conversation
                || ChatTranscriptPath(info.WorkingDirectory, conversation) is not { } path) return Results.NotFound();
            try
            {
                if (await ChatTranscript.ReadImage(path, at, uuid, n) is not var (data, media)) return Results.NotFound();
                http.Response.Headers.CacheControl = "private, max-age=31536000, immutable";
                GuardServedFile(http.Response, media);
                return Results.Bytes(data, media);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                return Results.Problem(ex.Message, statusCode: StatusCodes.Status503ServiceUnavailable);
            }
        });

        // Claude files a conversation under the folder it was started in; a session's folder is that folder,
        // so look there first and only search every project when it isn't (a folder renamed since, say).
        static string? ChatTranscriptPath(string workingDirectory, string conversation)
        {
            if (!ClaudeProjectData.IsConversationId(conversation)) return null;
            try
            {
                if (ClaudeProjectData.FolderFor(workingDirectory, create: false) is { } dir
                    && Path.Combine(dir, conversation + ".jsonl") is var file && File.Exists(file))
                    return file;
            }
            catch (InvalidOperationException) { }
            return ClaudeProjectData.FindTranscript(conversation);
        }

        // The slash commands Claude would take in a session's folder, for the chat view's autocomplete.
        app.MapGet("/api/sessions/{id}/commands", (string id, SessionManager mgr) =>
            mgr.GetAny(id) is { } info ? Results.Ok(SlashCommands.List(info.WorkingDirectory)) : Results.NotFound());
        // The same for a folder no session runs in yet, for the tray app's new-session message. A folder that
        // isn't there (one still being typed) has no commands of its own: the user's, plugins' and Claude's.
        app.MapGet("/api/commands", (string? folder) =>
            Results.Ok(SlashCommands.List(folder is not null && Path.IsPathFullyQualified(folder) && Directory.Exists(folder)
                ? folder
                : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile))));

        // A folder's files as a session's are listed and searched (paths relative to the folder), for the "@"
        // in a message box that has a folder and no session yet: the one in the empty main area. A folder that
        // isn't there yet answers nothing. Reading any folder is what /api/fs/list already does; this only
        // gives it the shape the "@" suggestions take.
        app.MapGet("/api/folder/fs/list", (string folder, string? path) =>
        {
            if (!Path.IsPathFullyQualified(folder) || !Directory.Exists(folder)) return Results.NotFound();
            var listing = SessionFileBrowser.List(folder, path);
            return listing is null ? Results.NotFound() : Results.Ok(listing);
        });
        app.MapGet("/api/folder/fs/search", (string folder, string q) =>
            !Path.IsPathFullyQualified(folder) || !Directory.Exists(folder)
                ? Results.NotFound()
                : Results.Ok(new { entries = SessionFileBrowser.Search(folder, q) }));

        // Hangar's own /hgr-* commands, each with what is on disk for it, for Settings → Commands.
        app.MapGet("/api/claude-commands", (IConfiguration config) => Results.Ok(new
        {
            enabled = config.GetValue("ClaudeCommands:Enabled", true),
            commands = ClaudeCommandStore.Status(),
        }));

        // ---- Recent launch presets & folders (shared across devices, persisted server-side) ---
        // The folder a session started from the empty main area goes to when no project is picked: Settings
        // → Projects shows and changes it, and the message box asks for a folder there just before it starts
        // the session (made, linked to the "Default folder" project, and a subfolder of its own if so set).
        app.MapGet("/api/default-folder", (DefaultFolderStore store) => Results.Ok(store.State()));
        app.MapPut("/api/default-folder", (DefaultFolderUpdate body, DefaultFolderStore store) =>
        {
            try { return Results.Ok(store.Update(body.Folder, body.Subfolders)); }
            catch (ArgumentException ex) { return Results.BadRequest(new { error = ex.Message }); }
        });
        app.MapPost("/api/default-folder/prepare", (DefaultFolderPrepare body, DefaultFolderStore store) =>
        {
            try { return Results.Ok(store.Prepare(body.Prompt)); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
            {
                return Results.BadRequest(new { error = $"Could not make the default folder: {ex.Message}" });
            }
        });

        app.MapGet("/api/recents", (RecentsStore store) => Results.Ok(store.Get()));
        app.MapPost("/api/recents/sessions", (RecentSession body, RecentsStore store) => Results.Ok(store.AddSession(body)));
        app.MapPost("/api/recents/sessions/remove", (RecentSession body, RecentsStore store) => Results.Ok(store.RemoveSession(body)));
        app.MapPost("/api/recents/sessions/reorder", (List<RecentSession> body, RecentsStore store) => Results.Ok(store.ReorderSessions(body)));
        app.MapPost("/api/recents/folders", (FolderRequest body, RecentsStore store) => Results.Ok(store.AddFolder(body.Path)));
        app.MapPost("/api/recents/folders/remove", (FolderRequest body, RecentsStore store) => Results.Ok(store.RemoveFolder(body.Path)));

        // ---- Claude Code's own conversations on this machine (~/.claude/projects) ------------------
        // Every one of them, Hangar's or not, so search can bring back a conversation whose session
        // Hangar no longer has. The first call reads a slice of each transcript; later ones only the
        // transcripts that changed.
        app.MapGet("/api/claude-conversations", async () =>
            Results.Ok(await Task.Run(ClaudeConversationIndex.List)));

        // ---- Projects (named groupings of folders, shared across devices) --------------------------
        // Every mutation answers with the whole list so a client can replace its state from the
        // response — linking a folder can also unlink it from another project, so a patch would need
        // to know more about the rules than the client should have to.
        app.MapGet("/api/projects", (ProjectStore store) => Results.Ok(store.List()));
        app.MapPost("/api/projects", (ProjectRequest body, ProjectStore store) =>
            store.Create(body.Name, body.Color, body.Folders, body.Icon) is { } list
                ? Results.Ok(list)
                : Results.BadRequest(new { error = "A project needs a name (and there is a limit on how many)." }));
        // A null name means "leave it alone"; a blank one is a bad request, not a missing project —
        // the store answers null to both, so the name is checked here to keep the two apart.
        app.MapPost("/api/projects/{id}", (string id, ProjectRequest body, ProjectStore store) =>
            body.Name is { } n && string.IsNullOrWhiteSpace(n)
                ? Results.BadRequest(new { error = "A project needs a name." })
                : store.Update(id, body.Name, body.Color, body.Icon) is { } list ? Results.Ok(list) : Results.NotFound());
        app.MapDelete("/api/projects/{id}", (string id, ProjectStore store) =>
            store.Delete(id) is { } list ? Results.Ok(list) : Results.NotFound());
        app.MapPost("/api/projects/{id}/folders", (string id, FolderRequest body, ProjectStore store) =>
            store.AddFolder(id, body.Path) is { } list ? Results.Ok(list) : Results.NotFound());
        app.MapPost("/api/projects/{id}/folders/remove", (string id, FolderRequest body, ProjectStore store) =>
            store.RemoveFolder(id, body.Path) is { } list ? Results.Ok(list) : Results.NotFound());

        // The repos a project's sessions can review, beside the folders they run in. A project is a
        // piece of work rather than a checkout, and the work spans more repos than any one session.
        // The name is checked here rather than read off a null from the store, which says only
        // "no" — and would report a project that doesn't exist as a bad repository name.
        app.MapPost("/api/projects/{id}/repos", (string id, RepoRequest body, ProjectStore store) =>
            SessionRepoStore.Clean(body.Repo) is null
                ? Results.BadRequest(new { error = "that is not a repository name" })
                : store.AddRepo(id, body.Repo) is { } list ? Results.Ok(list) : Results.NotFound());
        app.MapPost("/api/projects/{id}/repos/remove", (string id, RepoRequest body, ProjectStore store) =>
            store.RemoveRepo(id, body.Repo) is { } list ? Results.Ok(list) : Results.NotFound());

        // SSH connections saved with a project, offered when one of its sessions opens a remote files
        // tab. Saved without any secret — see RemoteConnection. A body without a known id adds one.
        app.MapPost("/api/projects/{id}/connections", (string id, RemoteConnection body, ProjectStore store) =>
            store.SaveConnection(id, body) is { } list ? Results.Ok(list) : Results.BadRequest(new { error = "could not save the connection" }));
        app.MapDelete("/api/projects/{id}/connections/{connectionId}", (string id, string connectionId, ProjectStore store) =>
            store.DeleteConnection(id, connectionId) is { } list ? Results.Ok(list) : Results.NotFound());

        // Remote files tabs (SSH/SFTP) and pasting between panels — see Remote/RemoteEndpoints.cs.
        Remote.RemoteEndpoints.Map(app);

        // This node, its peers, and /n/{id}/… — see Nodes/NodeEndpoints.cs.
        Nodes.NodeEndpoints.Map(app);
        Nodes.CarryEndpoints.Map(app);

        // Widgets, for the browser and for a session writing them — see Widgets/WidgetEndpoints.cs.
        Widgets.WidgetEndpoints.Map(app);

        // ---- Session templates (named launch presets: project, folder, prompt template) ------------
        // Same shape as the projects above — every mutation answers with the whole list, so a client
        // replaces its state from the response rather than patching it.
        app.MapGet("/api/templates", (TemplateStore store) => Results.Ok(store.List()));
        app.MapPost("/api/templates", (SessionTemplatePatch body, TemplateStore store) =>
            store.Create(body) is { } list
                ? Results.Ok(list)
                : Results.BadRequest(new { error = "A template needs a name (and there is a limit on how many)." }));
        // A null name means "leave it alone"; a blank one is a bad request, not a missing template —
        // the store answers null to both, so the name is checked here to keep the two apart.
        app.MapPost("/api/templates/{id}", (string id, SessionTemplatePatch body, TemplateStore store) =>
            body.Name is { } n && string.IsNullOrWhiteSpace(n)
                ? Results.BadRequest(new { error = "A template needs a name." })
                : store.Update(id, body) is { } list ? Results.Ok(list) : Results.NotFound());
        app.MapDelete("/api/templates/{id}", (string id, TemplateStore store) =>
            store.Delete(id) is { } list ? Results.Ok(list) : Results.NotFound());

        // ---- Colour themes (the ones beyond the client's built-ins) --------------------------------
        // Every mutation answers with the whole state, like the templates above.
        app.MapGet("/api/themes", (Web.ThemeStore store) => Results.Ok(store.State()));
        app.MapPost("/api/themes", (Web.UiThemePatch body, Web.ThemeStore store) =>
            store.Create(body) is { } state
                ? Results.Ok(state)
                : Results.BadRequest(new { error = "A theme needs a name and a base (and there is a limit on how many)." }));
        app.MapPost("/api/themes/{id}", (string id, Web.UiThemePatch body, Web.ThemeStore store) =>
            (body.Name is { } n && string.IsNullOrWhiteSpace(n)) || (body.Base is { } b && !Web.ThemeStore.IsThemeId(b))
                ? Results.BadRequest(new { error = "A theme needs a name and a base." })
                : store.Update(id, body) is { } state ? Results.Ok(state) : Results.NotFound());
        app.MapDelete("/api/themes/{id}", (string id, Web.ThemeStore store) =>
            store.Delete(id) is { } state ? Results.Ok(state) : Results.NotFound());

        // ---- Schedules (a template plus a clock) --------------------------------------------------
        // Same shape again: the whole list comes back from every mutation. The list carries each
        // schedule's next fire time computed server-side, because the client has neither the cron
        // parser nor — after a reboot — any idea when the daemon last ran.
        app.MapGet("/api/schedules", (ScheduleStore store) => Results.Ok(WithNext(store.List())));
        app.MapPost("/api/schedules", (SessionSchedulePatch body, ScheduleStore store) =>
            store.Create(body) is { } list
                ? Results.Ok(WithNext(list))
                : Results.BadRequest(new { error = "A schedule needs a name (and there is a limit on how many)." }));
        app.MapPost("/api/schedules/{id}", (string id, SessionSchedulePatch body, ScheduleStore store) =>
            body.Name is { } n && string.IsNullOrWhiteSpace(n)
                ? Results.BadRequest(new { error = "A schedule needs a name." })
                : store.Update(id, body) is { } list ? Results.Ok(WithNext(list)) : Results.NotFound());
        app.MapDelete("/api/schedules/{id}", (string id, ScheduleStore store, SessionManager mgr) =>
        {
            if (store.Delete(id) is not { } list) return Results.NotFound();
            // The sessions it started stay — they are real work, and deleting the clock is not a
            // statement about them — but they stop claiming a schedule that no longer exists.
            mgr.ForgetSchedule(id);
            return Results.Ok(WithNext(list));
        });
        // Fire one now, without touching its clock: the way to find out whether a schedule does what
        // you meant before leaving it to run at 03:00.
        app.MapPost("/api/schedules/{id}/run", async (string id, ScheduleService schedules) =>
            await schedules.RunNowAsync(id) is { } error
                ? Results.BadRequest(new { error })
                : Results.Ok());

        // Virtual folders: named boxes inside a project that hold sessions filed there by hand. A
        // group id addresses a group on its own (they are unique across the file), so editing and
        // deleting one doesn't route through the project that holds it.
        // AddGroup answers null to both "blank name" and "no such project", so the name is checked
        // here to keep the two apart — the same split the update route below makes.
        app.MapPost("/api/projects/{id}/groups", (string id, GroupRequest body, ProjectStore store) =>
            string.IsNullOrWhiteSpace(body.Name)
                ? Results.BadRequest(new { error = "A group needs a name." })
                : store.AddGroup(id, body.Name, body.Color, body.Icon) is { } list
                    ? Results.Ok(list)
                    : Results.NotFound());
        app.MapPost("/api/projects/groups/{groupId}", (string groupId, GroupRequest body, ProjectStore store) =>
            body.Name is { } n && string.IsNullOrWhiteSpace(n)
                ? Results.BadRequest(new { error = "A group needs a name." })
                : store.UpdateGroup(groupId, body.Name, body.Color, body.Icon) is { } list
                    ? Results.Ok(list)
                    : Results.NotFound());
        app.MapDelete("/api/projects/groups/{groupId}", (string groupId, ProjectStore store) =>
            store.DeleteGroup(groupId) is { } list ? Results.Ok(list) : Results.NotFound());
        // Arranging a project's boxes — the whole order, not the move that produced it; see
        // ProjectStore.ReorderGroups.
        app.MapPost("/api/projects/{id}/groups/reorder", (string id, GroupOrderRequest body, ProjectStore store) =>
            store.ReorderGroups(id, body.Ids) is { } list ? Results.Ok(list) : Results.NotFound());
        // Filing sessions into one (a null groupId takes them out). It goes through the manager rather
        // than the store because the membership is keyed by the session's conversation, which only the
        // manager can resolve — and because every browser has to be told the session list changed.
        //
        // A list rather than the one session the route used to name: a fork is drawn under the session
        // it branched from, so a branch is filed as a unit, and one call is one write and one push to
        // every browser instead of the rows landing one at a time.
        app.MapPost("/api/sessions/group", (SessionGroupRequest body, SessionManager mgr) =>
        {
            var ids = (body.Ids ?? []).Where(i => !string.IsNullOrWhiteSpace(i)).ToList();
            if (ids.Count == 0) return Results.BadRequest(new { error = "No sessions to file." });
            return mgr.SetGroup(ids, string.IsNullOrWhiteSpace(body.GroupId) ? null : body.GroupId) is { } list
                ? Results.Ok(list)
                : Results.NotFound();
        });

        // Putting a session under another in the list; a blank/absent parent takes it back out to the
        // top level. The same link a fork gets, drawn by hand — see SessionManager.SetParent. A move
        // the list cannot draw (a loop) is the request's fault, not a missing session, so it is told
        // apart from one naming a session that is gone.
        app.MapPost("/api/sessions/{id}/parent", (string id, SessionParentRequest body, SessionManager mgr) =>
        {
            try
            {
                return mgr.SetParent(id, string.IsNullOrWhiteSpace(body.ParentId) ? null : body.ParentId)
                    ? Results.NoContent()
                    : Results.NotFound();
            }
            catch (InvalidOperationException ex)
            {
                return Results.BadRequest(new { error = ex.Message });
            }
        });

        // ---- Web Push subscriptions (background notifications when the tab/PWA is closed) ----------
        // The VAPID public key is not secret and is needed before the browser can subscribe, so its
        // config endpoint is on the public allowlist in TokenAuthMiddleware; subscribe/unsubscribe are
        // token-gated like everything else.
        // Null while the stored keypair couldn't be used (see VapidKeyStore.Ephemeral): a device that
        // subscribed against this run's stand-in key would be bound to a private half that disappears
        // with the process, and nothing on either side can detect that afterwards. The client reads a
        // missing key as "push isn't available here", which is exactly what it is until the file is fixed.
        app.MapGet("/api/push/config", (VapidKeyStore vapid) =>
            Results.Ok(new { publicKey = vapid.Ephemeral ? null : vapid.Keys.PublicKey }));
        app.MapPost("/api/push/subscribe", (PushSubscribeRequest body, PushSubscriptionStore store) =>
        {
            if (body.Endpoint is null || body.Keys?.P256dh is null || body.Keys?.Auth is null)
                return Results.BadRequest(new { error = "invalid subscription" });
            // Every browser's push service is an https URL. Holding the endpoint to that keeps this from
            // being a way to have the server POST to a plain-http address of the caller's choosing (a
            // service on this machine or its LAN, say).
            if (!Uri.TryCreate(body.Endpoint, UriKind.Absolute, out var endpoint) || endpoint.Scheme != Uri.UriSchemeHttps)
                return Results.BadRequest(new { error = "a push endpoint must be an https:// URL" });
            store.Add(new PushSubscriptionEntry(body.Endpoint, body.Keys.P256dh, body.Keys.Auth));
            return Results.Ok();
        });
        app.MapPost("/api/push/unsubscribe", (PushUnsubscribeRequest body, PushSubscriptionStore store) =>
        {
            if (!string.IsNullOrWhiteSpace(body.Endpoint)) store.Remove(body.Endpoint);
            return Results.Ok();
        });

        // ---- In-app update (staged by scripts\stage-update.ps1, applied by scripts\apply-update.ps1) ----
        // The running build, the staged one, and whether they differ. Also carried on the /hub/events
        // snapshot, so the button appears the moment a build is staged; this is the initial read.
        app.MapGet("/api/update", (Update.UpdateService updates) => Results.Ok(updates.Status));

        // Look for a newer release now rather than at the next interval (a release build only; see
        // Update:Source). Waits for the answer, download and staging included, and returns the status;
        // the look carries on if the request goes away first. Within a minute of the last look, that one's.
        app.MapPost("/api/update/check", async (Update.UpdateService updates, Update.GitHubReleaseSource releases,
            CancellationToken ct) =>
        {
            if (!releases.Active)
                return Results.Conflict(new { error = "this build does not look for releases (Update:Source)" });
            await releases.CheckNowAsync(ct);
            return Results.Ok(updates.Status);
        });

        // Apply the staged build: hand off to the detached updater and start shutting down. The reply
        // is the last thing this build says — the browser reconnects to the new one a few seconds later,
        // by which time the sessions that were running have been resumed.
        app.MapPost("/api/update/apply", (Update.UpdateService updates) =>
        {
            var status = updates.Apply();
            return status.State == UpdateState.Applying
                ? Results.Accepted("/api/update", status)
                : Results.BadRequest(new { error = status.Error ?? "could not apply the update", status });
        });

        var defaultFolder = app.Configuration["FileSystem:DefaultFolder"];
        app.MapGet("/api/fs/browse", (string? path) => Results.Ok(FileSystemBrowser.Browse(path, defaultFolder)));

        // ---- General server-filesystem browsing for the sidebar Files panel (absolute paths, not
        //      confined to a session). Same token auth as everything under /api. -------------------
        // `hidden=true` lists hidden and system entries too (the panel's Show hidden files switch).
        app.MapGet("/api/fs/list", (string? path, bool? hidden) =>
            Results.Ok(ServerFileBrowser.Browse(path, defaultFolder, hidden == true)));
        // A path typed into the Files panel's address field, resolved to the folder the tree should open
        // (a file resolves to its folder). Relative paths are taken against the folder selected there.
        app.MapGet("/api/fs/resolve", (string? path, string? @base, bool? hidden) =>
            Results.Ok(ServerFileBrowser.Resolve(path, @base, defaultFolder, hidden == true)));

        app.MapGet("/api/fs/file", (string path, bool? download, HttpContext http) =>
        {
            if (IsDevicePath(path)) return Results.BadRequest(new { error = "not a file path" });
            var full = Path.GetFullPath(path);
            if (!File.Exists(full)) return Results.NotFound();
            var contentType = SessionFileBrowser.ContentType(full);
            var name = Path.GetFileName(full);
            // Force revalidation: the URL is stable per path, so without this the browser serves a
            // stale heuristically-cached body after the file changes. ETag/Last-Modified still yield a
            // cheap 304 when unchanged.
            http.Response.Headers.CacheControl = "no-cache";
            GuardServedFile(http.Response, contentType);
            return download == true
                ? Results.File(full, contentType, fileDownloadName: name, enableRangeProcessing: true)
                : Results.File(full, contentType, enableRangeProcessing: true);
        });

        // Mint a preview ticket for the folder a file lives in, so the HTML preview can load that
        // file by URL and let the browser resolve its relative assets the ordinary way. Answers with
        // the ticket and the file's name within the folder — the two halves of the frame's src.
        //
        // This sits on the protected API, unlike the serving endpoint below: asking for a ticket is
        // the privileged half, and using one is not. It takes an absolute path because both viewers
        // already have one.
        //
        // Note what a ticket is NOT: it is not /api/fs/file with a different spelling. That endpoint
        // is equally unconfined but demands the bearer token on every request, and dies when the
        // token is revoked. A ticket is a second credential — bearer-less, shareable, and held by
        // the previewed page itself, which can read it out of location.pathname. So this hands out
        // rather less than the caller's own token already reaches: the root is one folder's subtree,
        // reads only, minus its dotted and hidden entries, and it expires (see PreviewTicketStore
        // and HtmlPreview.IsServable).
        app.MapPost("/api/fs/preview-ticket", (FsPathRequest body, Web.PreviewTicketStore tickets) =>
        {
            var full = Path.GetFullPath(body.Path);
            if (!File.Exists(full)) return Results.NotFound();
            var dir = Path.GetDirectoryName(full);
            if (string.IsNullOrEmpty(dir)) return Results.BadRequest(new { error = "no containing folder" });
            // A file sitting at the top of a volume would otherwise mint a ticket rooted at the
            // whole drive. Nothing legitimate previews out of C:\, and the subtree grant makes the
            // difference between that and an ordinary folder enormous.
            if (Path.GetPathRoot(dir)!.Equals(dir, StringComparison.OrdinalIgnoreCase))
                return Results.BadRequest(new { error = "cannot preview from a drive root" });
            return Results.Ok(new { ticket = tickets.Mint(dir), name = Path.GetFileName(full) });
        });

        // Serve a ticketed folder to the HTML preview frame. The frame loads its document from here
        // by URL, so a relative src in the page resolves against this path the way it would in any
        // browser and arrives back here as an ordinary subresource GET — no rewriting of the page,
        // and no asset class left out (stylesheets, fonts, media, whatever a script fetches).
        //
        // Reachable WITHOUT the bearer token (see TokenAuthMiddleware): a frame navigation can't set
        // an Authorization header, and this app authenticates with a token out of localStorage and
        // sets no cookies at all, so nothing rides along on the request. The ticket in the path is
        // the whole credential: 32 random bytes, read-only, covering one folder AND EVERYTHING
        // UNDER IT — it has to reach `./img/logo.png` — less its dotted and hidden entries, which
        // HtmlPreview.IsServable declines so that previewing a page at the top of a repo doesn't
        // hand it .git/config and .env.
        app.MapGet("/api/preview/{ticket}/{**path}", (string ticket, string? path, Web.PreviewTicketStore tickets, HttpContext http) =>
        {
            var root = tickets.Resolve(ticket);
            if (root is null) return Results.NotFound();

            // The sandbox, restated as a header, because the iframe attribute only covers the frame:
            // paste a ticket URL into the address bar and the document would otherwise load as a
            // first-class page at this app's origin, with the run of localStorage — where the bearer
            // token lives — and of the API. `sandbox` is the one CSP directive used, deliberately:
            // it forces an opaque origin however the page was reached, while saying nothing about
            // where the page may load things from, so a preview that pulls webfonts or a CDN script
            // still looks like itself. Harmless on the non-document responses, which ignore it.
            http.Response.Headers.ContentSecurityPolicy = "sandbox allow-scripts allow-forms allow-popups allow-modals";
            http.Response.Headers.XContentTypeOptions = "nosniff";
            // Requests a page makes in CORS mode — webfonts, fetch/XHR — carry `Origin: null` from
            // that opaque origin and are refused without this. (Plain subresource loads, the images
            // and stylesheets this feature exists for, are no-cors and send no Origin at all; they
            // never needed it.) Safe to open to all comers: the endpoint carries no cookies, so `*`
            // grants a reader nothing it couldn't get by requesting the URL directly.
            http.Response.Headers.AccessControlAllowOrigin = "*";
            // The URL is stable per file, so without this a stale heuristically-cached body outlives
            // an edit. The asset branches below still revalidate cheaply — Results.File sends
            // Last-Modified and an ETag — but the document and the bridge go out through
            // Results.Bytes/Results.Text, which send neither, so those two are re-fetched in full on
            // every frame load. They are small, and a preview showing yesterday's page would be a
            // far worse trade.
            http.Response.Headers.CacheControl = "no-cache";

            path ??= "";
            if (path.Equals(Web.HtmlPreview.ScrollBridgePath, StringComparison.OrdinalIgnoreCase))
                return Results.Text(Web.HtmlPreview.ScrollBridge, "text/javascript; charset=utf-8");
            // Nothing else in the reserved namespace exists, and it must not fall through to the
            // disk: a folder really called __cw would otherwise answer here. Matched without regard
            // to case, like the filesystem underneath it, so __CW/ can't walk around the guard.
            if (path.StartsWith(Web.HtmlPreview.ReservedPrefix, StringComparison.OrdinalIgnoreCase))
                return Results.NotFound();

            var full = SessionFileBrowser.ResolveSafe(root, path);
            // ResolveSafe only says the path doesn't *spell* its way out of the root; IsServable is
            // what says it doesn't link its way out, and that it isn't one of the things this ticket
            // was never meant to reach. Both, in that order.
            if (full is null || !File.Exists(full)) return Results.NotFound();
            if (!Web.HtmlPreview.IsServable(root, full)) return Results.NotFound();

            var contentType = Web.HtmlPreview.ContentType(full);
            if (!Web.HtmlPreview.IsHtml(full))
                return Results.File(full, contentType, enableRangeProcessing: true);

            // A document too big to hold in memory goes out whole and unbridged — nothing to
            // scroll-restore is a better failure than nothing to read.
            var length = new FileInfo(full).Length;
            if (length > MaxBridgedDocument)
                return Results.File(full, contentType, enableRangeProcessing: true);

            var document = File.ReadAllBytes(full);
            // A UTF-16 document is served exactly as it arrived, without the charset above and
            // without the bridge: either one visibly wrecks it, and it renders correctly on its own
            // BOM (see HtmlPreview.IsUtf16).
            if (Web.HtmlPreview.IsUtf16(document))
                return Results.File(full, "text/html", enableRangeProcessing: true);

            // Appended as bytes rather than by decoding and re-encoding: the tag is pure ASCII, so
            // it lands correctly on the end of any UTF-8 document without this handler needing an
            // opinion about the text in front of it.
            var tag = System.Text.Encoding.UTF8.GetBytes(Web.HtmlPreview.ScrollBridgeTag(path));
            var body = new byte[document.Length + tag.Length];
            document.CopyTo(body, 0);
            tag.CopyTo(body, document.Length);
            return Results.Bytes(body, contentType);
        });

        app.MapPost("/api/fs/write", (FsWriteRequest body) =>
            ServerFileBrowser.WriteText(body.Path, body.Content ?? "")
                ? Results.Ok()
                : Results.BadRequest(new { error = "could not write file" }));

        app.MapPost("/api/fs/mkdir", (FsPathRequest body) =>
        {
            var full = ServerFileBrowser.Mkdir(body.Path);
            return full is null ? Results.BadRequest(new { error = "could not create folder" }) : Results.Ok(new { path = full });
        });

        app.MapPost("/api/fs/new-file", (FsPathRequest body) =>
        {
            var full = ServerFileBrowser.NewFile(body.Path);
            return full is null ? Results.BadRequest(new { error = "could not create file" }) : Results.Ok(new { path = full });
        });

        app.MapPost("/api/fs/rename", (FsRenameRequest body) =>
        {
            var full = ServerFileBrowser.Rename(body.Path, body.NewName);
            return full is null ? Results.BadRequest(new { error = "could not rename" }) : Results.Ok(new { path = full });
        });

        // Move files and folders into another folder (the Files tree's drag and drop). Per path, like a
        // paste: what could not move is listed, and the rest still goes.
        app.MapPost("/api/fs/move", (FsMoveRequest body) =>
        {
            if (body.Paths is not { Count: > 0 }) return Results.BadRequest(new { error = "nothing to move" });
            if (string.IsNullOrWhiteSpace(body.Folder)) return Results.BadRequest(new { error = "no target folder" });
            return Results.Ok(Remote.FileTransfer.MoveAbsolute(body.Paths, body.Folder));
        });

        app.MapPost("/api/fs/upload", async (HttpRequest req) =>
        {
            if (!req.HasFormContentType) return Results.BadRequest(new { error = "expected multipart form" });
            var form = await req.ReadFormAsync();
            var folder = form["path"].ToString();
            if (string.IsNullOrWhiteSpace(folder)) return Results.BadRequest(new { error = "no target folder" });
            if (form.Files.Count == 0) return Results.BadRequest(new { error = "no files" });

            var paths = new List<string>();
            foreach (var file in form.Files)
            {
                await using var stream = file.OpenReadStream();
                var full = await ServerFileBrowser.SaveUpload(folder, file.FileName, stream);
                if (full is null) return Results.BadRequest(new { error = "invalid folder" });
                paths.Add(full);
            }
            return Results.Ok(new { paths });
        });

        app.MapPost("/api/fs/delete", (FsPathRequest body) =>
            ServerFileBrowser.Delete(body.Path) ? Results.Ok() : Results.BadRequest(new { error = "could not delete" }));

        // ---- This machine's desktop: show a file in Explorer / Finder, or open it in its own app. Only for
        //      a browser on this machine — the window opens here, so it is no use to anyone else (see
        //      DesktopShell). The page asks first, and offers the buttons only where they would work. --------
        app.MapGet("/api/desktop", (HttpContext ctx) => Results.Ok(DesktopShell.Describe(ctx)));
        app.MapPost("/api/desktop/reveal", (FsPathRequest body, HttpContext ctx) => DesktopAction(body, ctx, open: false));
        app.MapPost("/api/desktop/open", (FsPathRequest body, HttpContext ctx) => DesktopAction(body, ctx, open: true));

        // ---- Web pages linked to a session. The links themselves ride the session's UI bag, like its
        //      open file tabs do; only this needs the server, because the one thing that decides
        //      whether a page can be shown in a tab at all — its framing headers — is invisible to a
        //      browser. See Web/LinkProbe.cs.
        //
        //      This fetches a caller-named URL from the server, so it is an SSRF surface, and
        //      deliberately does not filter private addresses: a self-hosted Jira or wiki on the LAN
        //      is the case it exists for. It reads a title and a set of headers with no credentials
        //      of ours attached, and the caller is already authenticated to an API that launches
        //      processes and reads the whole disk — so it grants nothing that caller did not have.
        //      Keep it that way: never let it forward a request body, a header, or a cookie. --------
        app.MapGet("/api/web/link-probe", async (string url, Web.LinkProbeService probe, CancellationToken ct) =>
            Results.Ok(await probe.ProbeAsync(url, ct)));

        // ---- Folders linked to a session (persisted per working directory, so they survive a restart
        //      and a resumed session's new id). Each mutation returns the updated list. --------------
        app.MapGet("/api/sessions/{id}/linked-folders", (string id, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            return info is null
                ? Results.NotFound()
                : Results.Ok(new { folders = links.Get(info.WorkingDirectory) });
        });

        app.MapPost("/api/sessions/{id}/linked-folders", (string id, FolderRequest body, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var folders = links.Add(info.WorkingDirectory, body.Path);
            return folders is null
                ? Results.BadRequest(new { error = "not a folder, or already this session's own folder" })
                : Results.Ok(new { folders });
        });

        app.MapPost("/api/sessions/{id}/linked-folders/remove", (string id, FolderRequest body, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            return info is null
                ? Results.NotFound()
                : Results.Ok(new { folders = links.Remove(info.WorkingDirectory, body.Path) });
        });

        // ---- Per-session file browsing. `dir` picks the root: empty = the session's working directory,
        //      otherwise another worktree of the same repo (read-only) or one of its linked folders.
        //      Anything else is rejected, so a client can't point the API at an arbitrary folder.
        //
        //      Asked with GetAny, so a closed session answers too: the folder is still there, and
        //      being able to read what a session left behind — its files, its diff, its reviews —
        //      is most of what you want from one you have finished with. Writes come along for the
        //      ride deliberately; the same reasoning the postponed pool already runs on. ----
        app.MapGet("/api/sessions/{id}/fs/list", (string id, string? path, string? dir, bool? all, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = BrowseRoot(info, dir, links);
            if (root is null) return Results.BadRequest(new { error = "invalid root" });
            // ?all=true: hidden entries too, for a copy of a folder from another machine (Nodes/PeerFileSide) —
            // and the answer says so, since a build from before this ignores the flag and leaves them out.
            var listing = SessionFileBrowser.List(root, path, all == true);
            if (listing is null) return Results.NotFound();
            return all == true ? Results.Ok(new { listing.Path, listing.Entries, includesHidden = true }) : Results.Ok(listing);
        });

        app.MapGet("/api/sessions/{id}/fs/raw", (string id, string path, bool? download, string? dir, SessionManager mgr, LinkedFolderStore links, HttpContext http) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = BrowseRoot(info, dir, links);
            if (root is null) return Results.BadRequest(new { error = "invalid root" });
            var full = SessionFileBrowser.ResolveSafe(root, path);
            if (full is null || !File.Exists(full)) return Results.NotFound();

            var contentType = SessionFileBrowser.ContentType(full);
            var name = Path.GetFileName(full);
            // Force revalidation: the URL is stable per path, so without this the browser serves a
            // stale heuristically-cached body after the file changes. ETag/Last-Modified still yield a
            // cheap 304 when unchanged.
            http.Response.Headers.CacheControl = "no-cache";
            GuardServedFile(http.Response, contentType);
            return download == true
                ? Results.File(full, contentType, fileDownloadName: name, enableRangeProcessing: true)
                : Results.File(full, contentType, enableRangeProcessing: true);
        });

        app.MapGet("/api/sessions/{id}/fs/search", (string id, string q, string? dir, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = BrowseRoot(info, dir, links);
            if (root is null) return Results.BadRequest(new { error = "invalid root" });
            return Results.Ok(new { entries = SessionFileBrowser.Search(root, q) });
        });

        // Where a name appears across the files of the session's folder (or the worktree or linked folder
        // being browsed) — for going from a name in one file to its declaration in another.
        app.MapGet("/api/sessions/{id}/fs/grep",
            async (string id, string word, string? dir, SessionManager mgr, LinkedFolderStore links, CancellationToken ct) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = BrowseRoot(info, dir, links);
            if (root is null) return Results.BadRequest(new { error = "invalid root" });
            if (!GitGrep.IsWord(word)) return Results.BadRequest(new { error = "invalid word" });
            return Results.Ok(await GitGrep.WorkingTreeAsync(root, word, ct));
        });

        app.MapPost("/api/sessions/{id}/fs/write", (string id, FileWriteRequest body, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = WriteRoot(info, body.Dir, links);
            if (root is null) return Results.BadRequest(new { error = "invalid root" });
            return SessionFileBrowser.Write(root, body.Path, body.Content ?? "")
                ? Results.Ok()
                : Results.BadRequest(new { error = "invalid path" });
        });

        // Save an image (e.g. pasted into the terminal) into .hangar/uploads/ under the working
        // dir, so its path can be handed to the Claude session. Body is base64 to keep JSON transport.
        app.MapPost("/api/sessions/{id}/fs/upload-image", (string id, ImageUploadRequest body, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();

            byte[] bytes;
            try { bytes = Convert.FromBase64String(body.DataBase64 ?? ""); }
            catch { return Results.BadRequest(new { error = "invalid base64" }); }
            if (bytes.Length == 0 || bytes.Length > MaxImageBytes)
                return Results.BadRequest(new { error = "empty or too large" });

            var ext = (body.Ext ?? "png").Trim().TrimStart('.').ToLowerInvariant();
            if (!AllowedImageExts.Contains(ext)) ext = "png";
            var name = $"pasted-{DateTime.Now:yyyyMMdd-HHmmss-fff}.{ext}";
            var rel = $"{UploadsFolder}/{name}";

            var full = SessionFileBrowser.WriteBytes(info.WorkingDirectory, rel, bytes);
            return full is null
                ? Results.BadRequest(new { error = "invalid path" })
                : Results.Ok(new { path = rel, fullPath = full });
        })
        // The image arrives base64-encoded, a third bigger than itself: room for the largest one accepted
        // above, which Kestrel's default 30 MB body limit cuts off at ~22 MB — a full-screen 5K capture
        // of a photo gets there.
        .WithMetadata(new Microsoft.AspNetCore.Mvc.RequestSizeLimitAttribute(MaxImageBytes / 3 * 4 + 64 * 1024));

        // Save files dropped on a message box (multipart "files") into .hangar/uploads/ under the working
        // dir, as upload-image does with a pasted image, keeping each file's own name (made unique). The
        // message names them by full path for Claude to read.
        app.MapPost("/api/sessions/{id}/fs/upload-attachment", async (string id, HttpRequest req, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (!req.HasFormContentType) return Results.BadRequest(new { error = "expected multipart form" });
            var form = await req.ReadFormAsync();
            if (form.Files.Count == 0) return Results.BadRequest(new { error = "no files" });

            var folder = SessionFileBrowser.ResolveSafe(info.WorkingDirectory, UploadsFolder);
            if (folder is null) return Results.BadRequest(new { error = "invalid path" });
            Directory.CreateDirectory(folder);
            SessionDataFolder.Claim(folder);

            var files = new List<object>();
            foreach (var file in form.Files)
            {
                await using var stream = file.OpenReadStream();
                var rel = await SessionFileBrowser.SaveUpload(info.WorkingDirectory, UploadsFolder, file.FileName, stream);
                if (rel is null) return Results.BadRequest(new { error = $"Couldn't save {file.FileName}" });
                files.Add(new { path = rel, fullPath = SessionFileBrowser.ResolveSafe(info.WorkingDirectory, rel) });
            }
            return Results.Ok(new { files });
        })
        // A dropped file can be a log or a PDF bigger than Kestrel's default 30 MB body.
        .WithMetadata(new Microsoft.AspNetCore.Mvc.RequestSizeLimitAttribute(MaxAttachmentBytes));

        // Upload one or more arbitrary files into a folder under the write root (multipart form:
        // a "path" field for the target folder — empty means the root — an optional "dir" naming a
        // linked folder to write into, and one or more "files").
        app.MapPost("/api/sessions/{id}/fs/upload", async (string id, HttpRequest req, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (!req.HasFormContentType) return Results.BadRequest(new { error = "expected multipart form" });

            var form = await req.ReadFormAsync();
            var folder = form["path"].ToString();
            var root = WriteRoot(info, form["dir"].ToString(), links);
            if (root is null) return Results.BadRequest(new { error = "invalid root" });
            if (form.Files.Count == 0) return Results.BadRequest(new { error = "no files" });

            var paths = new List<string>();
            foreach (var file in form.Files)
            {
                await using var stream = file.OpenReadStream();
                var rel = await SessionFileBrowser.SaveUpload(root, folder, file.FileName, stream);
                if (rel is null) return Results.BadRequest(new { error = "invalid folder" });
                paths.Add(rel);
            }
            return Results.Ok(new { paths });
        });

        // Rename a file/folder within the write root (bare new name, same parent).
        app.MapPost("/api/sessions/{id}/fs/rename", (string id, FileRenameRequest body, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = WriteRoot(info, body.Dir, links);
            if (root is null) return Results.BadRequest(new { error = "invalid root" });
            return SessionFileBrowser.Rename(root, body.Path, body.NewName)
                ? Results.Ok()
                : Results.BadRequest(new { error = "could not rename" });
        });

        // Delete a file/folder (recursively) within the write root.
        app.MapPost("/api/sessions/{id}/fs/delete", (string id, FolderRequest body, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = WriteRoot(info, body.Dir, links);
            if (root is null) return Results.BadRequest(new { error = "invalid root" });
            if (string.IsNullOrEmpty(body.Path) || !SessionFileBrowser.Delete(root, body.Path))
                return Results.BadRequest(new { error = "could not delete" });
            // A file that was staged but never committed also sits in the index: unlink it alone and
            // the next commit still records it, as a file that isn't there. Drop those entries too.
            return Results.Ok(new { unstaged = GitService.UnstageAdditions(root, body.Path) });
        });

        // Create a folder (possibly nested, e.g. "a/b/c") under the write root.
        app.MapPost("/api/sessions/{id}/fs/mkdir", (string id, FolderCreateRequest body, SessionManager mgr, LinkedFolderStore links) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = WriteRoot(info, body.Dir, links);
            if (root is null) return Results.BadRequest(new { error = "invalid root" });
            var rel = SessionFileBrowser.CreateDir(root, body.Path ?? "");
            return rel is null
                ? Results.BadRequest(new { error = "invalid path" })
                : Results.Ok(new { path = rel });
        });

        // Postponed messages: drafts stashed while Claude is busy, persisted server-side per session
        // (in .hangar/postponed/<id>.json under the working dir, alongside the images they reference)
        // so they survive a reload and are shared across devices. Keyed by session id, so sessions that
        // share a working directory each keep their own pool (a resume gets a fresh session id → empty).
        // Answered for a closed session as well as a live one (FolderOf, not Get): the pool outlives
        // the process that stashed it, and its count is on the row either way -- a number the list
        // shows and nothing can open would be a poor joke.
        app.MapGet("/api/sessions/{id}/postponed", (string id, SessionManager mgr) =>
        {
            var dir = mgr.FolderOf(id);
            if (dir is null) return Results.NotFound();
            return Results.Content(PostponedStore.ReadJson(dir, id) ?? "[]", "application/json");
        });

        // Writable for a closed session too, for the same reason: discarding a message you are no
        // longer going to send is the other half of being able to read it.
        app.MapPut("/api/sessions/{id}/postponed", async (string id, HttpContext ctx, SessionManager mgr) =>
        {
            var dir = mgr.FolderOf(id);
            if (dir is null) return Results.NotFound();
            // The cap is on characters, checked once the body is read; the request is held to what that
            // many could take in UTF-8 before anything is read, so an oversized body is never buffered.
            const int maxChars = 512 * 1024;
            if (ctx.Request.ContentLength > maxChars * 4L) return Results.BadRequest(new { error = "too large" });
            if (ctx.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
                limit.MaxRequestBodySize = maxChars * 4L;
            using var reader = new StreamReader(ctx.Request.Body);
            var body = await reader.ReadToEndAsync();
            if (body.Length > maxChars) return Results.BadRequest(new { error = "too large" });
            return PostponedStore.Write(dir, id, System.Text.Encoding.UTF8.GetBytes(body))
                ? Results.Ok()
                : Results.BadRequest(new { error = "Could not save the postponed messages." });
        });

        // Stash one message in a session's pool from outside a browser — the screenshot app's
        // "Postpone". The same body as /message: images are paths upload-image answered with. Added on
        // the server rather than by a client's read-edit-write of the whole pool, which could drop a
        // browser's save or auto-send's take landing in between. A closed session's pool takes it too.
        app.MapPost("/api/sessions/{id}/postponed/items", (string id, MessageRequest body, SessionManager mgr) =>
        {
            var dir = mgr.FolderOf(id);
            if (dir is null) return Results.NotFound(new { error = "No session with that id." });
            var images = (body.Images ?? []).Distinct().ToArray();
            if (string.IsNullOrWhiteSpace(body.Text) && images.Length == 0)
                return Results.BadRequest(new { error = "Nothing to postpone." });
            if (images.Length > MaxImagesPerMessage)
                return Results.BadRequest(new { error = $"At most {MaxImagesPerMessage} images per message." });
            // The whole pool may be no bigger than this through PUT; one message no bigger either.
            if ((body.Text?.Length ?? 0) > 512 * 1024) return Results.BadRequest(new { error = "too large" });
            var resolved = new List<(string, string)>(images.Length);
            foreach (var image in images)
            {
                var full = UploadedImagePath(dir, image);
                if (full is null) return Results.BadRequest(new { error = $"Not an uploaded image: {image}" });
                resolved.Add((Path.GetRelativePath(dir, full).Replace('\\', '/'), full));
            }
            return PostponedStore.Append(dir, id, body.Text ?? "", resolved) switch
            {
                PostponedStore.AppendResult.Added => Results.Ok(),
                PostponedStore.AppendResult.Full => Results.BadRequest(new
                {
                    error = $"The session already has {PostponedStore.MaxItems} postponed messages. Send or discard some first.",
                }),
                _ => Results.BadRequest(new { error = "Could not save the postponed message." }),
            };
        });

        // The message being written in the Compose window and not sent yet (ComposeDraftStore), so it
        // survives a reload and follows the session to another device. Closed sessions too, as the pool:
        // a long prompt half-written for a session that has since stopped is still yours to finish.
        app.MapGet("/api/sessions/{id}/compose-draft", (string id, SessionManager mgr) =>
        {
            var dir = mgr.FolderOf(id);
            if (dir is null) return Results.NotFound();
            return Results.Content(ComposeDraftStore.ReadJson(dir, id) ?? "null", "application/json");
        });

        // The whole draft, rewritten as it is typed; an empty body or JSON null forgets it.
        app.MapPut("/api/sessions/{id}/compose-draft", async (string id, HttpContext ctx, SessionManager mgr) =>
        {
            var dir = mgr.FolderOf(id);
            if (dir is null) return Results.NotFound();
            // As the postponed pool's: a cap in characters, and a body never buffered past what that many could take.
            const int maxChars = 512 * 1024;
            if (ctx.Request.ContentLength > maxChars * 4L) return Results.BadRequest(new { error = "too large" });
            if (ctx.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
                limit.MaxRequestBodySize = maxChars * 4L;
            using var reader = new StreamReader(ctx.Request.Body);
            var body = await reader.ReadToEndAsync();
            if (body.Length > maxChars) return Results.BadRequest(new { error = "too large" });
            var forget = string.IsNullOrWhiteSpace(body) || body.Trim() == "null";
            if (!forget)
            {
                // Kept as the browser sent it, but only if it is the object it should be: the file is
                // read back by every device, and one that isn't JSON would break each of them.
                try
                {
                    using var doc = System.Text.Json.JsonDocument.Parse(body);
                    if (doc.RootElement.ValueKind != System.Text.Json.JsonValueKind.Object)
                        return Results.BadRequest(new { error = "Expected an object." });
                }
                catch (System.Text.Json.JsonException)
                {
                    return Results.BadRequest(new { error = "Not JSON." });
                }
            }
            return ComposeDraftStore.Write(dir, id, forget ? null : System.Text.Encoding.UTF8.GetBytes(body))
                ? Results.Ok()
                : Results.BadRequest(new { error = "Could not save the draft." });
        });

        // The session's notes (SessionNoteStore): a Markdown file per conversation, read and written whole.
        // A closed session answers too — reading and adding to what you left yourself must not need the
        // session relaunched. A write names the revision it was made against; one that someone else (another
        // device, Claude through /api/self/notes) has written past since is refused with what is there now,
        // for the browser to offer theirs or keep its own.
        app.MapGet("/api/sessions/{id}/notes", (string id, SessionManager mgr) =>
        {
            if (mgr.GetAny(id) is not { } info
                || SessionNoteStore.KeyFor(info.Id, info.ClaudeSessionId) is not { } key) return Results.NotFound();
            return Results.Ok(NotesBody(info.WorkingDirectory, key));
        });

        app.MapPut("/api/sessions/{id}/notes", (string id, NotesWriteRequest body, SessionManager mgr) =>
        {
            if (mgr.GetAny(id) is not { } info
                || SessionNoteStore.KeyFor(info.Id, info.ClaudeSessionId) is not { } key) return Results.NotFound();
            return WriteNotes(info.WorkingDirectory, key, body);
        });

        // A conversation's notes by its folder, for one no session in the list holds any more: a Recent
        // entry's (the session was taken out of the list, its notes were not). Only a folder and
        // conversation the Recent tab or the session list names, so this writes nowhere else.
        app.MapGet("/api/notes/conversation", (string folder, string conversation, RecentsStore recents, SessionManager mgr) =>
            KnownConversation(folder, conversation, recents, mgr)
                ? Results.Ok(NotesBody(folder, conversation))
                : Results.NotFound());

        app.MapPut("/api/notes/conversation", (string folder, string conversation, NotesWriteRequest body,
            RecentsStore recents, SessionManager mgr) =>
            KnownConversation(folder, conversation, recents, mgr)
                ? WriteNotes(folder, conversation, body)
                : Results.NotFound());

        // Every note in the folders of the listed sessions and the Recent tab's entries, for the session
        // search to find a session by what its notes say, and for the Recent tab's marks. Fetched once per
        // opening, as the conversations are: searched, never edited, from here.
        app.MapGet("/api/notes", (RecentsStore recents, SessionManager mgr) =>
        {
            var sessions = mgr.List();
            var folders = sessions.Select(x => x.WorkingDirectory)
                .Concat(recents.Get().Sessions.Select(r => r.WorkingDirectory))
                .Where(f => !string.IsNullOrWhiteSpace(f))
                .Distinct(StringComparer.OrdinalIgnoreCase);
            var bySession = new List<object>();
            var byConversation = new List<object>();
            foreach (var folder in folders)
            {
                var found = SessionNoteStore.ListIn(folder, 20_000).ToList();
                if (found.Count == 0) continue;
                foreach (var s in sessions.Where(x => string.Equals(x.WorkingDirectory, folder, StringComparison.OrdinalIgnoreCase)))
                {
                    var key = SessionNoteStore.KeyFor(s.Id, s.ClaudeSessionId);
                    if (found.FirstOrDefault(n => n.Key == key) is { } n) bySession.Add(new { id = s.Id, text = n.Text });
                }
                foreach (var n in found.Where(n => ClaudeProjectData.IsConversationId(n.Key)))
                    byConversation.Add(new
                    {
                        folder,
                        conversation = n.Key,
                        rev = n.Rev,
                        preview = SessionNoteStore.PreviewOf(n.Text),
                        text = n.Text,
                    });
            }
            return Results.Ok(new { sessions = bySession, conversations = byConversation });
        });

        // Auto-send on or off for a session's pool (PostponedAutoSender does the sending). On needs a
        // live session — there is nothing to send into otherwise; off is accepted for any.
        app.MapPost("/api/sessions/{id}/postponed/auto", (string id, PostponedAutoRequest body, SessionManager mgr) =>
            mgr.SetPostponedAutoSend(id, body.Enabled) ? Results.Ok() : Results.NotFound());

        // The chat's marks — bookmarks, notes and to-dos on the conversation's text — kept per conversation
        // in .hangar/marks/<conversation>.json (ChatMarkStore), so they survive a reopen and are shared
        // across devices. Only the conversation the session is on: one the chat has moved away from (a
        // /clear) is no longer drawn there to mark, and checking it is what keeps the file name ours.
        // A closed session answers too: its conversation is still read, and ticking off its to-dos is
        // exactly what one does after.
        app.MapGet("/api/sessions/{id}/marks", (string id, string conversation, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null || info.ClaudeSessionId is not { } conv || conv != conversation
                || !ClaudeProjectData.IsConversationId(conv)) return Results.NotFound();
            return Results.Content(ChatMarkStore.ReadJson(info.WorkingDirectory, conv) ?? "[]", "application/json");
        });

        app.MapPut("/api/sessions/{id}/marks", async (string id, string conversation, HttpContext ctx, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null || info.ClaudeSessionId is not { } conv || conv != conversation
                || !ClaudeProjectData.IsConversationId(conv)) return Results.NotFound();
            // As the postponed pool's: a cap in characters, and a body never buffered past what that many could take.
            const int maxChars = 512 * 1024;
            if (ctx.Request.ContentLength > maxChars * 4L) return Results.BadRequest(new { error = "too large" });
            if (ctx.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
                limit.MaxRequestBodySize = maxChars * 4L;
            using var reader = new StreamReader(ctx.Request.Body);
            var body = await reader.ReadToEndAsync();
            if (body.Length > maxChars) return Results.BadRequest(new { error = "too large" });
            return ChatMarkStore.Write(info.WorkingDirectory, conv, System.Text.Encoding.UTF8.GetBytes(body))
                ? Results.Ok()
                : Results.BadRequest(new { error = "Could not save the marks." });
        });

        // The conversation's side questions (/btw) and their answers, which Claude keeps out of the
        // transcript: the chat reads each off the terminal and keeps it here (SideQuestionStore), to show
        // it in the conversation on every device. Only the conversation the session is on, as the marks.
        app.MapGet("/api/sessions/{id}/btw", (string id, string conversation, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null || info.ClaudeSessionId is not { } conv || conv != conversation
                || !ClaudeProjectData.IsConversationId(conv)) return Results.NotFound();
            return Results.Content(SideQuestionStore.ReadJson(info.WorkingDirectory, conv) ?? "[]", "application/json");
        });

        app.MapPost("/api/sessions/{id}/btw", (string id, string conversation, SideQuestionRequest body, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null || info.ClaudeSessionId is not { } conv || conv != conversation
                || !ClaudeProjectData.IsConversationId(conv)) return Results.NotFound();
            if (string.IsNullOrWhiteSpace(body.Answer) || body.Answer.Length > SideQuestionStore.MaxAnswerChars
                || body.Question is { Length: > SideQuestionStore.MaxQuestionChars })
                return Results.BadRequest(new { error = "Nothing to keep, or too much." });
            var question = string.IsNullOrWhiteSpace(body.Question) ? null : body.Question.Trim();
            var json = SideQuestionStore.Append(info.WorkingDirectory, conv, question, body.Answer, body.After);
            return json is null
                ? Results.BadRequest(new { error = "Could not save the side question." })
                : Results.Content(json, "application/json");
        });

        // Fold one down to its question in the chat, or open it again, on every device.
        app.MapPut("/api/sessions/{id}/btw/{itemId}", (string id, string itemId, string conversation, SideQuestionState body, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null || info.ClaudeSessionId is not { } conv || conv != conversation
                || !ClaudeProjectData.IsConversationId(conv)) return Results.NotFound();
            var json = SideQuestionStore.SetCollapsed(info.WorkingDirectory, conv, itemId, body.Collapsed);
            return json is null ? Results.NotFound() : Results.Content(json, "application/json");
        });

        // Filesystem change counter — the UI polls this to auto-refresh the tree.
        app.MapGet("/api/sessions/{id}/fs/version", (string id, SessionManager mgr) =>
        {
            var v = mgr.FsVersion(id);
            return v is null ? Results.NotFound() : Results.Ok(new { version = v });
        });

        // ---- Git status / diff for the session's working directory (or another worktree via ?dir=) ----
        // The optional `dir` selects a different worktree of the same repo; it's validated against the
        // repo's worktree list so callers can't point git at an arbitrary folder.
        app.MapGet("/api/sessions/{id}/git/worktrees", (string id, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            return info is null ? Results.NotFound() : Results.Ok(GitService.Worktrees(info.WorkingDirectory));
        });

        app.MapGet("/api/sessions/{id}/git/status", (string id, string? dir, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = GitService.ResolveWorktree(info.WorkingDirectory, dir);
            return root is null ? Results.BadRequest(new { error = "invalid worktree" }) : Results.Ok(GitService.Status(root));
        });

        app.MapGet("/api/sessions/{id}/git/diff", (string id, string path, string? dir, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var root = GitService.ResolveWorktree(info.WorkingDirectory, dir);
            if (root is null) return Results.BadRequest(new { error = "invalid worktree" });
            if (SessionFileBrowser.ResolveSafe(root, path) is null)
                return Results.BadRequest(new { error = "invalid path" });

            var status = GitService.Status(root);
            if (!status.IsRepo) return Results.Ok(new GitDiff(false, path, "", ""));
            var code = status.Files.TryGetValue(path, out var c) ? c : "";
            return Results.Ok(GitService.Diff(root, path, code));
        });

        // Discard a changed file's uncommitted edits, back to the last commit. In the session's own
        // folder only, like the other writes the changes view offers.
        app.MapPost("/api/sessions/{id}/git/discard", (string id, FolderRequest body, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (string.IsNullOrEmpty(body.Path) || SessionFileBrowser.ResolveSafe(info.WorkingDirectory, body.Path) is null)
                return Results.BadRequest(new { error = "invalid path" });
            var error = GitService.Discard(info.WorkingDirectory, body.Path);
            return error is null ? Results.Ok() : Results.BadRequest(new { error });
        });

        // Commit history (newest first, paged via skip/count).
        app.MapGet("/api/sessions/{id}/git/log", (string id, SessionManager mgr, int? skip, int? count, string? @ref, bool? all) =>
        {
            var info = mgr.GetAny(id);
            return info is null
                ? Results.NotFound()
                : Results.Ok(GitService.Log(info.WorkingDirectory, Math.Max(0, skip ?? 0), Math.Clamp(count ?? 50, 1, 200), @ref, all == true));
        });

        // Which worktree's branch the session's header shows: another worktree of its repo, named
        // by folder or by the branch checked out in it, or neither to go back to the session's own
        // folder. The browser's picker uses this; /api/self/worktree below is the same from inside.
        app.MapPost("/api/sessions/{id}/git/worktree", (string id, SelectWorktreeRequest body, SessionManager mgr) =>
            SelectWorktree(mgr, id, body));

        // Local branches (with any other-worktree locations) for the history branch picker.
        app.MapGet("/api/sessions/{id}/git/branches", (string id, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            return info is null ? Results.NotFound() : Results.Ok(GitService.Branches(info.WorkingDirectory));
        });

        // Files changed by a single commit.
        app.MapGet("/api/sessions/{id}/git/commit", (string id, string hash, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (!IsCommitHash(hash)) return Results.BadRequest(new { error = "invalid hash" });
            return Results.Ok(GitService.CommitInfo(info.WorkingDirectory, hash));
        });

        // Diff for one file within a commit.
        app.MapGet("/api/sessions/{id}/git/commit-diff", (string id, string hash, string path, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (!IsCommitHash(hash)) return Results.BadRequest(new { error = "invalid hash" });
            if (SessionFileBrowser.ResolveSafe(info.WorkingDirectory, path) is null)
                return Results.BadRequest(new { error = "invalid path" });
            return Results.Ok(GitService.CommitDiff(info.WorkingDirectory, hash, path));
        });

        // Full content of one file as of a commit (for the "full" view in the commit preview).
        app.MapGet("/api/sessions/{id}/git/commit-file", (string id, string hash, string path, SessionManager mgr) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (!IsCommitHash(hash)) return Results.BadRequest(new { error = "invalid hash" });
            if (SessionFileBrowser.ResolveSafe(info.WorkingDirectory, path) is null)
                return Results.BadRequest(new { error = "invalid path" });
            return Results.Ok(GitService.CommitFile(info.WorkingDirectory, hash, path));
        });

        // ---- GitHub pull requests a session can review (read through the gh CLI) ----
        // Every repo this session can review: its own folder's, the ones linked to the folder, and the
        // ones its project names. A session works in one folder but the work rarely stays there — and
        // a folder opened a level up over several repos has no remote of its own to speak for it.
        app.MapGet("/api/sessions/{id}/github/repos",
            (string id, SessionManager mgr, SessionRepoStore repos, ProjectStore projects) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            return Results.Ok(SessionRepos(info, repos, projects));
        });

        // Link a repo to this session's folder, or unlink it. Both answer with the whole list, so the
        // caller replaces its state from the response rather than patching and hoping.
        app.MapPost("/api/sessions/{id}/github/repos",
            (string id, RepoRequest body, SessionManager mgr, SessionRepoStore repos, ProjectStore projects) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (repos.Add(info.WorkingDirectory, body.Repo) is null)
                return Results.BadRequest(new { error = "that is not a repository name" });
            return Results.Ok(SessionRepos(info, repos, projects));
        });

        app.MapPost("/api/sessions/{id}/github/repos/remove",
            (string id, RepoRequest body, SessionManager mgr, SessionRepoStore repos, ProjectStore projects) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            repos.Remove(info.WorkingDirectory, body.Repo);
            return Results.Ok(SessionRepos(info, repos, projects));
        });

        // The repo's pull requests. `state` is open (the default), closed, merged or all.
        app.MapGet("/api/sessions/{id}/github/pulls",
            async (string id, string? state, string? repo, SessionManager mgr, CancellationToken ct) =>
        {
            var info = mgr.GetAny(id);
            return info is null
                ? Results.NotFound()
                : Results.Ok(await GitHubService.PullsAsync(info.WorkingDirectory, state, repo, ct));
        });

        // One file of a pull request, read whole at one of the commits the review points at, for the
        // reader who wants the file rather than the change to it. The ref is checked against the
        // commits the pull request actually names, so this cannot be pointed at an arbitrary one.
        app.MapGet("/api/sessions/{id}/github/pulls/{number:int}/file",
            async (string id, int number, string path, string? @ref, string? repo, SessionManager mgr, CancellationToken ct) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (number <= 0) return Results.BadRequest(new { error = "invalid pull request number" });
            if (string.IsNullOrWhiteSpace(path)) return Results.BadRequest(new { error = "invalid path" });

            var (sha, error) = await PullRefAsync(info.WorkingDirectory, number, @ref, repo, ct);
            if (error is not null) return Results.Ok(new GitHubFileContent(path, @ref ?? "", "", false, error));
            return Results.Ok(await GitHubService.FileAsync(info.WorkingDirectory, path, sha!, repo, ct));
        });

        // Where a name appears in the rest of a pull request's code, as one of its commits has it — for
        // going from a name in the review to its declaration in a file the review never touched. The
        // commit is checked against the review the same way a file read is.
        app.MapGet("/api/sessions/{id}/github/pulls/{number:int}/grep",
            async (string id, int number, string word, string? @ref, string? repo, SessionManager mgr, CancellationToken ct) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (number <= 0) return Results.BadRequest(new { error = "invalid pull request number" });
            if (!GitGrep.IsWord(word)) return Results.BadRequest(new { error = "invalid word" });

            var (sha, error) = await PullRefAsync(info.WorkingDirectory, number, @ref, repo, ct);
            if (error is not null) return Results.Ok(new GrepResult([], false, error));
            var target = GitHubService.Target(info.WorkingDirectory, repo);
            return Results.Ok(await GitGrep.AtCommitAsync(info.WorkingDirectory, sha!, number, target.NameWithOwner, word, ct));
        });

        // A pull request's commits, oldest first, for narrowing the review to one of them.
        app.MapGet("/api/sessions/{id}/github/pulls/{number:int}/commits",
            async (string id, int number, string? repo, SessionManager mgr, CancellationToken ct) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (number <= 0) return Results.BadRequest(new { error = "invalid pull request number" });
            return Results.Ok(await GitHubService.CommitsAsync(info.WorkingDirectory, number, repo, ct));
        });

        // What one of those commits changes, file by file, in the shape the whole review comes in.
        app.MapGet("/api/sessions/{id}/github/pulls/{number:int}/commits/{sha}",
            async (string id, int number, string sha, string? repo, SessionManager mgr, CancellationToken ct) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (number <= 0) return Results.BadRequest(new { error = "invalid pull request number" });
            return Results.Ok(await GitHubService.CommitDiffAsync(info.WorkingDirectory, sha, repo, ct));
        });

        // One pull request: its description and every changed file, each with its slice of the diff.
        app.MapGet("/api/sessions/{id}/github/pulls/{number:int}",
            async (string id, int number, string? repo, SessionManager mgr, PullViewStore viewed, CancellationToken ct) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (number <= 0) return Results.BadRequest(new { error = "invalid pull request number" });
            return Results.Ok(await GitHubService.PullAsync(info.WorkingDirectory, number, repo, viewed, ct));
        });

        // Mark one file of a review read, or unmark it. The sha is the file's, as the client was
        // just given it: a mark is pinned to the version it was made at, so a later push resets the
        // files it touched and leaves the rest alone.
        app.MapPost("/api/sessions/{id}/github/pulls/{number:int}/viewed",
            (string id, int number, ViewedRequest body, SessionManager mgr, PullViewStore viewed) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            if (number <= 0) return Results.BadRequest(new { error = "invalid pull request number" });
            if (string.IsNullOrWhiteSpace(body.Path)) return Results.BadRequest(new { error = "invalid path" });

            var repo = ReviewRepo(info, body.Repo);
            if (repo is null) return Results.BadRequest(new { error = "not a GitHub repository" });

            viewed.Set(repo, number, body.Path, body.Sha ?? "", body.Viewed);
            return Results.Ok();
        });

        // Everything in this review unread again — the way back from having marked it all.
        app.MapPost("/api/sessions/{id}/github/pulls/{number:int}/viewed/clear",
            (string id, int number, string? repo, SessionManager mgr, PullViewStore viewed) =>
        {
            var info = mgr.GetAny(id);
            if (info is null) return Results.NotFound();
            var named = ReviewRepo(info, repo);
            if (named is null) return Results.BadRequest(new { error = "not a GitHub repository" });
            viewed.Clear(named, number);
            return Results.Ok();
        });
    }

    /// <summary>
    /// The repo a review is in: the one named, or the session folder's own. Null when neither says.
    /// </summary>
    private static string? ReviewRepo(SessionInfo info, string? named)
    {
        // Naming a repo and naming nothing are different questions. Saying nothing means "the one my
        // folder is in", which is what a review tab saved before repos could be linked still means.
        // Saying something unusable is a mistake, and answering it with the folder's own repo would
        // file this review's read marks against a different repository.
        if (!string.IsNullOrWhiteSpace(named)) return SessionRepoStore.Clean(named);
        var own = GitHubService.Repo(info.WorkingDirectory);
        return own.IsGitHub ? own.NameWithOwner : null;
    }

    /// <summary>
    /// Every repo a session can review, and where each came from — its own folder, a link on the
    /// folder, or the project the folder belongs to. The folder's own comes first, being the one the
    /// work is in; the rest follow in the order they were linked. Duplicates are dropped, because a
    /// repo named in two places is still one repo.
    /// </summary>
    private static object SessionRepos(SessionInfo info, SessionRepoStore repos, ProjectStore projects)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var list = new List<object>();
        void Take(string? name, string source)
        {
            if (SessionRepoStore.Clean(name) is { } clean && seen.Add(clean))
                list.Add(new { nameWithOwner = clean, source });
        }

        var own = GitHubService.Repo(info.WorkingDirectory);
        if (own.IsGitHub) Take(own.NameWithOwner, "folder");
        foreach (var r in repos.Get(info.WorkingDirectory)) Take(r, "session");

        var project = ProjectMembership.ForDirectory(projects.List(), info.WorkingDirectory);
        if (project is not null) foreach (var r in project.Repos) Take(r, "project");

        return new { repos = list };
    }

    /// <summary>
    /// The folder a session may READ through its file API for a requested <paramref name="dir"/>: its own
    /// working directory (empty <paramref name="dir"/>), another worktree of the same repo, or a folder
    /// linked to it. Null when the request names anything else.
    /// </summary>
    /// <summary>
    /// The schedules as the client sees them: the stored record plus the next moment it will fire.
    /// That is computed here rather than in the browser because the cron parser lives on this side,
    /// and because "next" depends on when this schedule last actually ran — which only the daemon
    /// knows after a reboot.
    /// </summary>
    private static object WithNext(IReadOnlyList<SessionSchedule> schedules)
    {
        var now = DateTimeOffset.Now;
        return schedules
            .Select(s =>
            {
                var reason = BlockedReason(s);
                return new
                {
                    Schedule = s,
                    // From the last fire, so a slot already served isn't offered again as the next one.
                    NextFireAt = s.NextOccurrence(s.LastFiredAt is { } last && last <= now ? last : now),
                    Blocked = reason is not null,
                    // *Why* it will never fire, in words. The client cannot work this out: it would
                    // have to parse cron to tell a bad expression from a deleted template, and saying
                    // the wrong one ("its template is gone", about a template sitting right there) is
                    // worse than saying nothing.
                    BlockedReason = reason,
                    // The zone the server will ACTUALLY read the cron in. Not always the one stored:
                    // this app is built with InvariantGlobalization, so an IANA id from a browser
                    // ("Europe/Berlin") does not resolve on Windows and falls back to the machine's
                    // own zone. The editor shows this rather than the stored string, so it cannot
                    // promise an hour that isn't the one that will happen.
                    ResolvedTimeZoneId = SessionSchedule.ResolveZone(s.TimeZoneId).Id,
                };
            })
            .ToArray();
    }

    /// <summary>
    /// What is wrong with the values of a launch request that reach claude's command line, or null. The
    /// model and the conversation to resume are each held to their shape here, where the caller can be
    /// told; <c>ClaudeSession.BuildArgs</c> leaves off anything that slips past.
    /// </summary>
    private static string? LaunchRequestProblem(CreateSessionRequest req) =>
        !string.IsNullOrWhiteSpace(req.Model) && !ClaudeSession.IsValidModel(req.Model)
            ? $"Not a model name: {req.Model}"
        : !string.IsNullOrWhiteSpace(req.ResumeSessionId) && !ClaudeSession.IsValidResumeId(req.ResumeSessionId)
            ? $"Not a conversation id: {req.ResumeSessionId}"
        : null;

    /// <summary>Why a schedule can never fire as it stands, or null when nothing is stopping it.</summary>
    private static string? BlockedReason(SessionSchedule s) =>
        s.TemplateId is null ? "It has no template."
        : s.IntervalMinutes is null && SessionSchedule.ParseCron(s.Cron) is null
            ? (string.IsNullOrWhiteSpace(s.Cron) ? "It has no clock set." : $"Its schedule “{s.Cron}” is not a valid cron expression.")
        // An interval schedule with nothing to continue never fires and never records a reason for it,
        // which made it the one broken state with no symptom at all.
        : s.Mode == ScheduleMode.ReuseSession && s.TargetConversationId is null ? "It has no session to continue."
        : null;

    internal static string? BrowseRoot(SessionInfo info, string? dir, LinkedFolderStore links) =>
        GitService.ResolveWorktree(info.WorkingDirectory, dir) ?? links.Resolve(info.WorkingDirectory, dir);

    /// <summary>
    /// The folder a session may WRITE to for a requested <paramref name="dir"/>: its own working directory
    /// or a folder the user has deliberately linked to it. Other worktrees stay read-only, so a stray
    /// <c>dir</c> can never turn a browse into an edit of the repo's other checkouts.
    /// </summary>
    internal static string? WriteRoot(SessionInfo info, string? dir, LinkedFolderStore links) =>
        string.IsNullOrWhiteSpace(dir) ? info.WorkingDirectory : links.Resolve(info.WorkingDirectory, dir);

    /// <summary>
    /// The commit of a pull request a read may be pointed at: its head or its base, or — for a review
    /// narrowed to one commit — one of its commits or the parent that commit is diffed against; the head
    /// when nothing is named. The commit list is only asked for when the ref is not one of the first two,
    /// so a read of the whole review costs what it always did.
    /// </summary>
    internal static async Task<(string? Sha, string? Error)> PullRefAsync(
        string workingDir, int number, string? @ref, string? repo, CancellationToken ct)
    {
        var refs = await GitHubService.RefsAsync(workingDir, number, repo, ct);
        if (refs.Error is not null) return (null, refs.Error);
        if (@ref == refs.BaseRefOid) return (refs.BaseRefOid, null);
        if (@ref == refs.HeadRefOid || !GitHubService.IsCommitSha(@ref)) return (refs.HeadRefOid, null);

        // A commit that cannot be confirmed is an error, not the head. The reader asked for the file as
        // one commit left it, and the head's copy under that commit's name would be a different file
        // with the wrong label on it. It happens when the author has rewritten the branch since the
        // review was loaded, or when the list itself could not be read — and the two are told apart,
        // since one wants a reload and the other only a retry.
        var commits = await GitHubService.CommitsAsync(workingDir, number, repo, ct);
        if (commits.Error is not null) return (null, commits.Error);
        if (!commits.Commits.Any(c => c.Sha == @ref || c.Parent == @ref))
            return (null, "That commit is no longer part of this pull request — reload the review.");
        return (@ref, null);
    }

    // A git object name is hex (full or abbreviated SHA). Reject anything else before handing it to git.
    private static bool IsCommitHash(string? hash) =>
        !string.IsNullOrEmpty(hash) && hash.Length is >= 4 and <= 64 && hash.All(Uri.IsHexDigit);

    // Shared on-disk diagnostics location: %LocalAppData%\Hangar\logs (hangar.log + crash.log).
    private static string LogDirectory() =>
        AppDataFolder.PathFor("logs");

    /// <summary>
    /// Drop what this process inherited from a Claude Code session that started it. A deploy or an
    /// update run from inside a session starts the daemon there, and everything the daemon starts
    /// inherits its environment: every new session would then carry that session's ids, its messaging
    /// socket and hook token, and Claude Code's NO_COLOR for tool output (a session in black and white).
    /// Started at sign-in, by the tray or by a service manager, there is nothing to drop.
    /// </summary>
    private static void ScrubLaunchingSessionEnvironment()
    {
        // CLAUDECODE is what Claude Code sets in every process it runs. Without it this was started
        // the ordinary way, and its environment is the user's own.
        if (Environment.GetEnvironmentVariable("CLAUDECODE") is null) return;
        foreach (System.Collections.DictionaryEntry kv in Environment.GetEnvironmentVariables())
        {
            var name = (string)kv.Key;
            var sessionScoped =
                name is "CLAUDECODE" or "CLAUDE_PID" or "NO_COLOR"
                || name.StartsWith("CLAUDE_CODE_", StringComparison.OrdinalIgnoreCase)
                || name.StartsWith("HANGAR_", StringComparison.OrdinalIgnoreCase) && name != "HANGAR_TEST_ROOT";
            if (!sessionScoped) continue;
            // One the user set for good (CLAUDE_CODE_USE_BEDROCK, say) is configuration, not the session's.
            if (OperatingSystem.IsWindows()
                && (Environment.GetEnvironmentVariable(name, EnvironmentVariableTarget.User) is not null
                    || Environment.GetEnvironmentVariable(name, EnvironmentVariableTarget.Machine) is not null))
                continue;
            Environment.SetEnvironmentVariable(name, null);
        }
    }

    /// <summary>
    /// Get the app's data folder ready on Linux and macOS, before anything asks for it.
    /// <list type="bullet">
    /// <item>Create %LocalAppData%'s counterpart. There <c>GetFolderPath(LocalApplicationData)</c> answers
    /// with an empty string when the folder isn't there (~/.local/share on a fresh account, or one that
    /// only ever ran services) — and every store, log and pty state file built on it would then land
    /// relative to the working directory. Creating it once here lets every other call site, the pty
    /// host's included, keep the plain overload.</item>
    /// <item>Make <c>Hangar</c> in it this user's alone. It holds the password hash, the login tokens,
    /// the VAPID keys and every session's state; %LocalAppData% is private by default on Windows, but
    /// ~/.local/share under the usual umask of 022 is readable by every account on the box.</item>
    /// </list>
    /// </summary>
    private static void PrepareDataFolder()
    {
        if (OperatingSystem.IsWindows()) return;
        try
        {
            _ = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.Create);
            var dir = AppDataFolder.Root;
            const UnixFileMode ownerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
            Directory.CreateDirectory(dir, ownerOnly);
            File.SetUnixFileMode(dir, ownerOnly); // a folder made before this existed keeps its old mode otherwise
        }
        catch { /* best effort: the stores fail with their own errors, and nothing better can be done here */ }
    }

    // Published: exe + wwwroot together → base dir. `dotnet run`: bin has no wwwroot → project dir.
    private static string ResolveContentRoot()
    {
        var baseDir = AppContext.BaseDirectory;
        return Directory.Exists(Path.Combine(baseDir, "wwwroot"))
            ? baseDir
            : Directory.GetCurrentDirectory();
    }

    // The URL a person is sent to — by the tray (through the instance file) and by a second launch.
    // Server:PublicUrl (e.g. a reverse-proxied public hostname) wins when set; otherwise fall back to the
    // local loopback on the bound port. The web host itself still binds to Server:Urls — this only
    // changes where people are sent.
    private static string ResolveOpenUrl(string contentRoot, string[] args, int port)
    {
        try
        {
            var publicUrl = StartupConfig(contentRoot, args)["Server:PublicUrl"];
            if (!string.IsNullOrWhiteSpace(publicUrl)) return publicUrl.Trim();
        }
        catch { /* fall back to loopback below */ }
        return $"http://localhost:{port}";
    }

    private static int GetPort(string contentRoot, string[] args)
    {
        try { return PortFromUrls(StartupConfig(contentRoot, args)["Server:Urls"]); }
        catch { return 5099; }
    }

    /// <summary>
    /// Where the host listens when <c>Server:Urls</c> isn't set: this machine only. Reaching it from
    /// anywhere else is a deliberate step — a bind address in Server:Urls, or a reverse proxy — and the
    /// password it needs (TokenAuthMiddleware turns remote requests away while there is none).
    /// </summary>
    private const string DefaultUrls = "http://127.0.0.1:5099";

    /// <summary>
    /// The settings read before the host is built — the port (for the single-instance lock) and where a
    /// person is sent — layered the same way the host's own configuration is: appsettings.json, then
    /// appsettings.Local.json, then the environment, then the command line. The last matters: a dev
    /// instance started with <c>--Server:Urls=…:5199</c> that read its port without it would take the
    /// live app's port for its single-instance lock, find it held, and quietly exit.
    /// </summary>
    private static IConfiguration StartupConfig(string contentRoot, string[] args) =>
        new ConfigurationBuilder()
            .SetBasePath(contentRoot)
            .AddJsonFile("appsettings.json", optional: true)
            .AddLocalSettings(contentRoot)
            .AddEnvironmentVariables()
            .AddCommandLine(args)
            .Build();

    /// <summary>
    /// <c>appsettings.Local.json</c> beside appsettings.json, when there is one: this machine's own
    /// settings (bind address, public URL, password bootstrap, default folder, …) over the template the
    /// source ships. It is kept out of git, so a checkout never carries one machine's settings to
    /// another, and an update leaves it in place like every appsettings*.json in the install.
    /// </summary>
    private static IConfigurationBuilder AddLocalSettings(this IConfigurationBuilder config, string contentRoot) =>
        config.AddJsonFile(Path.Combine(contentRoot, "appsettings.Local.json"), optional: true, reloadOnChange: false);

    /// <summary>The port from the first entry of a Kestrel bind list ("http://127.0.0.1:5099;...").</summary>
    private static int PortFromUrls(string? urls)
    {
        try
        {
            var first = (urls ?? DefaultUrls).Split(';', StringSplitOptions.RemoveEmptyEntries)[0].Trim();
            return new Uri(first.Replace("0.0.0.0", "localhost").Replace("+", "localhost").Replace("*", "localhost")).Port;
        }
        catch { return 5099; }
    }

    private static void OpenBrowser(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }
}

internal record LoginRequest(string? Password);
internal record ChangePasswordRequest(string? Current, string? Password);

/// <summary>Body for <c>POST /api/pty/orphans/stop</c>; a null id means "all of them".</summary>
internal record StopOrphansRequest(string? SessionId);
internal record PinRequest(bool Pinned);
internal record ActivityPausedRequest(bool Paused);
internal record PostponedAutoRequest(bool Enabled);
/// <summary>Body for <c>POST /api/sessions/{id}/btw</c>: a side question, Claude's answer, and the chat
/// item it was asked after.</summary>
internal record SideQuestionRequest(string? Question, string? Answer, string? After);
internal record SideQuestionState(bool Collapsed);
/// <summary>Body for <c>POST /api/sessions/{id}/ui</c>: the UI-state fields to merge (a null value
/// removes that field). The shape of the bag belongs to the client; the server only merges it.
/// <c>Quiet</c> saves without advancing the revision, for a field the other browsers need not be
/// told about while it changes.</summary>
internal record SessionUiRequest(Dictionary<string, System.Text.Json.JsonElement>? State, bool Quiet = false);
internal record RenameRequest(string Name);
internal record DefaultFolderUpdate(string? Folder, bool? Subfolders);
internal record DefaultFolderPrepare(string? Prompt);
/// <summary>Body for <c>POST /api/sessions/{id}/message</c>: the text, and any images to paste after
/// it — each a path upload-image answered with, inside the session's <c>.hangar/uploads/</c>.</summary>
internal record MessageRequest(string? Text, string[]? Images = null);
/// <summary>Body for <c>POST /api/self/open</c>: the file(s) to open as tabs in the calling session's
/// Files panel, named relative to its working directory (or absolutely, inside it). <c>Path</c> and
/// <c>Paths</c> are both accepted and add up; the last one opened becomes the active tab.
/// <c>Pin</c> (the default) gives each file a tab of its own — false puts it in the single transient
/// "preview" slot that a click in the tree reuses.</summary>
internal record SelfOpenRequest(string? Path, string[]? Paths = null, bool Pin = true);
internal record SelfNotifyRequest(string? Message, string? Title = null);
/// <summary>Body for <c>PUT /api/sessions/{id}/notes</c>: the whole text (blank forgets the notes) and
/// the revision it was written against — absent to write regardless of what is there.</summary>
internal record NotesWriteRequest(string? Text, long? BaseRev = null);
/// <summary>Body for <c>POST /api/self/notes</c>: the text, and whether it goes after the notes
/// (<c>append</c>, the default) or replaces them (<c>replace</c>).</summary>
internal record SelfNotesRequest(string? Text, string? Mode = null);
/// <summary>Body for <c>POST /api/self/open-pr</c>: the pull request to open as a tab in the calling
/// session's tab bar — <c>Repo</c> ("owner/name"; absent for the session folder's own) and
/// <c>Number</c>, or the PR's web address as <c>Url</c>, which names both.</summary>
internal record SelfOpenPullRequest(string? Repo = null, int? Number = null, string? Url = null);

/// <summary>Body for <c>POST /api/self/close</c>: the sessions to close — the caller's own id (or
/// <c>"self"</c>) and ids from <c>GET /api/self/children</c> — whether to take their rows out of the
/// list too, and whether to close one that is mid-turn.</summary>
internal record SelfCloseRequest(string? Id = null, string[]? Ids = null, bool Remove = false, bool Force = false);
/// <summary>Body for <c>POST /api/sessions/{id}/git/worktree</c> and <c>POST /api/self/worktree</c>:
/// the worktree whose branch the session's header shows, named by its folder (<c>Path</c>, absolute
/// or relative to the working directory) or by the branch checked out in it (<c>Branch</c>). Neither
/// goes back to the session's own folder.</summary>
internal record SelectWorktreeRequest(string? Path = null, string? Branch = null);
// Name for a forked session; blank/absent falls back to a "<parent> (fork)" default server-side.
internal record ForkRequest(string? Name);
// `Dir` on the session file-mutation payloads names the write root: empty (the default) is the
// session's own working directory, otherwise one of its linked folders.
internal record FileWriteRequest(string Path, string? Content, string? Dir = null);
internal record FileRenameRequest(string Path, string NewName, string? Dir = null);
internal record FolderRequest(string? Path, string? Dir = null);
// Create/update a project. On update a null field means "leave it alone"; an empty colour clears it.
internal record ProjectRequest(string? Name, string? Color = null, List<string>? Folders = null, string? Icon = null);
// Create/update a virtual folder. On update a null field means "leave it alone"; an empty colour or
// icon clears it.
internal record GroupRequest(string? Name, string? Color = null, string? Icon = null);
// A project's virtual folders in the order they should be drawn — see ProjectStore.ReorderGroups.
internal record GroupOrderRequest(string[]? Ids);
// The sessions to file into a virtual folder, and which one; a blank/absent group id takes them out
// of the one they are in. Ids is a branch — a session and the forks drawn under it — which is why it
// is a list; filing one session is a list of one.
internal record SessionGroupRequest(string[]? Ids, string? GroupId);
// The session to put this one under; blank/absent takes it out to the top level.
internal record SessionParentRequest(string? ParentId);
internal record FolderCreateRequest(string? Path, string? Dir = null);
internal record FsWriteRequest(string Path, string? Content);
internal record ViewedRequest(string? Path, string? Sha, bool Viewed, string? Repo = null);
internal record RepoRequest(string? Repo);
internal record FsPathRequest(string Path);
internal record FsRenameRequest(string Path, string NewName);
internal record FsMoveRequest(List<string>? Paths, string? Folder);
internal record ImageUploadRequest(string? DataBase64, string? Ext);
internal record PushSubscribeRequest(string? Endpoint, PushKeys? Keys);
internal record PushKeys(string? P256dh, string? Auth);
internal record PushUnsubscribeRequest(string? Endpoint);
