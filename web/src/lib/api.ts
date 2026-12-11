import type {
  ChatChunk,
  ClaudeConversation,
  LastSaid,
  SlashCommand,
  AllowedNode,
  BrowseResult,
  CreateSessionRequest,
  DefaultFolderState,
  FileListing,
  FsListing,
  FsResolved,
  GitCommitDetail,
  GitDiff,
  GitFileContent,
  GitLog,
  GitRefs,
  GitStatus,
  GitHubCommitDiff,
  GitHubFileContent,
  GrepResult,
  GitHubPullCommits,
  GitHubPullDetail,
  GitHubPullList,
  GitWorktree,
  LinkProbe,
  NodeInfo,
  NodesOverview,
  PeerNode,
  PeerStatus,
  Project,
  PtyOrphan,
  RemoteConnection,
  RemoteConnectResult,
  RemoteListing,
  RemoteStatus,
  SshConfigInfo,
  TransferResult,
  ClaudeMemoryListing,
  ClaudeMemoryImport,
  TransferSide,
  ScheduleEntry,
  SessionInfo,
  SessionRepo,
  SessionSchedule,
  SessionTemplate,
  ShellInfo,
  ShellOption,
  UpdateStatus,
  ClaudeHooksStatus,
  ClaudeCommandsStatus,
  WidgetDataAnswer,
  WidgetTypesAnswer,
  NotesDoc,
  NotesIndex,
} from "@/types";
import type { Recents, RecentSession } from "@/lib/recentSessions";
import type { ChatImageRef } from "@/lib/chat";
import type { UiThemesState } from "@/lib/theme";
import type { ThemeColors } from "@/lib/themes";

const TOKEN_KEY = "hangar.token";

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}
/**
 * Forget `sent` after the server turned it down, unless another token has been stored since: a request
 * still out when the page signed in again (or set its first password, which swaps the token it used while
 * there was none for a real one) must not sign the page out on its way back.
 */
function dropToken(sent: string | null) {
  if (!rotating && getToken() === sent) setToken(null);
}

/**
 * Set while a password is being set or changed. The server drops every token and cuts this page's sockets
 * before its answer, with this page's new token, comes back; what this page sent with the old one meanwhile
 * is turned down, and that is the change, not a sign-out.
 */
let rotating = false;

async function rotateToken(send: () => Promise<{ token: string }>): Promise<void> {
  rotating = true;
  try {
    setToken((await send()).token);
  } finally {
    rotating = false;
  }
}

export function setToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/** A session's server-side UI state and the revision it was last written at. */
export interface SessionUiState {
  rev: number;
  state: Record<string, unknown>;
}

/**
 * The fields of a session template, as a create or an update. Everything is optional: on an update a
 * field left out is left as it was, which is why clearing the project (or the description, or the
 * hint) is done with "" rather than by omitting it.
 */
export type TemplatePatch = Partial<Omit<SessionTemplate, "id">>;

/**
 * The fields of a schedule, as a create or an update — same convention as {@link TemplatePatch}: a
 * field left out is left as it was. The read-only halves of the record (what it has already done)
 * are not patchable, which is why they are omitted here rather than merely optional.
 */
export type SchedulePatch = Partial<
  Omit<SessionSchedule, "id" | "lastFiredAt" | "runCount" | "history">
>;

/** See {@link Api.desktop}. */
export interface DesktopInfo {
  available: boolean;
  os: "windows" | "macos" | "linux";
}

class ApiError extends Error {
  /** `body` is the error's JSON, for the few callers that read more than its `error`. */
  constructor(public status: number, message: string, public body?: unknown) {
    super(message);
  }
}

/** Send a request with this page's login; an answer that isn't a success (304 aside) is thrown. */
async function responseAt(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !headers.has("Content-Type"))
    headers.set("Content-Type", "application/json");

  const res = await fetch(path, { ...init, headers });
  if (res.status === 401) {
    dropToken(token);
    throw new ApiError(401, "unauthorized");
  }
  if (!res.ok && res.status !== 304) {
    let msg = res.statusText;
    let body: unknown;
    try {
      body = await res.json();
      msg = (body as { error?: string }).error ?? msg;
    } catch { /* ignore */ }
    throw new ApiError(res.status, msg, body);
  }
  return res;
}

async function requestAt<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await responseAt(path, init);
  if (res.status === 204 || res.headers.get("content-length") === "0")
    return undefined as T;
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

/**
 * GET `path`, unless it still holds what `etag` names: then null, and nothing came over the wire. Otherwise
 * the answer and the ETag it came with, for the next call. A server that sends none answers in full each time.
 */
async function requestIfChangedAt<T>(
  path: string,
  etag: string | null
): Promise<{ value: T; etag: string | null } | null> {
  // Set by hand, If-None-Match also keeps the browser's own cache out of it, so a 304 reaches here.
  const res = await responseAt(path, etag ? { headers: { "If-None-Match": etag } } : {});
  if (res.status === 304) return null;
  return { value: (await res.json()) as T, etag: res.headers.get("ETag") };
}

/**
 * Every project answer, made safe to read. Virtual folders arrived after the projects themselves, so
 * a server older than them sends no `groups` at all — and the sidebar reads `project.groups` on
 * every render. One place to fill it in beats a `?? []` at each of them, and it means a UI deployed
 * ahead of its exe (the static assets ship on their own) degrades to "no groups yet" rather than
 * throwing on the first paint.
 */
async function projects(answer: Promise<Project[]>): Promise<Project[]> {
  return (await answer).map((p) => ({
    ...p,
    groups: p.groups ?? [],
    repos: p.repos ?? [],
    connections: p.connections ?? [],
  }));
}

/**
 * The query string for a GitHub call: whatever the call itself needs, plus the repo being reviewed
 * when it is not the session's own. An undefined repo is left out rather than sent empty, so the
 * server falls back to the folder's remote — which is what an older tab, saved before repos could be
 * linked, still means by saying nothing.
 */
function githubQuery(repo?: string, params: Record<string, string | undefined> = {}): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, v);
  if (repo) q.set("repo", repo);
  const text = q.toString();
  return text ? `?${text}` : "";
}

/**
 * The API of one node: `base` is "" for the node this page was loaded from, and `/n/{id}` for a peer
 * reached through it (see the server's NodeProxy). Everything the client builds — calls, uploads, the
 * URLs an <img> or a socket uses — goes under it, so a view handed a peer's client talks to that peer
 * throughout. Get one with {@link apiFor}, or inside a node-scoped view with `useApi()` (lib/node.tsx).
 */
