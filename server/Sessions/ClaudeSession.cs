using System.Diagnostics;
using Hangar.Pty;
using Hangar.Server.Sessions.Pty;

namespace Hangar.Server.Sessions;

/// <summary>
/// A launched interactive <c>claude</c> session. The process runs attached to a pseudoconsole
/// (ConPTY) — but the pseudoconsole is owned by a per-session <c>Hangar.PtyHost.exe</c>, not by
/// this app, and we reach it over a named pipe (see <see cref="Terminal"/>). That indirection is the
/// whole point: <b>a session outlives this app</b>. An in-app update, a redeploy, a stop of the daemon or a
/// crash leaves the host and its <c>claude</c> running, and the next start re-attaches to the live
/// session with its scrollback and its conversation intact, rather than relaunching it with
/// <c>--resume</c>. <c>--remote-control</c> still works as an optional secondary control channel.
/// </summary>
/// <remarks>
/// What does <em>not</em> survive is a machine reboot — a ConPTY child cannot — and for that case
/// the persisted <see cref="SessionState.Restorable"/> entry and <c>Sessions:ResumeOnStart</c> work
/// exactly as they always did.
/// </remarks>
public sealed class ClaudeSession : IDisposable
{
    private readonly ExecutableSpec _exe;
    private readonly ILogger _log;
    private readonly string? _hookToken; // injected into the child's env so its hooks can authenticate back
    private readonly string? _selfUrl;   // ditto: the base URL the child calls back on (/api/self/*)
    private readonly PtyHostLauncher _hosts;
    private PtyHostClient? _terminal;
    private FileSystemWatcher? _watcher;
    private long _fsVersion;
    private long _processStartTicks; // identifies the exact process, guarding against PID reuse on re-attach

    /// <summary>The live terminal stream (ring buffer + fan-out), or null once the process is gone.</summary>
    public ITerminal? Terminal => _terminal;

    /// <summary>Whether we are attached to a running pty host for this session.</summary>
    public bool IsAttached => _terminal is not null;

    public string Id { get; }
    public string Name { get; private set; }
    /// <summary>Session color (a color name set via <c>/color</c> in the terminal), or null.</summary>
    public string? Color { get; private set; }
    public string WorkingDirectory { get; }
    public bool RemoteControl { get; }
    public string? Model { get; }
    public string? InitialPrompt { get; }
    /// <summary>Normalized permission mode: default | auto | acceptEdits | bypassPermissions.</summary>
    public string PermissionMode { get; }
    public bool Continue { get; }
    /// <summary>When set, reopen resumes this exact Claude conversation (<c>--resume &lt;id&gt;</c>) instead of <c>--continue</c>.</summary>
    public string? ResumeSessionId { get; }
    /// <summary>
    /// Branch the resumed conversation rather than continuing it (<c>--fork-session</c>), so the
    /// original keeps running untouched and this one diverges from its history.
    /// </summary>
    public bool ForkSession { get; }
    /// <summary>Our id of the session this one was forked from; null when it isn't a fork.</summary>
    public string? ParentSessionId { get; internal set; }
    /// <summary>The parent's display name at fork time (kept so a fork can name a parent that's gone).</summary>
    public string? ParentName { get; internal set; }
    /// <summary>The session this one was put under by hand; null leaves it under the fork link above.</summary>
    public string? NestedUnderId { get; internal set; }

    /// <summary>
    /// The conversation id this launch gave claude (<c>--session-id</c>) for a conversation that starts
    /// here: a fresh session or a fork. Null for a session that resumes one (its id is
    /// <see cref="ResumeSessionId"/>), for an adopted one (never launched by this object), and for a
    /// bare <c>--continue</c>, which claude won't take a session id with.
    /// </summary>
    public string? AssignedConversationId { get; private set; }

