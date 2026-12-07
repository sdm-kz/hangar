// The session list as it crosses the wire. The tray app (tray/src-tauri, Rust) reads the fields its menu
// needs by their JSON names (session_tree.rs, HubSession), so a renamed field has to be renamed there too.

namespace Hangar.Contract;

/// <summary>Lifecycle state of a launched Claude session.</summary>
public enum SessionState
{
    Running,
    Exited,
    Failed,
    /// <summary>
    /// Persisted from a previous app run: the process is gone (a ConPTY child can't outlive the
    /// host), but its launch metadata is remembered so it can be reopened with <c>--continue</c>.
    /// </summary>
    Restorable
}

/// <summary>
/// A pty host still running for a session this app no longer knows about. Its <c>claude</c> is alive
/// and reachable, but nothing in <c>sessions.json</c> claims it — so the app can neither show it nor
/// adopt it, and it would otherwise sit there until the machine reboots.
/// </summary>
/// <remarks>
/// Two things produce one: <c>POST /api/sessions/{id}/detach</c>, which deliberately forgets a
/// session while leaving it running, and a state file whose session metadata was lost (an edited or
/// deleted <c>sessions.json</c>). Adoption at startup deliberately leaves these alone rather than
/// resurrecting a half-formed session or killing a working one; this is how they are surfaced instead.
/// </remarks>
public sealed record PtyOrphanInfo(
    string SessionId,
    int HostPid,
    int ChildPid,
    string WorkingDirectory,
    DateTimeOffset CreatedAt,
    /// <summary>How long the host has been running, so the UI can lead with the stale ones.</summary>
    double AgeHours);