function createApi(base: string) {
  /**
   * `path` under this client's node. A peer's ids end up in its paths, and a "../" among them would take
   * the request out of /n/{id} — the browser resolves dot segments before it sends — and to this node's
   * own API, carrying this node's token. So for a peer, where the browser would send it is checked first.
   */
  const under = (path: string) => {
    const url = base + path;
    if (base && !new URL(url, location.origin).pathname.startsWith(`${base}/`))
      throw new Error("That node named a path outside itself.");
    return url;
  };
  const request = <T,>(path: string, init?: RequestInit) => requestAt<T>(under(path), init);
  const multipart = <T,>(path: string, form: FormData) => multipartAt<T>(under(path), form);
  const serverFileUrl = (path: string, download = false) => under(serverFileUrlAt(path, download));
  const sessionFileUrl = (id: string, path: string, download = false, dir?: string) =>
    under(sessionFileUrlAt(id, path, download, dir));
  const remoteFileUrl = (tab: string, path: string, download = false) => under(remoteFileUrlAt(tab, path, download));

  return {
    /** Which node this client talks to: "" for this one, `/n/{id}` for a peer. */
    base,
    serverFileUrl,
    sessionFileUrl,
    remoteFileUrl,
    previewFrameUrl: (ticket: string, name: string, rev: string | number = "") =>
      under(previewFrameUrlAt(ticket, name, rev)),
    /** A WebSocket URL for one of this node's /hub paths, token in the query (a handshake can't set a header). */
    socketUrl: (path: string) => socketUrlAt(under(path)),
    sessionsStreamUrl: () => socketUrlAt(under("/hub/events")),

    /** `canSetPassword`: none is set, and this page is on the machine itself, so it may set one. */
    async authConfig(): Promise<{ authRequired: boolean; canSetPassword?: boolean }> {
      return request("/api/auth/config");
    },
    /** Set the first password (only while none is); signs this page in with it. */
    async setPassword(password: string): Promise<void> {
      await rotateToken(() =>
        request<{ token: string }>("/api/auth/password", { method: "POST", body: JSON.stringify({ password }) })
      );
    },
    /** Change the password that is set, given the current one. Signs every other browser out; this page
        stays in, on the new token the reply carries. */
    async changePassword(current: string, password: string): Promise<void> {
      await rotateToken(() =>
        request<{ token: string }>("/api/auth/password/change", {
          method: "POST",
          body: JSON.stringify({ current, password }),
        })
      );
    },
    async login(password: string): Promise<string> {
      const res = await request<{ token: string }>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      setToken(res.token);
      return res.token;
    },
    async logout(): Promise<void> {
      try {
        await request("/api/auth/logout", { method: "POST" });
      } finally {
        setToken(null);
      }
    },
    listSessions(): Promise<SessionInfo[]> {
      return request("/api/sessions");
    },
    /** The session list unless it is still the one `etag` names (then null), for the backstop poll. */
    listSessionsIfChanged(etag: string | null) {
      return requestIfChangedAt<SessionInfo[]>(under("/api/sessions"), etag);
    },
    // Ids of sessions Claude is actively generating in; polled frequently to drive the "active" dot.
    sessionActivity(): Promise<string[]> {
      return request("/api/sessions/activity");
    },
    createSession(req: CreateSessionRequest): Promise<SessionInfo> {
      return request("/api/sessions", { method: "POST", body: JSON.stringify(req) });
    },
    // Reopens a Restorable session from a previous run (relaunches with --continue).
    restoreSession(id: string): Promise<SessionInfo> {
      return request(`/api/sessions/${id}/restore`, { method: "POST" });
    },
    // Forks a session: a new session in the same folder branching its conversation (--fork-session),
    // leaving the original untouched. A blank name falls back to "<parent> (fork)" server-side.
    forkSession(id: string, name: string): Promise<SessionInfo> {
      return request(`/api/sessions/${id}/fork`, { method: "POST", body: JSON.stringify({ name }) });
    },
    // Stops the claude process but keeps the session in the list, as a closed (Restorable) one in the
    // project and folder it was in. Returns the row as it now stands.
    stopSession(id: string): Promise<SessionInfo> {
      return request(`/api/sessions/${id}/stop`, { method: "POST" });
    },
    // Removes the session from the list altogether (saving it as a recent preset), stopping it first if
    // it is still running.
    deleteSession(id: string): Promise<void> {
      return request(`/api/sessions/${id}`, { method: "DELETE" });
    },
    // Rename a session; the server also injects `/rename <name>` into a live terminal so Claude follows.
    renameSession(id: string, name: string): Promise<void> {
      return request(`/api/sessions/${id}/name`, { method: "POST", body: JSON.stringify({ name }) });
    },
    // Forgets the session but leaves its Remote Control process running.
    detachSession(id: string): Promise<void> {
      return request(`/api/sessions/${id}/detach`, { method: "POST" });
    },

    // ---- Shell tabs -------------------------------------------------------------------------
    // Which shells the SERVER machine can run (cmd, PowerShell, Git Bash, each WSL distribution) —
    // probed there, so the menu only ever offers a tab that can actually open.
    shellOptions(): Promise<{ shells: ShellOption[]; default: string }> {
      return request("/api/shells/options");
    },
    // The shells open for a session, or the folder shells opened from the Files tree in a folder.
    // Server-side, so every browser looking at the same thing sees the same tabs.
    // With no owner, every shell there is: the sessions', the folders' and the SSH connections.
    listShells(owner?: { sessionId: string } | { folder: string } | { ssh: true }): Promise<ShellInfo[]> {
      const q = !owner
        ? ""
        : "sessionId" in owner
          ? `?sessionId=${encodeURIComponent(owner.sessionId)}`
          : "folder" in owner
            ? `?folder=${encodeURIComponent(owner.folder)}`
            : "?ssh=true";
      return request(`/api/shells${q}`);
    },
    // With `ssh`, the tab runs ssh to that connection rather than a local shell: `shell` is ignored,
    // and a blank working directory means the server account's home.
    createShell(req: {
      sessionId?: string;
      workingDirectory: string;
      shell?: string;
      ssh?: RemoteConnection;
    }): Promise<ShellInfo> {
      return request("/api/shells", { method: "POST", body: JSON.stringify(req) });
    },
    // Closes the tab and kills what is running in it — there is no detach for a shell.
    closeShell(id: string): Promise<void> {
      return request(`/api/shells/${id}`, { method: "DELETE" });
    },

    // ---- Web link tabs ----------------------------------------------------------------------
    /**
     * Look at a URL from the SERVER: its title and icon, and whether it lets itself be framed. The
     * last part is the reason this is not done here — a browser is not allowed to see why an iframe
     * came up blank, and the headers that decide it are only readable by something that isn't one.
     */
    probeLink(url: string): Promise<LinkProbe> {
      return request(`/api/web/link-probe?url=${encodeURIComponent(url)}`);
    },

    // ---- Widgets (docs/design/widgets.md) --------------------------------------------------
    /** The widget types a session can open: its project's, then the personal ones. */
    sessionWidgets(id: string): Promise<WidgetTypesAnswer> {
      return request(`/api/sessions/${id}/widgets`);
    },
    /** A type's view, composed for its frame (the policy and the bridge in front of it). */
    widgetView(id: string, name: string): Promise<{ html: string | null; rev: number; scope: string; error?: string | null }> {
      return request(`/api/sessions/${id}/widgets/${encodeURIComponent(name)}/view`);
    },
    /**
     * An instance's data: "cached" answers at once with what there is, "ifStale" runs the source if
     * the cache is older than the type's refresh, "force" runs it now.
     */
    widgetData(
      id: string,
      name: string,
      body: { params: Record<string, unknown>; mode: "cached" | "ifStale" | "force"; instance?: string },
      signal?: AbortSignal
    ): Promise<WidgetDataAnswer> {
      return request(`/api/sessions/${id}/widgets/${encodeURIComponent(name)}/data`, {
        method: "POST",
        body: JSON.stringify(body),
        signal,
      });
    },
    /** Save secrets a widget asked for, for you or for the session's project. Nothing is read back. */
    setWidgetSecrets(
      id: string,
      values: Record<string, string>,
      scope: "personal" | "project"
    ): Promise<{ where: Record<string, string | null> }> {
      return request(`/api/sessions/${id}/widgets/secrets`, { method: "POST", body: JSON.stringify({ values, scope }) });
    },
    /** Relay what an instance's view reported, for the session that wrote it to read back. */
    widgetLog(
      id: string,
      body: { instance: string; rev: number; entries: { level: string; message: string; line?: number; column?: number }[] }
    ): Promise<void> {
      return request(`/api/sessions/${id}/widgets/log`, { method: "POST", body: JSON.stringify(body) });
    },
    /**
     * Pin/unpin a session. The server keys the pin by the session's conversation (so it outlives a
     * reopen) and answers nothing: the new state arrives on the next session-list push, which is also
     * what carries it to every other browser.
     */
    setPinned(id: string, pinned: boolean): Promise<void> {
      return request(`/api/sessions/${id}/pin`, {
        method: "POST",
        body: JSON.stringify({ pinned }),
      });
    },
    /** Pause/resume a session's activity. Keyed and carried back as a pin is — see setPinned. */
    setActivityPaused(id: string, paused: boolean): Promise<void> {
      return request(`/api/sessions/${id}/activity-paused`, {
        method: "POST",
        body: JSON.stringify({ paused }),
      });
    },
    /**
     * How a session was last being looked at — its open file tabs, view mode and tree state. Kept
     * server-side (keyed by conversation) so it is the same on every browser; see lib/sessionUi.ts,
     * which is what the app talks to rather than these two directly.
     */
    getSessionUi(id: string): Promise<SessionUiState> {
      return request(`/api/sessions/${id}/ui`);
    },
    /**
     * Merge a patch into a session's saved UI state; answers with the whole merged bag. `quiet` saves
     * it without advancing the revision, so the other browsers are not told to re-fetch — for state
     * that changes continuously and only matters next time the session is opened.
     */
    patchSessionUi(id: string, state: Record<string, unknown>, quiet = false): Promise<SessionUiState> {
      return request(`/api/sessions/${id}/ui`, {
        method: "POST",
        body: JSON.stringify({ state, quiet }),
      });
    },

    // Sessions still running that the app no longer tracks — usually the result of a detach.
    listOrphans(): Promise<PtyOrphan[]> {
      return request("/api/pty/orphans");
    },

    // Ends them for real (each is a live claude process). No id = all of them.
    stopOrphans(sessionId?: string): Promise<{ stopped: number }> {
      return request("/api/pty/orphans/stop", {
        method: "POST",
        body: JSON.stringify({ sessionId: sessionId ?? null }),
      });
    },
    browse(path?: string): Promise<BrowseResult> {
      const q = path ? `?path=${encodeURIComponent(path)}` : "";
      return request(`/api/fs/browse${q}`);
    },

    // ---- General server-filesystem browsing (absolute paths) for the sidebar Files panel ----
    // `hidden`: list hidden and system entries too.
    fsList(path?: string, hidden = false): Promise<FsListing> {
      const q = new URLSearchParams();
      if (path) q.set("path", path);
      if (hidden) q.set("hidden", "true");
      const qs = q.toString();
      return request(`/api/fs/list${qs ? `?${qs}` : ""}`);
    },
    // Resolve a typed path (either slash, quotes, ~, relative to `base`) to the folder to open. `hidden`:
    // the tree lists hidden entries, so a path through or to one is somewhere it can go.
    fsResolve(path: string, base?: string | null, hidden = false): Promise<FsResolved> {
      const q = new URLSearchParams({ path });
      if (base) q.set("base", base);
      if (hidden) q.set("hidden", "true");
      return request(`/api/fs/resolve?${q}`);
    },
    async fetchServerFileText(path: string): Promise<string> {
      const res = await fetch(serverFileUrl(path));
      if (!res.ok) throw new ApiError(res.status, res.statusText);
      return res.text();
    },
    fsWrite(path: string, content: string): Promise<void> {
      return request("/api/fs/write", { method: "POST", body: JSON.stringify({ path, content }) });
    },
    /**
     * A ticket for previewing an HTML file: the server will serve that file's folder, read-only and
     * briefly, under `/api/preview/{ticket}/`. Loading the preview from a URL instead of handing the
     * frame its bytes is what lets a relative `<img src>` in the page resolve at all — see
     * {@link previewFrameUrl} for the other half, and the server's PreviewTicketStore for why it isn't
     * simply the bearer token.
     */
    previewTicket(path: string): Promise<{ ticket: string; name: string }> {
      return request("/api/fs/preview-ticket", { method: "POST", body: JSON.stringify({ path }) });
    },
    fsMkdir(path: string): Promise<{ path: string }> {
      return request("/api/fs/mkdir", { method: "POST", body: JSON.stringify({ path }) });
    },
    fsNewFile(path: string): Promise<{ path: string }> {
      return request("/api/fs/new-file", { method: "POST", body: JSON.stringify({ path }) });
    },
    fsRename(path: string, newName: string): Promise<{ path: string }> {
      return request("/api/fs/rename", { method: "POST", body: JSON.stringify({ path, newName }) });
    },
    fsDelete(path: string): Promise<void> {
      return request("/api/fs/delete", { method: "POST", body: JSON.stringify({ path }) });
    },
    /**
     * Whether this browser sits at the node's own desktop, where the node can show a file in Explorer or
     * Finder and open it in its app — the window opens on that machine's screen, so nowhere else is it any use.
     */
    desktop(): Promise<DesktopInfo> {
      return request("/api/desktop");
    },
    /** Show a file or folder selected in its folder, in the node's file manager. */
    desktopReveal(path: string): Promise<void> {
      return request("/api/desktop/reveal", { method: "POST", body: JSON.stringify({ path }) });
    },
    /** Open a file in the app the node's system has for it (programs aside: those it won't run). */
    desktopOpen(path: string): Promise<void> {
      return request("/api/desktop/open", { method: "POST", body: JSON.stringify({ path }) });
    },
    /** Move files and folders into another folder, by absolute path; per path, like a paste. */
    fsMove(paths: string[], folder: string): Promise<TransferResult> {
      return request("/api/fs/move", { method: "POST", body: JSON.stringify({ paths, folder }) });
    },
    async fsUpload(folder: string, files: File[]): Promise<{ paths: string[] }> {
      const form = new FormData();
      form.append("path", folder);
      for (const f of files) form.append("files", f);
      const headers = new Headers();
      const token = getToken();
      if (token) headers.set("Authorization", `Bearer ${token}`);
      const res = await fetch(under("/api/fs/upload"), { method: "POST", body: form, headers });
      if (res.status === 401) {
        dropToken(token);
        throw new ApiError(401, "unauthorized");
      }
      if (!res.ok) {
        let msg = res.statusText;
        try { msg = (await res.json()).error ?? msg; } catch { /* ignore */ }
        throw new ApiError(res.status, msg);
      }
      return res.json();
    },

    // ---- Postponed messages (server-backed per session, in .hangar/postponed/<id>.json) ----
    // Stored server-side so the pool survives a reload and is shared across devices. Returns the raw
    // parsed JSON (an array); the caller validates the shape.
    getPostponed(sessionId: string): Promise<unknown> {
      return request(`/api/sessions/${sessionId}/postponed`);
    },
    putPostponed(sessionId: string, body: string): Promise<void> {
      return request(`/api/sessions/${sessionId}/postponed`, { method: "PUT", body });
    },
    // The message left unsent in the Compose window (.hangar/compose/<id>.json): raw parsed JSON, or
    // null when there is none; the caller validates the shape. A null body forgets it.
    getComposeDraft(sessionId: string): Promise<unknown> {
      return request(`/api/sessions/${sessionId}/compose-draft`);
    },
    putComposeDraft(sessionId: string, body: string | null): Promise<void> {
      return request(`/api/sessions/${sessionId}/compose-draft`, { method: "PUT", body: body ?? "null" });
    },
    // ---- The session's notes (.hangar/notes/<conversation>.md; see lib/sessionNotes.ts) ----
    // Read and written whole. A write names the revision it was made against: one written past since
    // (another device, Claude) is refused with a 409 whose body is what is there now.
    getNotes(sessionId: string): Promise<NotesDoc> {
      return request(`/api/sessions/${sessionId}/notes`);
    },
    putNotes(sessionId: string, text: string, baseRev: number | null): Promise<{ rev: number }> {
      return request(`/api/sessions/${sessionId}/notes`, {
        method: "PUT",
        body: JSON.stringify({ text, baseRev }),
      });
    },
    // The same for a conversation no listed session holds — a Recent entry's — by its folder.
    getConversationNotes(folder: string, conversation: string): Promise<NotesDoc> {
      return request(`/api/notes/conversation?${new URLSearchParams({ folder, conversation })}`);
    },
    putConversationNotes(folder: string, conversation: string, text: string, baseRev: number | null): Promise<{ rev: number }> {
      return request(`/api/notes/conversation?${new URLSearchParams({ folder, conversation })}`, {
        method: "PUT",
        body: JSON.stringify({ text, baseRev }),
      });
    },
    // Every note in the listed sessions' and the Recent entries' folders, for the search and the Recent tab.
    getNotesIndex(): Promise<NotesIndex> {
      return request(`/api/notes`);
    },
    // Auto-send on/off. The server does the sending, and reports the flag back on the session list.
    setPostponedAuto(sessionId: string, enabled: boolean): Promise<void> {
      return request(`/api/sessions/${sessionId}/postponed/auto`, {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
    },

    // ---- The chat's marks (server-backed per conversation, in .hangar/marks/<conversation>.json) ----
    // Bookmarks, notes and to-dos on the conversation's text. Raw parsed JSON (an array); the caller
    // validates the shape. Only for the conversation the session is on: another answers 404.
    getChatMarks(sessionId: string, conversation: string): Promise<unknown> {
      return request(`/api/sessions/${sessionId}/marks?conversation=${encodeURIComponent(conversation)}`);
    },
    putChatMarks(sessionId: string, conversation: string, body: string): Promise<void> {
      return request(`/api/sessions/${sessionId}/marks?conversation=${encodeURIComponent(conversation)}`, {
        method: "PUT",
        body,
      });
    },

    // ---- The chat's side questions (/btw), which Claude keeps out of the transcript ----
    // Kept per conversation in .hangar/btw/<conversation>.json. Raw parsed JSON (an array); the caller
    // validates the shape. Adding one answers with the list as now kept.
    getSideQuestions(sessionId: string, conversation: string): Promise<unknown> {
      return request(`/api/sessions/${sessionId}/btw?conversation=${encodeURIComponent(conversation)}`);
    },
    addSideQuestion(
      sessionId: string,
      conversation: string,
      body: { question: string | null; answer: string; after: string | null }
    ): Promise<unknown> {
      return request(`/api/sessions/${sessionId}/btw?conversation=${encodeURIComponent(conversation)}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    setSideQuestionCollapsed(sessionId: string, conversation: string, id: string, collapsed: boolean): Promise<unknown> {
      return request(
        `/api/sessions/${sessionId}/btw/${encodeURIComponent(id)}?conversation=${encodeURIComponent(conversation)}`,
        { method: "PUT", body: JSON.stringify({ collapsed }) }
      );
    },

    // ---- Recent launch presets & folders (server-backed, shared across devices) ----
    // Each mutation returns the full updated set so the caller can setState from the response.
    getRecents(): Promise<Recents> {
      return request("/api/recents");
    },
    addRecentSession(r: RecentSession): Promise<Recents> {
      return request("/api/recents/sessions", { method: "POST", body: JSON.stringify(r) });
    },
    removeRecentSession(r: RecentSession): Promise<Recents> {
      return request("/api/recents/sessions/remove", { method: "POST", body: JSON.stringify(r) });
    },
    // Persist a user-chosen ordering of the recent presets (drag-to-reorder in the sidebar).
    reorderRecentSessions(sessions: RecentSession[]): Promise<Recents> {
      return request("/api/recents/sessions/reorder", { method: "POST", body: JSON.stringify(sessions) });
    },
    addRecentFolder(path: string): Promise<Recents> {
      return request("/api/recents/folders", { method: "POST", body: JSON.stringify({ path }) });
    },
    removeRecentFolder(path: string): Promise<Recents> {
      return request("/api/recents/folders/remove", { method: "POST", body: JSON.stringify({ path }) });
    },

    // ---- The default folder: where a session started without a project goes ----
    getDefaultFolder(): Promise<DefaultFolderState> {
      return request("/api/default-folder");
    },
    setDefaultFolder(patch: { folder?: string; subfolders?: boolean }): Promise<DefaultFolderState> {
      return request("/api/default-folder", { method: "PUT", body: JSON.stringify(patch) });
    },
    /** Make the folder for one new session (and its subfolder, if so set); answers where it is and its project. */
    prepareDefaultFolder(prompt: string): Promise<{ path: string; projectId: string | null }> {
      return request("/api/default-folder/prepare", { method: "POST", body: JSON.stringify({ prompt }) });
    },

    // ---- Projects (named groupings of folders, server-backed like the recents above) ----
    // Every mutation answers with the whole list: linking a folder to one project also unlinks it from
    // another, so the response is the only thing that reliably describes the result.
    getProjects(): Promise<Project[]> {
      return projects(request("/api/projects"));
    },
    createProject(
      name: string,
      color?: string | null,
      folders?: string[],
      icon?: string | null
    ): Promise<Project[]> {
      return projects(
        request("/api/projects", {
          method: "POST",
          body: JSON.stringify({ name, color: color ?? null, folders: folders ?? [], icon: icon ?? null }),
        })
      );
    },
    // Omit a field to leave it as it is; pass "" as the color to clear the accent, or as the icon to go
    // back to the default.
    updateProject(
      id: string,
      patch: { name?: string; color?: string | null; icon?: string | null }
    ): Promise<Project[]> {
      return projects(request(`/api/projects/${id}`, { method: "POST", body: JSON.stringify(patch) }));
    },
    deleteProject(id: string): Promise<Project[]> {
      return projects(request(`/api/projects/${id}`, { method: "DELETE" }));
    },
    addProjectFolder(id: string, path: string): Promise<Project[]> {
      return projects(
        request(`/api/projects/${id}/folders`, { method: "POST", body: JSON.stringify({ path }) })
      );
    },
    addProjectRepo(id: string, repo: string): Promise<Project[]> {
      return projects(
        request(`/api/projects/${id}/repos`, { method: "POST", body: JSON.stringify({ repo }) })
      );
    },
    removeProjectRepo(id: string, repo: string): Promise<Project[]> {
      return projects(
        request(`/api/projects/${id}/repos/remove`, {
          method: "POST",
          body: JSON.stringify({ repo }),
        })
      );
    },
    removeProjectFolder(id: string, path: string): Promise<Project[]> {
      return projects(
        request(`/api/projects/${id}/folders/remove`, {
          method: "POST",
          body: JSON.stringify({ path }),
        })
      );
    },

    // ---- Virtual folders (a project's own boxes for sessions filed there by hand) ----
    // A group id is unique across every project, so editing and deleting one doesn't name the project
    // holding it. These answer with the project list too — a group lives inside a project.
    createProjectGroup(
      projectId: string,
      name: string,
      color?: string | null,
      icon?: string | null
    ): Promise<Project[]> {
      return projects(
        request(`/api/projects/${projectId}/groups`, {
          method: "POST",
          body: JSON.stringify({ name, color: color ?? null, icon: icon ?? null }),
        })
      );
    },
    // Omit a field to leave it as it is; pass "" as the colour or icon to clear it.
    updateProjectGroup(
      groupId: string,
      patch: { name?: string; color?: string | null; icon?: string | null }
    ): Promise<Project[]> {
      return projects(
        request(`/api/projects/groups/${groupId}`, {
          method: "POST",
          body: JSON.stringify(patch),
        })
      );
    },
    deleteProjectGroup(groupId: string): Promise<Project[]> {
      return projects(request(`/api/projects/groups/${groupId}`, { method: "DELETE" }));
    },
    // Persist a user-chosen ordering of a project's virtual folders (drag-to-reorder in the sidebar and
    // in the project's settings). The whole order goes over, not the move that produced it: a from/to
    // pair applied to a list another browser has added to since would land the group somewhere nobody
    // aimed at. Ids left out keep the order they had, after the ones named.
    reorderProjectGroups(projectId: string, groupIds: string[]): Promise<Project[]> {
      return projects(
        request(`/api/projects/${projectId}/groups/reorder`, {
          method: "POST",
          body: JSON.stringify({ ids: groupIds }),
        })
      );
    },
    /**
     * File sessions into a virtual folder, or (with null) take them out of the ones they are in.
     *
     * Takes a list because a branch — a session and the forks drawn under it — is filed as a unit: one
     * call is one write, so the rows land together rather than one at a time.
     */
    setSessionGroup(sessionIds: string[], groupId: string | null): Promise<Project[]> {
      return projects(
        request(`/api/sessions/group`, {
          method: "POST",
          body: JSON.stringify({ ids: sessionIds, groupId }),
        })
      );
    },

    /**
     * Put a session under another in the sessions list, or (with null) take it back out to the top
     * level. The same link forking makes, drawn by hand — the server marks which of the two it was.
     *
     * Nothing comes back: the link rides the session list, which the server pushes to every browser.
     */
    setSessionParent(sessionId: string, parentId: string | null): Promise<void> {
      return request(`/api/sessions/${sessionId}/parent`, {
        method: "POST",
        body: JSON.stringify({ parentId }),
      });
    },

    // ---- Session templates (named launch presets, server-backed like the projects above) ----
    // Every mutation answers with the whole list, so a caller replaces its state from the response.
    getTemplates(): Promise<SessionTemplate[]> {
      return request("/api/templates");
    },
    createTemplate(patch: TemplatePatch): Promise<SessionTemplate[]> {
      return request("/api/templates", { method: "POST", body: JSON.stringify(patch) });
    },
    /** A field left out is left as it was; "" clears the project, description or hint. */
    updateTemplate(id: string, patch: TemplatePatch): Promise<SessionTemplate[]> {
      return request(`/api/templates/${id}`, { method: "POST", body: JSON.stringify(patch) });
    },
    deleteTemplate(id: string): Promise<SessionTemplate[]> {
      return request(`/api/templates/${id}`, { method: "DELETE" });
    },

    // ---- Colour themes beyond the built-ins (the settings file's, and the Themes dialog's) ----
    // Same shape as the templates: every mutation answers with the whole state. Colours are replaced
    // whole on an update — the dialog always sends a theme's full set of overrides.
    getThemes(): Promise<UiThemesState> {
      return request("/api/themes");
    },
    createTheme(theme: { name: string; base: string; colors?: ThemeColors }): Promise<UiThemesState> {
      return request("/api/themes", { method: "POST", body: JSON.stringify(theme) });
    },
    updateTheme(id: string, patch: { name?: string; base?: string; colors?: ThemeColors }): Promise<UiThemesState> {
      return request(`/api/themes/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify(patch) });
    },
    deleteTheme(id: string): Promise<UiThemesState> {
      return request(`/api/themes/${encodeURIComponent(id)}`, { method: "DELETE" });
    },

    // ---- Schedules (a template plus a clock) ----
    // Same shape as the templates above. Each entry carries the next fire time worked out server-side:
    // the cron parser lives there, and after a reboot only the server knows when this last ran.
    getSchedules(): Promise<ScheduleEntry[]> {
      return request("/api/schedules");
    },
    createSchedule(patch: SchedulePatch): Promise<ScheduleEntry[]> {
      return request("/api/schedules", { method: "POST", body: JSON.stringify(patch) });
    },
    updateSchedule(id: string, patch: SchedulePatch): Promise<ScheduleEntry[]> {
      return request(`/api/schedules/${id}`, { method: "POST", body: JSON.stringify(patch) });
    },
    deleteSchedule(id: string): Promise<ScheduleEntry[]> {
      return request(`/api/schedules/${id}`, { method: "DELETE" });
    },
    /** Fire one now without touching its clock — how you check it does what you meant. */
    runSchedule(id: string): Promise<void> {
      return request(`/api/schedules/${id}/run`, { method: "POST" });
    },

    /**
     * Send one message to a session's Claude from outside the terminal pane. The pane has its own path
     * for this over its socket (it is already attached, and it has images to upload first); this is for
     * everything that isn't attached.
     */
    sendMessage(id: string, text: string): Promise<void> {
      return request(`/api/sessions/${id}/message`, {
        method: "POST",
        body: JSON.stringify({ text }),
      });
    },
    /**
     * What Claude has written down of the session's conversation since the last read, for the chat view.
     * Pass back the `conversation` and `offset` of the previous answer; a first read passes neither.
     */
    getSessionChat(id: string, conversation: string | null, offset: number): Promise<ChatChunk> {
      const q = new URLSearchParams({ offset: String(offset) });
      if (conversation) q.set("conversation", conversation);
      return request(`/api/sessions/${id}/chat?${q}`);
    },
    /** Every Claude Code conversation on this machine, Hangar's or not, the most recently written first. */
    getClaudeConversations(): Promise<ClaudeConversation[]> {
      return request("/api/claude-conversations");
    },
    /** The latest message of each of these sessions, for the switcher; only the ones with something said. */
    getLastSaid(ids: string[]): Promise<Record<string, LastSaid>> {
      return request(`/api/sessions/last-said?${new URLSearchParams({ ids: ids.join(",") })}`);
    },

    /**
     * One image of the session's conversation, for the chat's thumbnails: an `<img>` source, token in the
     * query. The chat read says where each image is; the image itself is fetched only when it is drawn.
     */
    chatImageUrl(id: string, conversation: string, image: ChatImageRef): string {
      const q = new URLSearchParams({ conversation, at: String(image.at), uuid: image.uuid, n: String(image.n) });
      const token = getToken();
      if (token) q.set("access_token", token);
      return under(`/api/sessions/${id}/chat/image?${q}`);
    },

    /** The slash commands Claude takes in the session's folder, for the chat's autocomplete. */
    getSessionCommands(id: string): Promise<SlashCommand[]> {
      return request(`/api/sessions/${id}/commands`);
    },
    /** The commands Claude would take in a folder no session runs in yet; with none, the user's own and Claude's. */
    getFolderCommands(folder: string | null): Promise<SlashCommand[]> {
      return request(folder ? `/api/commands?folder=${encodeURIComponent(folder)}` : "/api/commands");
    },

    // ---- In-app update (a build staged by scripts\stage-update.ps1) ----
    // Normally the status arrives on the /hub/events snapshot; this is the first read and the fallback
    // for when the stream is down.
    getUpdate(): Promise<UpdateStatus> {
      return request("/api/update");
    },
    /**
     * Install the staged build. The server answers, then stops itself and hands the install off to a
     * detached script — so this is the last thing this build says. Wait for the new one to answer
     * /api/update with the staged build id, then reload to pick up its assets.
     */
    applyUpdate(): Promise<UpdateStatus> {
      return request("/api/update/apply", { method: "POST" });
    },

    // ---- Claude's hooks: whether they report to this instance (see HooksWarning) ----
    getClaudeHooks(): Promise<ClaudeHooksStatus> {
      return request("/api/claude-hooks");
    },
    /** Hangar's /hgr-* slash commands and whether each is installed, for Settings → Commands. */
    getClaudeCommands(): Promise<ClaudeCommandsStatus> {
      return request("/api/claude-commands");
    },
    /** Point them here, away from the instance live on their port; its sessions stop reporting to it. */
    takeOverClaudeHooks(): Promise<ClaudeHooksStatus> {
      return request("/api/claude-hooks/take-over", { method: "POST" });
    },

    // ---- Nodes: this machine's identity and the other machines it is paired with ----
    nodes(): Promise<NodesOverview> {
      return request("/api/nodes");
    },
    /** Rename, recolour or re-address this node. A field left out stays; "" clears the colour or address. */
    updateSelfNode(patch: { name?: string; color?: string; url?: string }): Promise<NodeInfo> {
      return request("/api/node", { method: "POST", body: JSON.stringify(patch) });
    },
    /**
     * Pair with another node, using its password once. A 409 whose body carries `certificate` means its
     * certificate needs a person to look at it: try again with that `fingerprint` to trust it.
     */
    addNode(req: { url: string; password: string; mutual: boolean; fingerprint?: string }): Promise<{
      node: PeerNode;
      mutual: "ok" | "unreachable" | "off";
    }> {
      return request("/api/nodes", { method: "POST", body: JSON.stringify(req) });
    },
    updateNode(id: string, patch: { name?: string; color?: string; url?: string; enabled?: boolean }): Promise<PeerNode> {
      return request(`/api/nodes/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify(patch) });
    },
    /** Stop reaching a node. `revoke` also takes away its way in here. */
    forgetNode(id: string, revoke = false): Promise<void> {
      return request(`/api/nodes/${encodeURIComponent(id)}${revoke ? "?revoke=true" : ""}`, { method: "DELETE" });
    },
    nodeStatus(id: string): Promise<PeerStatus> {
      return request(`/api/nodes/${encodeURIComponent(id)}/status`);
    },
    /** Trust the certificate a node presents now, in place of the pinned one. */
    trustNode(id: string, fingerprint: string): Promise<PeerNode> {
      return request(`/api/nodes/${encodeURIComponent(id)}/trust`, { method: "POST", body: JSON.stringify({ fingerprint }) });
    },
    revokeAllowedNode(key: AllowedNode["key"]): Promise<void> {
      return request(`/api/nodes/allowed/${encodeURIComponent(key)}`, { method: "DELETE" });
    },

    // ---- Web Push (background notifications) ----
    // The VAPID public key the browser needs to create a subscription (public, no auth required).
    /** The server's VAPID public key — null while it has no usable keypair, i.e. push is unavailable. */
    pushConfig(): Promise<{ publicKey: string | null }> {
      return request("/api/push/config");
    },
    pushSubscribe(sub: { endpoint: string; keys: { p256dh: string; auth: string } }): Promise<void> {
      return request("/api/push/subscribe", { method: "POST", body: JSON.stringify(sub) });
    },
    pushUnsubscribe(endpoint: string): Promise<void> {
      return request("/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint }) });
    },

    // ---- Folders linked to a session (server-backed, keyed by its working directory so they survive
    // a restart and a resumed session's new id). Each mutation returns the updated list. ----
    async linkedFolders(id: string): Promise<string[]> {
      const r = await request<{ folders: string[] }>(`/api/sessions/${id}/linked-folders`);
      return r.folders;
    },
    async linkFolder(id: string, path: string): Promise<string[]> {
      const r = await request<{ folders: string[] }>(`/api/sessions/${id}/linked-folders`, {
        method: "POST",
        body: JSON.stringify({ path }),
      });
      return r.folders;
    },
    async unlinkFolder(id: string, path: string): Promise<string[]> {
      const r = await request<{ folders: string[] }>(`/api/sessions/${id}/linked-folders/remove`, {
        method: "POST",
        body: JSON.stringify({ path }),
      });
      return r.folders;
    },

    // ---- Per-session files ----
    // Throughout, `dir` selects the root: omitted = the session's working dir, otherwise another
    // worktree of its repo (read-only) or one of its linked folders.
    listSessionFiles(id: string, path?: string, dir?: string): Promise<FileListing> {
      const q = new URLSearchParams();
      if (path) q.set("path", path);
      if (dir) q.set("dir", dir);
      const s = q.toString();
      return request(`/api/sessions/${id}/fs/list${s ? `?${s}` : ""}`);
    },
    async fetchSessionFileText(id: string, path: string, dir?: string): Promise<string> {
      const res = await fetch(sessionFileUrl(id, path, false, dir));
      if (!res.ok) throw new ApiError(res.status, res.statusText);
      return res.text();
    },
    // Where a name appears across the files of the root (git grep) — for cross-file navigation.
    sessionGrep(id: string, word: string, dir?: string): Promise<GrepResult> {
      const q = new URLSearchParams({ word });
      if (dir) q.set("dir", dir);
      return request(`/api/sessions/${id}/fs/grep?${q}`);
    },
    // Git status/diff for the session's working dir, or another worktree of the same repo via `dir`.
    gitStatus(id: string, dir?: string): Promise<GitStatus> {
      const q = dir ? `?dir=${encodeURIComponent(dir)}` : "";
      return request(`/api/sessions/${id}/git/status${q}`);
    },
    gitDiff(id: string, path: string, dir?: string): Promise<GitDiff> {
      const q = dir ? `&dir=${encodeURIComponent(dir)}` : "";
      return request(`/api/sessions/${id}/git/diff?path=${encodeURIComponent(path)}${q}`);
    },
    // Put a changed file back the way the last commit has it, dropping its uncommitted edits.
    gitDiscard(id: string, path: string): Promise<void> {
      return request(`/api/sessions/${id}/git/discard`, { method: "POST", body: JSON.stringify({ path }) });
    },
    gitWorktrees(id: string): Promise<GitWorktree[]> {
      return request(`/api/sessions/${id}/git/worktrees`);
    },
    // Which worktree's branch the session's header shows, by folder or by the branch checked out in
    // it; neither goes back to the session's own folder. Stored in the session's UI bag.
    selectGitWorktree(
      id: string,
      pick: { path?: string; branch?: string }
    ): Promise<{ id: string; worktree: string | null; branch: string }> {
      return request(`/api/sessions/${id}/git/worktree`, { method: "POST", body: JSON.stringify(pick) });
    },
    // Commit history. scope: undefined/"HEAD" = the folder's current branch, "*" = all branches
    // (--all), or a branch name to view that specific branch (possibly living in another worktree).
    gitLog(id: string, skip = 0, count = 50, scope?: string): Promise<GitLog> {
      const q = new URLSearchParams({ skip: String(skip), count: String(count) });
      if (scope === "*") q.set("all", "true");
      else if (scope && scope !== "HEAD") q.set("ref", scope);
      return request(`/api/sessions/${id}/git/log?${q.toString()}`);
    },
    gitBranches(id: string): Promise<GitRefs> {
      return request(`/api/sessions/${id}/git/branches`);
    },
    gitCommit(id: string, hash: string): Promise<GitCommitDetail> {
      return request(`/api/sessions/${id}/git/commit?hash=${encodeURIComponent(hash)}`);
    },
    gitCommitDiff(id: string, hash: string, path: string): Promise<GitDiff> {
      return request(
        `/api/sessions/${id}/git/commit-diff?hash=${encodeURIComponent(hash)}&path=${encodeURIComponent(path)}`
      );
    },
    // Full content of a file as of a commit (for the "full" view in the commit preview).
    gitCommitFile(id: string, hash: string, path: string): Promise<GitFileContent> {
      return request(
        `/api/sessions/${id}/git/commit-file?hash=${encodeURIComponent(hash)}&path=${encodeURIComponent(path)}`
      );
    },
    // ---- GitHub pull requests the session can review (server-side, through the gh CLI) ----
    //
    // Every call below takes an optional `repo` ("owner/name"): the one being reviewed, when it is not
    // the one the session's own folder points at. gh answers for any repo by name, so a linked repo
    // needs no checkout — which is what lets a session review a repo it only has to read.
    // Every repo this session can review: its folder's own, the ones linked to the folder, and the
    // ones its project names. The folder's own arrives as `source: "folder"`, which is why there is no
    // separate "is this folder a GitHub repo" probe any more — this one answer covers both questions.
    async githubRepos(id: string): Promise<SessionRepo[]> {
      const r = await request<{ repos: SessionRepo[] }>(`/api/sessions/${id}/github/repos`);
      return r.repos ?? [];
    },
    async githubLinkRepo(id: string, repo: string): Promise<SessionRepo[]> {
      const r = await request<{ repos: SessionRepo[] }>(`/api/sessions/${id}/github/repos`, {
        method: "POST",
        body: JSON.stringify({ repo }),
      });
      return r.repos ?? [];
    },
    async githubUnlinkRepo(id: string, repo: string): Promise<SessionRepo[]> {
      const r = await request<{ repos: SessionRepo[] }>(`/api/sessions/${id}/github/repos/remove`, {
        method: "POST",
        body: JSON.stringify({ repo }),
      });
      return r.repos ?? [];
    },
    // state: open (default) | closed | merged | all.
    githubPulls(id: string, state?: string, repo?: string): Promise<GitHubPullList> {
      return request(`/api/sessions/${id}/github/pulls${githubQuery(repo, { state })}`);
    },
    githubPull(id: string, number: number, repo?: string): Promise<GitHubPullDetail> {
      return request(`/api/sessions/${id}/github/pulls/${number}${githubQuery(repo)}`);
    },
    // A pull request's commits, oldest first, and what one of them changes on its own.
    githubPullCommits(id: string, number: number, repo?: string): Promise<GitHubPullCommits> {
      return request(`/api/sessions/${id}/github/pulls/${number}/commits${githubQuery(repo)}`);
    },
    githubPullCommit(id: string, number: number, sha: string, repo?: string): Promise<GitHubCommitDiff> {
      return request(
        `/api/sessions/${id}/github/pulls/${number}/commits/${encodeURIComponent(sha)}${githubQuery(repo)}`
      );
    },
    // One of a PR's files read whole at one of the two commits the review names — the head unless the
    // base is asked for, which is what a deleted file wants.
    // Mark one file of a review read, or unmark it. The sha pins the mark to the version being read,
    // so a later push resets that file and leaves the rest of the review marked.
    githubSetViewed(
      id: string, number: number, path: string, sha: string, viewed: boolean, repo?: string
    ): Promise<void> {
      return request(`/api/sessions/${id}/github/pulls/${number}/viewed`, {
        method: "POST",
        body: JSON.stringify({ path, sha, viewed, repo }),
      });
    },
    githubClearViewed(id: string, number: number, repo?: string): Promise<void> {
      return request(`/api/sessions/${id}/github/pulls/${number}/viewed/clear${githubQuery(repo)}`, {
        method: "POST",
      });
    },
    githubPullFile(
      id: string, number: number, path: string, ref: string, repo?: string
    ): Promise<GitHubFileContent> {
      return request(`/api/sessions/${id}/github/pulls/${number}/file${githubQuery(repo, { path, ref })}`);
    },
    // Where a name appears across the pull request's code, as the commit `ref` has it.
    githubPullGrep(id: string, number: number, word: string, ref: string, repo?: string): Promise<GrepResult> {
      return request(`/api/sessions/${id}/github/pulls/${number}/grep${githubQuery(repo, { word, ref })}`);
    },
    writeSessionFile(id: string, path: string, content: string, dir?: string): Promise<void> {
      return request(`/api/sessions/${id}/fs/write`, {
        method: "POST",
        body: JSON.stringify({ path, content, dir }),
      });
    },
    // Save a pasted image under .hangar/uploads/ in the working dir; returns its path so we can
    // hand it to the Claude session.
    uploadSessionImage(id: string, dataBase64: string, ext: string): Promise<{ path: string; fullPath: string }> {
      return request(`/api/sessions/${id}/fs/upload-image`, {
        method: "POST",
        body: JSON.stringify({ dataBase64, ext }),
      });
    },
    // Upload arbitrary files into a folder under the write root ("" = its root). Sent as multipart so
    // the browser sets the boundary; returns the paths written (de-duplicated server-side).
    uploadSessionFiles(id: string, folder: string, files: File[], dir?: string): Promise<{ paths: string[] }> {
      const form = new FormData();
      form.append("path", folder);
      if (dir) form.append("dir", dir);
      for (const f of files) form.append("files", f);
      return multipart(`/api/sessions/${id}/fs/upload`, form);
    },
    // Save files attached to a message under .hangar/uploads/, keeping their names, as a pasted image
    // is; returns where each went, to name it in the message.
    uploadSessionAttachments(id: string, files: File[]): Promise<{ files: { path: string; fullPath: string }[] }> {
      const form = new FormData();
      for (const f of files) form.append("files", f);
      return multipart(`/api/sessions/${id}/fs/upload-attachment`, form);
    },
    // Create a folder (may be nested, e.g. "a/b/c") under the write root; returns its rel path.
    createSessionFolder(id: string, path: string, dir?: string): Promise<{ path: string }> {
      return request(`/api/sessions/${id}/fs/mkdir`, {
        method: "POST",
        body: JSON.stringify({ path, dir }),
      });
    },
    // Rename a file/folder within the write root (bare new name, same parent).
    renameSessionFile(id: string, path: string, newName: string, dir?: string): Promise<void> {
      return request(`/api/sessions/${id}/fs/rename`, {
        method: "POST",
        body: JSON.stringify({ path, newName, dir }),
      });
    },
    // Delete a file/folder (recursively) within the write root.
    deleteSessionFile(id: string, path: string, dir?: string): Promise<void> {
      return request(`/api/sessions/${id}/fs/delete`, {
        method: "POST",
        body: JSON.stringify({ path, dir }),
      });
    },
    /** A folder's files as a session's are listed (paths relative to it), for an "@" before any session runs there. */
    listFolderFiles(folder: string, path?: string): Promise<FileListing> {
      const q = new URLSearchParams({ folder });
      if (path) q.set("path", path);
      return request(`/api/folder/fs/list?${q}`);
    },
    searchFolderFiles(folder: string, q: string): Promise<FileListing> {
      return request(`/api/folder/fs/search?${new URLSearchParams({ folder, q })}`);
    },
    searchSessionFiles(id: string, q: string, dir?: string): Promise<FileListing> {
      const d = dir ? `&dir=${encodeURIComponent(dir)}` : "";
      return request(`/api/sessions/${id}/fs/search?q=${encodeURIComponent(q)}${d}`);
    },
    async fsVersion(id: string): Promise<number> {
      const r = await request<{ version: number }>(`/api/sessions/${id}/fs/version`);
      return r.version;
    },

    // ---- SSH connections saved with a project (never with a secret) ----
    saveProjectConnection(projectId: string, connection: Partial<RemoteConnection>): Promise<Project[]> {
      return projects(
        request(`/api/projects/${projectId}/connections`, { method: "POST", body: JSON.stringify(connection) })
      );
    },
    deleteProjectConnection(projectId: string, connectionId: string): Promise<Project[]> {
      return projects(
        request(`/api/projects/${projectId}/connections/${encodeURIComponent(connectionId)}`, { method: "DELETE" })
      );
    },

    // ---- Remote files tabs (SSH/SFTP), keyed by the tab's own id ----
    sshConfig(): Promise<SshConfigInfo> {
      return request("/api/remote/ssh-config");
    },
    // The connections saved for the sidebar's Files tab (no secrets); each change answers with the list.
    savedConnections(): Promise<RemoteConnection[]> {
      return request("/api/remote/connections");
    },
    saveConnection(connection: RemoteConnection): Promise<RemoteConnection[]> {
      return request("/api/remote/connections", { method: "POST", body: JSON.stringify(connection) });
    },
    deleteSavedConnection(id: string): Promise<RemoteConnection[]> {
      return request(`/api/remote/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    remoteConnect(
      tab: string,
      body: { connection: RemoteConnection; password?: string; passphrase?: string; trustFingerprint?: string }
    ): Promise<RemoteConnectResult> {
      return request(`/api/remote/${tab}/connect`, { method: "POST", body: JSON.stringify(body) });
    },
    remoteStatus(tab: string): Promise<RemoteStatus> {
      return request(`/api/remote/${tab}`);
    },
    remoteDisconnect(tab: string): Promise<void> {
      return request(`/api/remote/${tab}`, { method: "DELETE" });
    },
    remoteList(tab: string, path?: string): Promise<RemoteListing> {
      const q = path ? `?path=${encodeURIComponent(path)}` : "";
      return request(`/api/remote/${tab}/list${q}`);
    },
    async remoteFileText(tab: string, path: string): Promise<string> {
      const res = await fetch(remoteFileUrl(tab, path));
      if (!res.ok) throw new ApiError(res.status, res.statusText);
      return res.text();
    },
    remoteWrite(tab: string, path: string, content: string): Promise<void> {
      return request(`/api/remote/${tab}/write`, { method: "POST", body: JSON.stringify({ path, content }) });
    },
    remoteMkdir(tab: string, path: string): Promise<{ path: string }> {
      return request(`/api/remote/${tab}/mkdir`, { method: "POST", body: JSON.stringify({ path }) });
    },
    remoteNewFile(tab: string, path: string): Promise<{ path: string }> {
      return request(`/api/remote/${tab}/new-file`, { method: "POST", body: JSON.stringify({ path }) });
    },
    remoteRename(tab: string, path: string, newName: string): Promise<{ path: string }> {
      return request(`/api/remote/${tab}/rename`, { method: "POST", body: JSON.stringify({ path, newName }) });
    },
    remoteDelete(tab: string, path: string): Promise<void> {
      return request(`/api/remote/${tab}/delete`, { method: "POST", body: JSON.stringify({ path }) });
    },
    async remoteUpload(tab: string, folder: string, files: File[]): Promise<{ paths: string[] }> {
      const form = new FormData();
      form.append("path", folder);
      for (const f of files) form.append("files", f);
      return multipart(`/api/remote/${tab}/upload`, form);
    },
    // Claude's own data for a folder on this machine: its memory, read to offer it to another machine.
    claudeMemory(dir: string): Promise<ClaudeMemoryListing> {
      return request(`/api/claude/memory?dir=${encodeURIComponent(dir)}`);
    },
    // Merge memory from `fromDir` on node `node` (null: this one) into `toDir` here. A file already here with
    // other text is replaced only when named in `replace`.
    importClaudeMemory(node: string | null, fromDir: string, toDir: string, names: string[], replace: string[]): Promise<ClaudeMemoryImport> {
      return request("/api/claude/memory/import", {
        method: "POST",
        body: JSON.stringify({ node, fromDir, toDir, names, replace }),
      });
    },
    // Copy conversation `conversationId` from node `node` (null: this one) under `toDir`'s data here, so a
    // session started here can resume it. `written` is false when a copy as long was already here.
    importConversation(node: string | null, conversationId: string, toDir: string): Promise<{ written: boolean }> {
      return request("/api/claude/conversations/import", {
        method: "POST",
        body: JSON.stringify({ node, conversationId, toDir }),
      });
    },
    /** Copy or move between any two panels — see the server's FileTransfer. */
    transfer(from: TransferSide, paths: string[], to: TransferSide, folder: string, move: boolean): Promise<TransferResult> {
      return request("/api/transfer", { method: "POST", body: JSON.stringify({ from, paths, to, folder, move }) });
    },
  };
}

export type Api = ReturnType<typeof createApi>;

/** This node's API — the one the page was loaded from. */
export const api = createApi("");

const peers = new Map<string, Api>();

/** The API of node `nodeId`, through this one; this node's own for null/undefined. */
export function apiFor(nodeId: string | null | undefined): Api {
  if (!nodeId) return api;
  let client = peers.get(nodeId);
  if (!client) peers.set(nodeId, (client = createApi(`/n/${encodeURIComponent(nodeId)}`)));
  return client;
}

/**
 * WebSocket URL for the live session-list stream (`/hub/events`). Pushes `{ sessions, busy }`
 * whenever the server state changes, replacing the list + activity polls. The token rides in the
 * query string because a WS handshake can't set an Authorization header.
 */
export function sessionsStreamUrl(): string {
  return socketUrlAt("/hub/events");
}

/** A WebSocket URL for a path on this origin, with the token in the query. */
function socketUrlAt(path: string): string {
  const token = getToken() ?? "";
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const q = token ? `?access_token=${encodeURIComponent(token)}` : "";
  return `${proto}://${location.host}${path}${q}`;
}

/**
 * Frame URL for a ticketed HTML preview. The path segments are what matter: the browser resolves the
 * page's relative assets against them, and each one comes back to the same endpoint. `rev` only ever
 * rides in the query — where relative resolution ignores it — and exists to make the frame reload
 * when the file changes on disk, which a stable `src` otherwise wouldn't.
 *
 * No token: the ticket is the credential, and the frame's opaque origin couldn't present one anyway.
 */
export function previewFrameUrl(ticket: string, name: string, rev: string | number = ""): string {
  return previewFrameUrlAt(ticket, name, rev);
}

function previewFrameUrlAt(ticket: string, name: string, rev: string | number = ""): string {
  const path = name.split("/").map(encodeURIComponent).join("/");
  return `/api/preview/${ticket}/${path}${rev === "" ? "" : `?rev=${encodeURIComponent(rev)}`}`;
}

/** URL for a general server file's raw bytes (absolute path); token in the query so it works in <img>/<a>. */
export function serverFileUrl(path: string, download = false): string {
  return serverFileUrlAt(path, download);
}

function serverFileUrlAt(path: string, download = false): string {
  const token = getToken() ?? "";
  const params = new URLSearchParams({ path });
  if (download) params.set("download", "true");
  if (token) params.set("access_token", token);
  return `/api/fs/file?${params.toString()}`;
}

/**
 * URL for a session file's raw bytes; token is passed in the query so it works in <img>/<a>.
 * `dir` reads the file from another root of the session — a worktree of the same repo, or one of
 * its linked folders — instead of the session's own working dir.
 */
export function sessionFileUrl(id: string, path: string, download = false, dir?: string): string {
  return sessionFileUrlAt(id, path, download, dir);
}

function sessionFileUrlAt(id: string, path: string, download = false, dir?: string): string {
  const token = getToken() ?? "";
  const params = new URLSearchParams({ path });
  if (download) params.set("download", "true");
  if (dir) params.set("dir", dir);
  if (token) params.set("access_token", token);
  return `/api/sessions/${id}/fs/raw?${params.toString()}`;
}

/** URL for a remote tab's file bytes; token in the query so it works in <img>/<a>, like serverFileUrl. */
export function remoteFileUrl(tab: string, path: string, download = false): string {
  return remoteFileUrlAt(tab, path, download);
}

function remoteFileUrlAt(tab: string, path: string, download = false): string {
  const token = getToken() ?? "";
  const params = new URLSearchParams({ path });
  if (download) params.set("download", "true");
  if (token) params.set("access_token", token);
  return `/api/remote/${tab}/file?${params.toString()}`;
}

/** POST a multipart form with the token, the way the upload calls do. */
async function multipartAt<T>(path: string, form: FormData): Promise<T> {
  const headers = new Headers();
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const res = await fetch(path, { method: "POST", body: form, headers });
  if (res.status === 401) {
    dropToken(token);
    throw new ApiError(401, "unauthorized");
  }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error ?? msg; } catch { /* ignore */ }
    throw new ApiError(res.status, msg);
  }
  return res.json();
}

export { ApiError };