    /// <summary>
    /// This session's own conversation id as best we know it before any hook has reported one — used as
    /// the fallback for a later reopen/fork, and what the chat reads when hooks can't tell it (they are
    /// switched off, or another Hangar owns them). A conversation started here has the id this launch
    /// chose; an ordinary resumed session kept the id it resumed; a <em>fork</em> with no assigned id has
    /// none, since its <see cref="ResumeSessionId"/> names the PARENT's conversation and must never stand
    /// in for its own (resuming it would rejoin the parent).
    /// </summary>
    public string? OwnConversationId => AssignedConversationId ?? (ForkSession ? null : ResumeSessionId);
    public SessionState State { get; private set; } = SessionState.Running;

    /// <summary>
    /// True when this app <em>re-attached</em> to an already-running session at startup rather than
    /// launching it. Surfaced in the sidebar so it's visible that the process — and the conversation
    /// in it — is the original one, carried across the restart rather than resumed into a new one.
    /// </summary>
    public bool Adopted { get; private set; }

    public int ProcessId { get; private set; }
    public DateTimeOffset CreatedAt { get; } = DateTimeOffset.Now;

    // Stamped when we launch the child; left at zero for a session we adopted, which was already up
    // long before we got to it. Monotonic rather than wall-clock, since it is read against a grace
    // period and a clock that steps would otherwise decide a session that just started began an hour
    // ago — and Stopwatch's clock rather than Environment.TickCount64, which keeps counting while the
    // machine is asleep: a laptop that slept through a resume would wake up past the grace with the
    // session still painting, which is the one case the grace exists to cover.
    private long _launchTick;

    /// <summary>
    /// How long ago we launched this session's claude, or null when we didn't launch it (an adopted
    /// session has no startup of ours to discount). See <c>SessionManager.StillStartingUp</c>, which
    /// is the whole reason this is recorded.
    /// </summary>
    public TimeSpan? SinceLaunch
    {
        get
        {
            var launched = Volatile.Read(ref _launchTick);
            return launched == 0 ? null : Stopwatch.GetElapsedTime(launched);
        }
    }

    /// <summary>
    /// When we first observed the process to be gone (UTC), or null while it's alive. Read by
    /// <see cref="SessionManager"/>'s auto-resume bookkeeping, which can't take a fresh exit at face
    /// value: a Windows shutdown kills these children before the app learns it's going down, and those
    /// deaths must not be mistaken for the session ending on its own.
    /// </summary>
    public DateTime? ExitedAt { get; private set; }

    /// <summary>Bumped whenever the working directory changes; the UI polls it to auto-refresh.</summary>
    public long FsVersion => Interlocked.Read(ref _fsVersion);

    /// <summary>Raised when a persisted field (name or color) changes, so the manager can re-persist.</summary>
    public event Action<ClaudeSession>? MetadataChanged;

    /// <summary>
    /// Raised when the host pushes new busy / waiting / compacting state. Nothing persisted changes, so
    /// this only asks the session hub to re-broadcast.
    /// </summary>
    public event Action<ClaudeSession>? StateChanged;

    /// <summary>
    /// Raised when the claude process ends on its own. The manager re-persists so the session is no
    /// longer marked as running — otherwise auto-resume would relaunch it on the next app start.
    /// </summary>
    public event Action<ClaudeSession>? ProcessExited;

    /// <summary>
    /// Change the session's display name (from a UI rename or a <c>/rename</c> typed in the terminal).
    /// Strips control characters and caps length. Returns false when the name is empty or unchanged.
    /// </summary>
    public bool Rename(string? newName)
    {
        var clean = SanitizeName(newName);
        if (clean.Length == 0 || clean == Name) return false;
        Name = clean;
        MetadataChanged?.Invoke(this);
        return true;
    }

    /// <summary>
    /// Set the session's color (from a <c>/color</c> typed in the terminal). Sanitizes to a short
    /// color name; "default" (what a <c>/color default</c> reports) clears it. Returns false when the
    /// color is empty or unchanged.
    /// </summary>
    public bool SetColor(string? newColor)
    {
        var clean = SanitizeColor(newColor);
        if (clean is null) return false;
        if (clean == "default") clean = null;
        if (clean == Color) return false;
        Color = clean;
        MetadataChanged?.Invoke(this);
        return true;
    }