/// <summary>Serializable snapshot of a session, sent to the browser.</summary>
public sealed record SessionInfo(
    string Id,
    string Name,
    string WorkingDirectory,
    bool RemoteControl,
    string? Model,
    /// <summary>Permission mode the session launched with (default | auto | acceptEdits | bypassPermissions).</summary>
    string? PermissionMode,
    SessionState State,
    int ProcessId,
    DateTimeOffset CreatedAt,
    /// <summary>claude.ai deep link to this session, sniffed from its terminal; null until printed.</summary>
    string? RemoteUrl = null,
    /// <summary>Session color (a color name set via <c>/color</c>), shown in the sessions list. Null = none.</summary>
    string? Color = null,
    /// <summary>
    /// For a Restorable entry: whether reopening can resume the EXACT conversation (<c>--resume &lt;id&gt;</c>,
    /// because we captured Claude's session id) versus falling back to the folder's most recent
    /// (<c>--continue</c>). Lets the reopen dialog say which it'll do. Always false for live sessions.
    /// </summary>
    bool ResumeExact = false,
    /// <summary>How many "postponed" messages are stashed for this session (0 = none).</summary>
    int PostponedCount = 0,
    /// <summary>
    /// Claude's own session id for this conversation, when we have captured one — the id behind
    /// <see cref="ResumeExact"/> and <see cref="CanFork"/>. For a Restorable entry it lets the client
    /// relaunch through the New Session dialog and still resume that exact conversation; for a live
    /// one it is the only handle that <em>survives</em> the session — ours is minted afresh every
    /// reopen — which is what a schedule aimed at a conversation has to hold on to. Null for the first
    /// seconds of a fresh session, until its first hook reports the id.
    /// </summary>
    string? ClaudeSessionId = null,
    /// <summary>
    /// Whether this session's conversation id is known — i.e. it can be forked (<c>--fork-session</c>
    /// needs something to resume from). False for the first seconds of a fresh session, until Claude's
    /// first hook reports its id.
    /// </summary>
    bool CanFork = false,
    /// <summary>
    /// Our id of the session this one was forked from, so the sessions list can nest it under its
    /// parent. Null for an ordinary session.
    /// </summary>
    string? ParentSessionId = null,
    /// <summary>
    /// The parent's display name at fork time — shown in the fork's header even once the parent itself
    /// has been closed and forgotten (in which case there's nothing left to link to).
    /// </summary>
    string? ParentName = null,
    /// <summary>
    /// Whether the app re-attached to this session at startup instead of launching it — i.e. it
    /// survived a restart, process and conversation intact. Always false for a session this app
    /// started itself, and for a Restorable entry.
    /// </summary>
    bool Adopted = false,
    /// <summary>
    /// Whether the user has pinned this session to the top of its folder. Stamped on by the manager
    /// from <c>PinStore</c>, which keys pins by conversation id — so it rides the session list
    /// to every browser instead of each one keeping its own idea of what is pinned.
    /// </summary>
    bool Pinned = false,
    /// <summary>
    /// Whether the user has paused this session's activity: its own row still shows what it is doing,
    /// but it is left out of everything that sums sessions up — the headings above it, the session it
    /// is nested under, the Sessions tab's count, the favicon, the tray's Activity menu. Stamped on by
    /// the manager from <c>ActivityPauseStore</c>, keyed by conversation like a pin.
    /// </summary>
    bool ActivityPaused = false,
    /// <summary>
    /// Revision of this session's saved UI state (see <c>SessionUiStore</c>), or 0 when it has
    /// none. Only the number rides the list: a browser holding an older revision knows to re-fetch the
    /// bag, which is how one browser's tab changes reach the others without the state itself being
    /// broadcast to everyone on every tick.
    /// </summary>
    int UiRev = 0,
    /// <summary>
    /// The virtual folder this session has been filed into (see <see cref="ProjectGroup"/>), or null.
    /// Stamped on by the manager from <c>ProjectStore</c>, which keys memberships by
    /// conversation id — so it survives a reopen and reaches every browser on the session list, like
    /// <see cref="Pinned"/>. It only takes effect inside the project that owns the group; whether it
    /// applies right now is <see cref="ProjectMembership.GroupFor"/>'s question, not this field's.
    /// </summary>
    string? GroupId = null,
    /// <summary>
    /// The session this one was put under by hand, by dragging its row onto another — an arrangement
    /// of the list, and nothing about the conversation, which is why it is not
    /// <see cref="ParentSessionId"/>. Null means the list draws it where forking left it: under
    /// <see cref="ParentSessionId"/>, or at the top level when it has none.
    /// </summary>
    string? NestedUnderId = null,
    /// <summary>
    /// The schedule that started this session, or that is poking it (see <c>ScheduleStore</c>). Null
    /// for a session a person started. It earns a mark on the row because "a clock did this" is
    /// provenance — the same kind of thing as <see cref="ParentSessionId"/>, and not an activity.
    /// </summary>
    string? ScheduleId = null,
    /// <summary>
    /// What that schedule's clock says, in a few words ("0 9 * * 1-5", "every 10 min"), for the
    /// tooltip on the mark. Carried beside the id so the sessions list needn't hold the schedules too.
    /// </summary>
    string? ScheduleLabel = null,
    /// <summary>
    /// Whether this session's postponed messages are on auto-send: each time Claude finishes a turn,
    /// the next one goes in. Off unless switched on from the Postponed bar; it switches itself off
    /// once the pool is empty and the turn the last message started has finished.
    /// </summary>
    bool PostponedAutoSend = false,
    /// <summary>
    /// The project whose linked folders cover this session's working directory
    /// (<see cref="ProjectMembership.ForDirectory"/>), or null when none does. Worked out here so a
    /// client that only lists sessions — the screenshot app — needn't carry its own copy of that rule.
    /// </summary>
    string? ProjectId = null,
    /// <summary>
    /// How many to-dos the user has put on this session's conversation in the chat and not yet ticked
    /// off (<c>ChatMarkStore</c>), for the counter on its row beside <see cref="PostponedCount"/>.
    /// </summary>
    int OpenTodoCount = 0,
    /// <summary>
    /// When the message left unsent in this session's Compose window was last saved (Unix ms), or 0
    /// when there is none (<c>ComposeDraftStore</c>). Only the time rides the list, as
    /// <see cref="UiRev"/> does: a browser holding an older one re-reads the draft.
    /// </summary>
    long ComposeDraftRev = 0,
    /// <summary>
    /// When this session's notes were last written (Unix ms), or 0 when it has none
    /// (<c>SessionNoteStore</c>). As <see cref="ComposeDraftRev"/>: a browser holding older notes
    /// re-reads them, and one with unsaved edits of its own is told they changed underneath it.
    /// </summary>
    long NotesRev = 0,
    /// <summary>
    /// The first few lines of this session's notes, for the mark on its row and that mark's tooltip;
    /// null when it has none.
    /// </summary>
    string? NotesPreview = null);