    /// <summary>Normalize a color token to lowercase letters, capped; null when there's nothing usable.</summary>
    public static string? SanitizeColor(string? color)
    {
        if (string.IsNullOrWhiteSpace(color)) return null;
        var clean = new string(color.Where(char.IsLetter).ToArray()).ToLowerInvariant();
        if (clean.Length == 0) return null;
        return clean.Length > 20 ? clean[..20] : clean;
    }

    /// <summary>Trim, drop control chars (so it's safe to echo/inject as a terminal command), cap length.</summary>
    public static string SanitizeName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name)) return "";
        var clean = new string(name.Where(c => !char.IsControl(c)).ToArray()).Trim();
        return clean.Length > 100 ? clean[..100] : clean;
    }

    /// <param name="id">
    /// The session's id. Null mints a fresh one; a value is passed only when <b>adopting</b> a session
    /// from a previous run, which must keep its id or every fork link, hook correlation and postponed
    /// message pointing at it would break.
    /// </param>
    public ClaudeSession(CreateSessionRequest req, ExecutableSpec exe, PtyHostLauncher hosts, ILogger log,
        string? hookToken = null, string? selfUrl = null, string? id = null)
    {
        _hookToken = hookToken;
        _selfUrl = selfUrl;
        _hosts = hosts;
        Id = id ?? Guid.NewGuid().ToString("n");
        WorkingDirectory = req.WorkingDirectory;
        RemoteControl = req.RemoteControl;
        Model = string.IsNullOrWhiteSpace(req.Model) ? null : req.Model;
        InitialPrompt = string.IsNullOrWhiteSpace(req.InitialPrompt) ? null : req.InitialPrompt!.Trim();
        PermissionMode = NormalizeMode(req.PermissionMode);
        Continue = req.Continue;
        ResumeSessionId = string.IsNullOrWhiteSpace(req.ResumeSessionId) ? null : req.ResumeSessionId;
        // Forking only means anything with a conversation to branch from; without one it would silently
        // become an ordinary fresh session, so drop the flag rather than pass a no-op to the CLI.
        ForkSession = req.ForkSession && (ResumeSessionId is not null || req.Continue);
        ParentSessionId = string.IsNullOrWhiteSpace(req.ParentSessionId) ? null : req.ParentSessionId;
        ParentName = string.IsNullOrWhiteSpace(req.ParentName) ? null : SanitizeName(req.ParentName);
        NestedUnderId = string.IsNullOrWhiteSpace(req.NestedUnderId) ? null : req.NestedUnderId;
        Name = string.IsNullOrWhiteSpace(req.Name)
            ? new DirectoryInfo(req.WorkingDirectory).Name
            : req.Name!.Trim();
        Color = SanitizeColor(req.Color); // carried across a restore; otherwise set later via /color
        _exe = exe;
        _log = log;
    }

    /// <summary>Render a persisted entry as a <see cref="SessionState.Restorable"/> snapshot for the UI.</summary>
    public static SessionInfo RestorableInfo(PersistedSession p)
    {
        var (notesRev, notesPreview) = SessionNoteStore.Summary(p.WorkingDirectory, SessionNoteStore.KeyFor(p.Id, p.ClaudeSessionId));
        return new(
            p.Id, p.Name, p.WorkingDirectory, p.RemoteControl, p.Model, p.PermissionMode,
            SessionState.Restorable, ProcessId: 0, p.CreatedAt, Color: p.Color,
            ResumeExact: p.ClaudeSessionId is not null,
            PostponedCount: PostponedStore.Count(p.WorkingDirectory, p.Id),
            OpenTodoCount: ChatMarkStore.OpenTodos(p.WorkingDirectory, p.ClaudeSessionId),
            ComposeDraftRev: ComposeDraftStore.Revision(p.WorkingDirectory, p.Id),
            NotesRev: notesRev,
            NotesPreview: notesPreview,
            ClaudeSessionId: p.ClaudeSessionId,
            CanFork: p.ClaudeSessionId is not null,
            ParentSessionId: p.ParentSessionId,
            ParentName: p.ParentName,
            NestedUnderId: p.NestedUnderId);
    }

    /// <summary>
    /// Snapshot for the UI. <paramref name="claudeSessionId"/> is the conversation id the manager holds
    /// for this session (from hooks, or the id it resumed with) — passed in because only the manager
    /// sees the hook store, and it's what decides whether the session can be forked.
    /// </summary>
    public SessionInfo ToInfo(string? claudeSessionId = null)
    {
        var (notesRev, notesPreview) = SessionNoteStore.Summary(WorkingDirectory, SessionNoteStore.KeyFor(Id, claudeSessionId ?? OwnConversationId));
        return new(
            Id, Name, WorkingDirectory, RemoteControl, Model, PermissionMode, State, ProcessId, CreatedAt,
            RemoteUrl: _terminal?.RemoteUrl,
            Color: Color,
            PostponedCount: PostponedStore.Count(WorkingDirectory, Id),
            // Only while it runs: a session that exited by itself has nothing left to send into, and the
            // marker it leaves behind must not paint a queue as running.
            PostponedAutoSend: State == SessionState.Running && PostponedStore.IsAutoSend(WorkingDirectory, Id),
            OpenTodoCount: ChatMarkStore.OpenTodos(WorkingDirectory, claudeSessionId ?? OwnConversationId),
            ComposeDraftRev: ComposeDraftStore.Revision(WorkingDirectory, Id),
            NotesRev: notesRev,
            NotesPreview: notesPreview,
            ClaudeSessionId: claudeSessionId ?? OwnConversationId,
            CanFork: (claudeSessionId ?? OwnConversationId) is not null,
            ParentSessionId: ParentSessionId,
            ParentName: ParentName,
            Adopted: Adopted,
            NestedUnderId: NestedUnderId);
    }

    public PersistedSession ToPersisted() => new(
        Id, Name, WorkingDirectory, RemoteControl, Model, InitialPrompt, PermissionMode, ProcessId, _processStartTicks, CreatedAt, Color,
        // Base value only: the manager overwrites this when it saves, because a process that died
        // seconds ago may well have been killed by a machine shutdown rather than have ended on its
        // own. See SessionManager.ShouldResume.
        WasRunning: State == SessionState.Running,
        ParentSessionId: ParentSessionId,
        ParentName: ParentName,
        NestedUnderId: NestedUnderId);

    /// <summary>Coerce an incoming/persisted mode string to a known value; anything unknown → "default".</summary>
    public static string NormalizeMode(string? mode) => mode switch
    {
        "auto" => "auto",
        "acceptEdits" => "acceptEdits",
        "bypassPermissions" => "bypassPermissions",
        _ => "default",
    };

    /// <summary>
    /// Launch the session: start a pty host for it, then attach to that host over its pipe. The
    /// process tree that results is <c>Hangar.PtyHost.exe -&gt; claude.exe</c> (with a cmd.exe in
    /// between only when an npm shim could not be resolved), and the first of those is ours to end.
    /// </summary>
    public async Task StartAsync(CancellationToken ct = default)
    {
        // The child runs attached to a pseudoconsole (ConPTY): it still sees an interactive terminal
        // (so the TUI renders and --remote-control registers), but its VT stream is piped to the host,
        // and from there to us and on to the in-app xterm.js terminal.
        var args = BuildArgs();
        // The resolver may front the executable with a prefix (node + cli.js for a classic npm shim,
        // or cmd.exe /c as a last resort); it goes ahead of our own arguments. On Windows the whole
        // line is quoted here and handed to the host verbatim — the pty library's own quoting lets a
        // name split into arguments of its own (see WindowsCommandLine). Elsewhere each argument
        // reaches execvp as one argv entry, and there is nothing to quote.
        var verbatim = OperatingSystem.IsWindows();
        var launchArgs = verbatim
            ? ClaudeExecutableResolver.WindowsCommandLine(_exe, args)
            : [.. _exe.Prefix, .. args];

        _log.LogInformation("Launching claude session {Id} in {Cwd}: {Exe} {Args}",
            Id, WorkingDirectory, _exe.FileName, string.Join(' ', launchArgs));

        // Before the launch, not after: from here until claude's first hook, whatever its terminal
        // does is the TUI drawing itself, not a turn.
        Volatile.Write(ref _launchTick, Stopwatch.GetTimestamp());

        try
        {
            var client = await _hosts.StartAsync(
                Id, _exe.FileName, launchArgs, WorkingDirectory, BuildEnvironment(), 120, 30,
                verbatimArguments: verbatim, ct: ct);
            Bind(client);
            State = SessionState.Running;
            PromptToType = FiresInitialPrompt && !PromptOnCommandLine ? InitialPrompt : null;
            StartWatcher();
        }
        catch (Exception ex)
        {
            State = SessionState.Failed;
            _log.LogError(ex, "Failed to launch claude session {Id}", Id);
            throw;
        }
    }

    /// <summary>
    /// Re-attach to a session whose pty host is still running — the case this whole design exists for.
    /// Called at startup for each live host found in the pty state directory. Returns false when
    /// nothing answers the pipe, which means the state file is stale and the session falls back to
    /// today's Restorable / auto-resume path.
    /// </summary>
    public async Task<bool> AttachAsync(PtyState state, CancellationToken ct = default)
    {
        var client = await _hosts.AttachAsync(Id, state.PipeName, ct);
        if (client is null) return false;

        Bind(client);
        Adopted = true;
        State = client.AlreadyExited ? SessionState.Exited : SessionState.Running;
        if (client.AlreadyExited) ExitedAt ??= DateTime.UtcNow;
        else StartWatcher();
        _log.LogInformation("Re-attached to session {Id} ('{Name}'): host pid {HostPid}, claude pid {Pid} — no relaunch, no --resume.",
            Id, Name, state.HostPid, client.ProcessId);
        return true;
    }

    /// <summary>Wire a freshly connected client into this session's identity and events.</summary>
    private void Bind(PtyHostClient client)
    {
        _terminal = client;
        // Mirror a `/rename <name>` typed at the Claude prompt into our own name. Claude handles the
        // command natively; the host watches its output for the confirmation and pushes it to us.
        client.RenameCommandDetected += name =>
        {
            if (Rename(name))
                _log.LogInformation("Session {Id} renamed to '{Name}' via terminal /rename", Id, Name);
        };
        // Likewise mirror a `/color <name>` typed at the prompt into the session's color.
        client.ColorCommandDetected += color =>
        {
            if (SetColor(color))
                _log.LogInformation("Session {Id} color set to '{Color}' via terminal /color", Id, Color ?? "default");
        };
        client.Exited += OnChildExited;
        // A pushed busy/waiting change should reach the browser at once rather than waiting
        // for the hub's next tick.
        client.StateChanged += () => StateChanged?.Invoke(this);
        ProcessId = client.ProcessId;
        _processStartTicks = client.ProcessStartTicks;
    }

    /// <summary>
    /// The environment the child is launched with. Correlation for Claude's http hooks: the (global)
    /// hook config reads these into the X-Session-Id / X-Hook-Token headers it posts back to
    /// /api/hooks. Built here rather than in the host, which has no idea about any of it.
    /// </summary>
    private Dictionary<string, string> BuildEnvironment()
    {
        var env = new Dictionary<string, string>();
        // The host is launched detached and doesn't pass its own environment on, so the child's block
        // starts from ours — which is what it inherited implicitly when we spawned it in-process.
        foreach (System.Collections.DictionaryEntry kv in Environment.GetEnvironmentVariables())
            env[(string)kv.Key] = kv.Value?.ToString() ?? "";
        env["HANGAR_SESSION_ID"] = Id;
        if (!string.IsNullOrEmpty(_hookToken))
            env["HANGAR_HOOK_TOKEN"] = _hookToken;
        // Where the session can reach us: the same pair of correlation headers also authorizes the
        // self-service endpoints (POST /api/self/name), so a command run *inside* the session can
        // rename it with a one-line curl. Loopback — a session always runs on this machine.
        if (!string.IsNullOrEmpty(_selfUrl))
            env["HANGAR_URL"] = _selfUrl;
        return env;
    }

    /// <summary>
    /// Appended to every session's system prompt: the web UI's message boxes suggest the other running
    /// sessions after a <c>#</c> (web/src/lib/sessionMention.ts) and put in the name, which is the one
    /// Claude knows each by (<c>--name</c>, and <c>/rename</c> on a rename) and so the one its SendMessage
    /// tool takes. The message is left as typed; this is how Claude knows what the <c>#</c> means.
    /// <para>No double quote, ampersand, caret, percent or angle bracket in it: a launch through
    /// <c>cmd.exe /c</c> reads the command line by rules of its own, and those are its special
    /// characters.</para>
    /// </summary>
    internal const string SessionMentionPrompt =
        "Hangar: in the user's messages, a # followed directly by a name (#auth-refactor, or a name with " +
        "spaces in it written in double quotes right after the #) mentions another Claude Code session " +
        "running in Hangar on this machine, by its session name. To talk to that session, use your " +
        "SendMessage tool with that name as the recipient; ListAgents lists the live sessions. Both may be " +
        "deferred tools that need loading first. A # followed by a number is usually an issue or pull " +
        "request, not a session.";

    /// <remarks>
    /// Every value that can come from a caller — a name, a model, a session id to resume, the prompt — is
    /// kept from being read as a flag of its own. claude parses its command line with commander, which
    /// takes a value that starts with a dash as the next option, not as the value: a session named
    /// <c>--mcp-config=evil.json</c>, or a prompt that begins that way, would load an MCP server of the
    /// caller's choosing, which is running a program of their choosing. So each value rides in its
    /// option's own argument (<c>--name=…</c>, which commander never splits off), and the prompt comes
    /// after <c>--</c>, past which nothing is an option.
    /// </remarks>
    private List<string> BuildArgs()
    {
        var args = new List<string>();
        // Reopened session: relaunch resuming its conversation instead of starting fresh. This is now
        // only for a session that genuinely ended — one whose host is still alive is re-attached
        // instead, with no relaunch and no --resume. Prefer --resume <id> to reopen the EXACT
        // conversation — a folder can hold several, and --continue would grab whichever was most
        // recent. Fall back to --continue when we never captured the session id (e.g. a pre-hooks one).
        // Both already held to their shapes where a request comes in (SessionManager.CreateAsync); a
        // value that still isn't — from an older sessions.json, say — is left off rather than passed on.
        if (ResumeSessionId is not null && IsValidResumeId(ResumeSessionId))
            args.Add("--resume=" + ResumeSessionId);
        else if (Continue)
            args.Add("--continue");
        // A fork replays the resumed conversation into a NEW Claude session id, so the session we
        // branched from keeps its own history and the two diverge from here. Only valid alongside a
        // resume, which the constructor already guarantees.
        if (ForkSession)
            args.Add("--fork-session");
        // A conversation that starts here gets its id from us rather than from claude, so the transcript
        // it writes (~/.claude/projects/<folder>/<id>.jsonl) is known from the first moment, hooks or
        // no hooks. Not with a bare --continue (claude refuses a session id there unless forking), and
        // not with --resume, whose id is already known.
        bool newConversation = ForkSession || (ResumeSessionId is null && !Continue);
        if (newConversation)
        {
            AssignedConversationId ??= Guid.NewGuid().ToString();
            args.Add("--session-id=" + AssignedConversationId);
        }
        // Permission mode controls how much the session runs unattended (there's no human at the
        // pseudo-terminal to answer prompts). "default" leaves decisions to the interactive Claude
        // Code app. "bypassPermissions" skips ALL checks via --dangerously-skip-permissions; its
        // one-time acceptance screen would block startup, so SessionManager pre-writes
        // skipDangerousModePermissionPrompt=true to ~/.claude/settings.json first (see ClaudeBypassStore).
        switch (PermissionMode)
        {
            case "auto":
            case "acceptEdits":
                args.Add("--permission-mode");
                args.Add(PermissionMode);
                break;
            case "bypassPermissions":
                args.Add("--dangerously-skip-permissions");
                break;
        }
        if (RemoteControl)
            args.Add("--remote-control=" + Name); // names the Remote Control session shown in the app
        // Also set the display name shown in the session picker / terminal title.
        args.Add("--name=" + Name);
        // What a "#name" typed in the web UI's message boxes means (see SessionMentionPrompt).
        args.Add("--append-system-prompt=" + SessionMentionPrompt);
        if (Model is not null && IsValidModel(Model))
            args.Add("--model=" + Model);
        // A status line that reports the model and context use back to us, for the chat view.
        if (StatusLineStore.SettingsFile(WorkingDirectory, _log) is { } settings)
            args.Add("--settings=" + settings);
        // The initial prompt is a positional argument and MUST come last, after all flags — and after
        // "--", so that one starting with a dash is still a prompt (see the remarks).
        // Claude submits it on startup and stays interactive (works alongside --remote-control).
        // Only where it may ride the command line: see PromptOnCommandLine.
        if (FiresInitialPrompt && PromptOnCommandLine)
        {
            args.Add("--");
            args.Add(InitialPrompt!);
        }
        return args;
    }

    /// <summary>
    /// Whether this launch sends <see cref="InitialPrompt"/> at all. Not when resuming
    /// (--continue/--resume), so we don't re-fire the original launch prompt.
    /// </summary>
    private bool FiresInitialPrompt => InitialPrompt is not null && !Continue && ResumeSessionId is null;

    /// <summary>
    /// Whether the prompt can ride claude's command line. On Windows it can: another user can't read
    /// a process's command line there. On Linux and macOS anyone on the machine can, with <c>ps</c> or
    /// <c>/proc/&lt;pid&gt;/cmdline</c> — and a prompt is where people paste the error log, the
    /// customer's ticket, the key that wasn't meant to be in it.
    /// <para>Nor on Windows when claude is started through <c>cmd.exe /c</c> (an npm shim the resolver
    /// couldn't read): cmd parses that line itself, by rules of its own, and a quote in the prompt ends
    /// the quoting the line was built with — after which <c>&amp;</c> starts a command of the prompt's
    /// choosing. Typed into the input box, it is only text.</para>
    /// <para>Nor a prompt that is a single word. claude still dispatches its first operand as a
    /// subcommand when it names one — even after <c>--</c> — so a prompt of just <c>update</c> or
    /// <c>doctor</c> would run that instead of being asked. A prompt with a space in it can never be a
    /// subcommand's name. (Typing every prompt in would close this too, but on Windows that trades an
    /// instant, certain start for one that waits on reading claude's screen; it is kept for the few
    /// prompts that need it.)</para>
    /// </summary>
    private bool PromptOnCommandLine =>
        OperatingSystem.IsWindows() && !_exe.ThroughCmd && InitialPrompt?.Any(char.IsWhiteSpace) == true;

    /// <summary>
    /// A model name as claude takes one — an alias (<c>opus</c>), a full id (<c>claude-opus-4-1-20250805</c>),
    /// a provider's (<c>us.anthropic.…:0</c>), or with a suffix such as <c>[1m]</c>. Nothing that could be
    /// read as an option or split a command line.
    /// </summary>
    public static bool IsValidModel(string? model) =>
        !string.IsNullOrEmpty(model) && model.Length <= 200 && !model.StartsWith('-')
        && model.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or ':' or '[' or ']' or '-');

    /// <summary>A Claude conversation id to resume: always a UUID.</summary>
    public static bool IsValidResumeId(string? id) => Guid.TryParse(id, out _);

    /// <summary>
    /// The prompt this launch left off the command line, to be typed in once claude's input is up
    /// (<c>SessionManager.TypeInitialPromptAsync</c>); null when there is none, or it went on the
    /// command line. Set by <see cref="StartAsync"/>.
    /// </summary>
    public string? PromptToType { get; private set; }

    /// <summary>
    /// The session's process ended. Reaches us as an <c>exited</c> push from the pty host — or, if the
    /// pipe simply dropped, from <see cref="PtyHostClient"/> noticing the host is gone (which means the
    /// child is too: the pseudoconsole's job object is kill-on-close, so it dies with its host).
    /// </summary>
    private void OnChildExited(int exitCode)
    {
        // Raised off a pipe-reader thread — any escape here would reach AppDomain.UnhandledException
        // and terminate the whole app, so keep it defensive.
        try
        {
            MarkExited();
            _log.LogInformation("Claude session {Id} (pid {Pid}) exited with code {Code}", Id, ProcessId, exitCode);
            ProcessExited?.Invoke(this);
        }
        catch { /* never let a session's exit notification crash the host */ }
    }

    /// <summary>Move to <see cref="SessionState.Exited"/>, stamping the moment we first noticed.</summary>
    private void MarkExited()
    {
        State = SessionState.Exited;
        ExitedAt ??= DateTime.UtcNow;
    }

    // Watch the working directory so the browser can auto-refresh when files change.
    private void StartWatcher()
    {
        try
        {
            var w = new FileSystemWatcher(WorkingDirectory)
            {
                IncludeSubdirectories = true,
                NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size,
                InternalBufferSize = 64 * 1024,
            };
            void Bump(object? _, FileSystemEventArgs __) => Interlocked.Increment(ref _fsVersion);
            w.Changed += Bump;
            w.Created += Bump;
            w.Deleted += Bump;
            w.Renamed += (_, __) => Interlocked.Increment(ref _fsVersion);
            w.Error += (_, __) => Interlocked.Increment(ref _fsVersion);
            w.EnableRaisingEvents = true;
            _watcher = w;
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Could not watch {Cwd} for session {Id}", WorkingDirectory, Id);
        }
    }

    /// <summary>
    /// Refresh liveness in case the process died without us catching the event. The pipe is the
    /// primary signal (it carries an explicit <c>exited</c>, and drops if the host itself dies), so
    /// this is only a backstop for the window before that lands.
    /// </summary>
    public void Refresh()
    {
        if (State != SessionState.Running) return;
        if (_terminal is null) { MarkExited(); return; }
        try
        {
            using var p = Process.GetProcessById(ProcessId);
            if (p.HasExited) MarkExited();
        }
        catch { MarkExited(); } // no such process — it's gone
    }

    /// <summary>
    /// End the session for real: ask its pty host to shut down, and kill the host outright if it
    /// doesn't. Killing the host is sufficient and complete — Porta.Pty puts the pseudoconsole's child
    /// in a job object with <c>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</c> and job membership is inherited,
    /// so <c>claude.exe</c> — and any launcher we started it through — goes down with it. There is no
    /// process tree left to hunt.
    /// </summary>
    /// <remarks>
    /// This is the ONLY path that ends a session. <see cref="Dispose"/> deliberately does not — see
    /// its own remarks.
    /// </remarks>
    public void Stop()
    {
        var client = _terminal;
        if (client is not null)
        {
            try
            {
                client.ShutdownAsync(kill: true).Wait(ShutdownGrace);
                // Give the host a moment to take its child down and delete its state file, so a
                // Remove() immediately followed by a restart doesn't find a half-torn-down session.
                _hosts.WaitForHostExit(Id, ShutdownGrace);
            }
            catch (Exception ex) { _log.LogDebug(ex, "Pty host for session {Id} did not acknowledge shutdown", Id); }
        }
        // Backstop for a host that ignored the request. Shared with orphan cleanup, which has no
        // attached client and so has only this half.
        _hosts.KillHost(Id);
        try { client?.Dispose(); } catch { }
        _terminal = null;
        MarkExited();
    }

    /// <summary>How long to let the host stand down gracefully before insisting.</summary>
    internal static readonly TimeSpan ShutdownGrace = TimeSpan.FromSeconds(5);

    /// <summary>
    /// <b>Detach, do not kill.</b> Closes the pipe and drops the filesystem watcher; the pty host and
    /// its <c>claude</c> process carry on running, and the next app start re-attaches to them.
    /// </summary>
    /// <remarks>
    /// This is the inversion the whole feature rests on. Disposing used to end the session — which is
    /// why an update, a redeploy or tray Exit took every session down and left them to be relaunched
    /// with <c>--resume</c>, losing whatever turn was in flight. Anything that wants a session
    /// genuinely ended must call <see cref="Stop"/>.
    /// </remarks>
    public void Dispose()
    {
        try { _watcher?.Dispose(); } catch { }
        _watcher = null;
        try { _terminal?.Dispose(); } catch { }
        _terminal = null;
    }
}
