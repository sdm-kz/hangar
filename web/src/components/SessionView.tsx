import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  FileEntry,
  GitStatus,
  Project,
  SessionInfo,
  SessionLink,
  SessionPull,
  ShellInfo,
  WidgetInstance,
  WidgetTypeInfo,
} from "@/types";
import { useConfirm } from "@/components/ui/confirm";
import { patchUrlState, readUrlState, type TabName } from "@/lib/urlState";
import {
  flushSessionUi,
  loadSessionUi,
  noteSessionUiRev,
  saveSessionUi,
  subscribeSessionUi,
  syncSessionUi,
} from "@/lib/sessionUi";
import { chatViewOf, localChatView, setChatView } from "@/lib/chatView";
import { onOpenChatMarks } from "@/lib/chatMarks";
import { EXPLORER_GUARD, fileEntryFromPath, useFileTabs, type FileTabs } from "@/lib/useFileTabs";
import { linkTabLabel, MAX_LINKS, useSessionLinks } from "@/lib/sessionLinks";
import { parsePullKey, pullKey, useSessionPulls } from "@/lib/sessionPulls";
import { repoShortName } from "@/lib/sessionRepos";
import { connectionTarget, MAX_REMOTES, remoteTabLabel, useSessionRemotes } from "@/lib/sessionRemotes";
import { MAX_WIDGETS, sameInstance, useSessionWidgets, useWidgetFeeds, useWidgetTypes } from "@/lib/sessionWidgets";
import { widgetIcon } from "@/lib/widgetIcons";
import { loadChatDraft, saveChatDraft } from "@/lib/chatDraft";
import { clearFileClip, getFileClip } from "@/lib/fileClipboard";
import { useShells } from "@/lib/useShells";
import {
  activateRef,
  applyPreset,
  CLAUDE,
  FILES,
  fileRef,
  findGroup,
  groupOf,
  groupsOf,
  linkRef,
  moveRef,
  NOTES,
  paneArg,
  paneKind,
  placeRef,
  pullRef,
  reconcile,
  remoteRef,
  revealRef,
  shellRef,
  singleLayout,
  widgetRef,
  splitGroup,
  splitLayout,
  type PaneGroup,
  type PaneKind,
  type PaneLayout,
  type PaneRef,
} from "@/lib/layout";
import { useSessionLayout, visibleRefs } from "@/lib/useSessionLayout";
import { fileKind } from "@/lib/fileKind";
import { STATUS_COLOR } from "@/lib/gitStatusColor";
import { BranchBadge } from "./BranchBadge";
import { FileBrowser, type FileBrowserHandle } from "./FileBrowser";
import { LinkDialog } from "./LinkDialog";
import { LinkIcon } from "./LinkIcon";
import { PullRequestView } from "./PullRequestView";
import { PullPicker } from "./PullTabStrip";
import { shellIcon, shellTabLabel } from "./ShellTabStrip";
import type { ShellFocus } from "./ShellView";
import { WebLinkView } from "./WebLinkView";
import { RemoteFilesView } from "./RemoteFilesView";
import { RemoteConnectDialog } from "./RemoteConnect";
import { TerminalPane, type TerminalPaneHandle } from "./TerminalPane";
import { ChatView } from "./ChatView";
import { ShellRunContext, type RunResult, type RunShell, type ShellRunApi } from "./RunInShell";
import { PostponedPool } from "./PostponedPool";
import { HeadingActivityMark, type Activity } from "./ActivityMark";
import { shellMark, shellMarkLabel, useShownShellsSeen, type ShellActivity } from "@/lib/shellActivity";
import { RenameField } from "./RenameField";
import { Markdown } from "./Markdown";
import { PaneGroups, type DropZone, type PaneTab } from "./PaneGroups";
import { GroupAddMenu } from "./GroupAddMenu";
import { LayoutMenu } from "./LayoutMenu";
import { WidgetDialog } from "./WidgetDialog";
import { WidgetBody, WidgetLabel, WidgetPopover } from "./WidgetPane";
import { NotesEditor } from "./NotesEditor";
import { onOpenSessionNotes, sessionNotesSource, takeNotesRequest, useNotesDoc } from "@/lib/sessionNotes";
import { Button } from "@/components/ui/button";
import { Badge, badgeVariants } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useDismissable } from "@/lib/useDismissable";
import { sessionColor } from "@/lib/sessionColors";
import {
  Box,
  Check,
  Copy,
  File as FileIcon,
  FileText,
  FolderTree,
  GitFork,
  GitPullRequest,
  Image as ImageIcon,
  Info,
  CirclePause,
  CirclePlay,
  Loader2,
  Menu,
  MessageSquare,
  MoreVertical,
  NotebookPen,
  Pencil,
  Play,
  Radio,
  RotateCcw,
  Server,
  Square,
  SquareArrowOutUpRight,
  TerminalSquare,
  Video,
  X,
} from "lucide-react";
import { MobileSessionsProgress, ShowSidebarButton } from "@/components/ShowSidebarButton";
import { writeToClipboard } from "@/lib/clipboard";
import { sessionKey, useApi, useSessionKey } from "@/lib/node";

// Wide enough for groups side by side — the width the app has always switched to its desktop
// layout at. Narrower, the groups fold into a single strip and one of them is drawn.
const WIDE_QUERY = "(min-width: 48rem)";

// A shell opened to run a chat code block in: how long it has to reach its prompt, and how long its
// screen has to hold still for that to count as reached (a prompt like oh-my-posh draws in steps).
const PROMPT_WAIT_MS = 20_000;
const PROMPT_SETTLE_MS = 600;

function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(WIDE_QUERY);
    const on = () => setWide(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return wide;
}

/**
 * The layout for a session that has none saved yet, built from how it was last seen before the pane
 * could be split into groups: the one surface its `view` named, or — for the old Split view — the
 * terminal and the files in two groups, arranged the way that split was.
 */
function legacyLayout(sessionId: string, present: PaneRef[]): PaneLayout {
  const ui = loadSessionUi(sessionId);
  const url = readUrlState();
  // `sessionId` is the session's key (lib/node.tsx), so the URL's session is compared as one too.
  const view: TabName = (sessionKey(url.node, url.session ?? "") === sessionId && url.tab) || ui.view || "terminal";
  // The shells are fetched from the server and are not in `present` yet; a shell the session was
  // showing is kept in the layout until they arrive and say whether it is still there.
  const tabs = view === "shell" && ui.shell && !present.includes(shellRef(ui.shell)) ? [...present, shellRef(ui.shell)] : present;
  if (view === "split") {
    const files = tabs.filter((r) => r === FILES || paneKind(r) === "file");
    const rest = tabs.filter((r) => !files.includes(r));
    const terminal = { tabs: rest, active: CLAUDE };
    const side = { tabs: files, active: FILES };
    let atBottom = false;
    try {
      atBottom = localStorage.getItem("hangar.splitSide") === "bottom";
    } catch {
      /* storage disabled — side by side, as it defaulted to */
    }
    return atBottom ? splitLayout("col", [side, terminal], [0.4, 0.6], 1) : splitLayout("row", [terminal, side], [0.6, 0.4]);
  }
  const active: Record<TabName, PaneRef | null> = {
    terminal: CLAUDE,
    split: CLAUDE,
    files: FILES,
    file: ui.file ? fileRef(ui.file) : FILES,
    shell: ui.shell ? shellRef(ui.shell) : CLAUDE,
    link: ui.link ? linkRef(ui.link) : CLAUDE,
    pull: ui.pull ? pullRef(String(ui.pull)) : CLAUDE,
  };
  return singleLayout(tabs, active[view] ?? CLAUDE);
}

/**
 * Show a file that has just been opened, in the group it was meant for. A group whose explorer is
 * showing keeps it: the explorer previews the file beside its tree, which is what opening one from
 * the tree has always done.
 */
function revealFileIn(l: PaneLayout, ref: PaneRef, target: string): PaneLayout {
  let g = groupOf(l, ref);
  if (!g) return l;
  if (g.id !== target && findGroup(l, target)) {
    l = placeRef(l, ref, target);
    g = groupOf(l, ref)!;
  }
  return g.active === FILES ? l : activateRef(l, ref);
}

// Compact process uptime, e.g. "45s", "5m 12s", "2h 8m", "1d 3h".
function formatUptime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
}

// Convert an absolute path (from a terminal file-link) into one relative to the session's working
// directory, using forward slashes (the shape FileBrowser uses). Returns null if it's outside the
// working directory — the per-session browser can only show files under it.
function toWorkingDirRelative(workingDir: string, abs: string): string | null {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const a = norm(abs);
  const wd = norm(workingDir);
  if (a.toLowerCase() === wd.toLowerCase()) return "";
  return a.toLowerCase().startsWith(wd.toLowerCase() + "/") ? a.slice(wd.length + 1) : null;
}

/**
 * What fills the terminal's place in a closed session: no process, no socket, and one button that
 * brings both back. The rest of the session — its files, its diff, its reviews, and a fresh shell in
 * the folder it worked in — is reachable from the tabs above without any of that, which is the whole
 * point of being able to open a closed session at all; this says so, so the missing terminal reads as
 * a state and not a fault. Not its old shell tabs, though: those went with the process it was stopped
 * with, so this says what is there rather than promising the session back whole.
 */
function ClosedTerminal({
  session,
  notes,
  onReopen,
  onReopenWithOptions,
  onEditNotes,
}: {
  session: SessionInfo;
  /** The session's notes as they stand: where the work was left is the first thing worth seeing here. */
  notes: string;
  onReopen: () => void;
  onReopenWithOptions?: () => void;
  onEditNotes: () => void;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 overflow-auto p-6 text-center">
      <div className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <TerminalSquare className="size-6" />
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium">This session is closed</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          Nothing is running in{" "}
          <span className="font-mono">{session.workingDirectory}</span>. Its files and git history are
          in the tabs above, and a shell still opens in that folder — reopen the session to get the
          terminal back.
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button onClick={onReopen} className="gap-2">
          <Play className="size-4" />
          Reopen session
        </Button>
        {/* The same relaunch, through the create dialog: the model, the permission mode and the
            prompt are all adjustable there before anything starts. Second, and quieter, because
            most reopens want the session back exactly as it was. */}
        {onReopenWithOptions && (
          <Button variant="outline" onClick={onReopenWithOptions} className="gap-2">
            <Pencil className="size-4" />
            Reopen with options…
          </Button>
        )}
      </div>
      <p className="text-[11px] text-muted-foreground">
        Resumes{" "}
        {session.resumeExact ? (
          <>
            this exact conversation (<span className="font-mono">--resume</span>)
          </>
        ) : (
          <>
            the folder&rsquo;s most recent conversation (<span className="font-mono">--continue</span>)
          </>
        )}
      </p>
      {/* The notes, still editable while nothing runs: where the work was left, read before deciding
          whether to pick it up again. */}
      {notes.trim() ? (
        <div className="w-full max-w-md rounded-md border text-left">
          <div className="flex h-8 items-center gap-1.5 border-b px-3 text-xs font-medium">
            <NotebookPen className="size-3.5 text-muted-foreground" />
            Notes
            <button
              type="button"
              onClick={onEditNotes}
              className="ml-auto rounded px-1.5 py-0.5 font-normal text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              Edit
            </button>
          </div>
          <div className="prose prose-sm max-h-64 max-w-none overflow-auto break-words px-3 py-2 dark:prose-invert prose-pre:bg-muted prose-pre:text-foreground">
            <Markdown text={notes} />
          </div>
        </div>
      ) : (
        <Button variant="ghost" size="sm" onClick={onEditNotes} className="gap-1.5 text-muted-foreground">
          <NotebookPen className="size-4" />
          Add notes
        </Button>
      )}
    </div>
  );
}

/**
 * The header's way to the session's notes: an outline when there are none, filled and dotted when there
 * are, their first lines in the tooltip.
 */
function NotesButton({ has, preview, onClick }: { has: boolean; preview: string | null; onClick: () => void }) {
  const title = has && preview ? `Notes (Alt+M)\n\n${preview}` : has ? "Notes (Alt+M)" : "Add notes to this session (Alt+M)";
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={has ? "Notes" : "Add notes"}
      className={cn(
        "relative grid size-7 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground",
        has ? "text-foreground" : "text-muted-foreground"
      )}
    >
      <NotebookPen className={cn("size-4", has && "fill-amber-400/30")} />
      {has && <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-amber-500" />}
    </button>
  );
}

function StateBadge({ state }: { state: SessionInfo["state"] }) {
  // "running" is the normal case — don't badge it; only surface states that need attention.
  if (state === "Running") return null;
  if (state === "Exited") return <Badge variant="secondary">exited</Badge>;
  if (state === "Restorable") return <Badge variant="outline">closed</Badge>;
  return <Badge variant="destructive">failed</Badge>;
}

export function SessionView({
  session,
  busy,
  activity = null,
  activityLabel,
  onTerminalShown,
  parent,
  shellsRev,
  widgetsRev = 0,
  revealShell,
  onShellRevealed,
  shellActivity,
  shellsSeen,
  onShellSeen,
  onFork,
  onSelectSession,
  onToggleSidebar,
  collapsed,
  onToggleCollapsed,
  onStopped,
  onReopen,
  onReopenWithOptions,
  onRename,
  onTerminalRename,
  onTerminalColor,
  onOpenServerFile,
  onRevealFolder,
  project = null,
  onProjectsChange,
}: {
  session: SessionInfo;
  // Whether Claude is currently working in this session (from the live /hub/events busy set).
  busy?: boolean;
  // This session's activity mark, as its row in the sidebar wears it, and what it says -- drawn on the
  // Terminal tab, so a terminal tucked behind a pull request or a file still says what it is doing.
  activity?: Activity | null;
  activityLabel?: string;
  // Whether Claude's terminal is on screen right now -- the active tab of a group that is showing --
  // reported up so a finished turn only counts as seen once its terminal has actually been looked at.
  onTerminalShown?: (id: string, shown: boolean) => void;
  // The session this one was forked from, when it's still around — null once it's been closed and
  // forgotten, in which case the header falls back to the name recorded at fork time.
  parent?: SessionInfo | null;
  // The server's shell-set revision, pushed on the events hub. When it moves, this session re-reads
  // its own shell tabs — that is how a shell opened (or closed) on another device shows up here.
  shellsRev?: number;
  // The node's widget-type revision, pushed on the events hub: when it moves, the widget types are
  // read again and every open widget of a type just rewritten reloads (lib/sessionWidgets.ts).
  widgetsRev?: number;
  // One of this session's shells to bring forward once its tab exists (picked in the Shells tab).
  revealShell?: ShellFocus | null;
  onShellRevealed?: () => void;
  // What the commands in every session shell are doing (the hub's snapshot), which finished ones this
  // browser has looked at, and how to say it has looked at another.
  shellActivity?: Record<string, ShellActivity> | null;
  shellsSeen?: Record<string, number>;
  onShellSeen?: (id: string, endedAt: number) => void;
  onFork: (s: SessionInfo) => void;
  onSelectSession: (id: string) => void; // used by the "forked from" link to jump to the parent
  onToggleSidebar: () => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** The session was closed and stays in the list — the row it should be replaced with. */
  onStopped: (session: SessionInfo) => void;
  /** Relaunch a closed session, resuming its conversation. Confirmed by the caller. */
  onReopen: () => void;
  /**
   * The same, through the create dialog, so the launch can be adjusted before it starts. Absent for a
   * peer's session until the dialog can launch on another node (plans/multi-node.md phase 5).
   */
  onReopenWithOptions?: () => void;
  onRename: (id: string, name: string) => void;
  // Apply a rename detected in this session's terminal (Claude's /rename confirmation).
  onTerminalRename?: (id: string, name: string) => void;
  // Apply a color detected in this session's terminal (Claude's /color confirmation).
  onTerminalColor?: (id: string, color: string) => void;
  // Open any file on the server in the app's own file viewer -- where a path clicked in the terminal
  // goes when it is outside this session's folder, which its Files panel can't show.
  onOpenServerFile?: (absolutePath: string) => void;
  // Show a folder of the session's machine in the sidebar's Files tab — a widget's, for its Source button.
  onRevealFolder?: (absolutePath: string) => void;
  // The project this session's folder belongs to: its saved SSH connections are offered when a remote
  // files tab is opened, and a new one can be saved there.
  project?: Project | null;
  onProjectsChange?: (projects: Project[]) => void;
}) {
  const api = useApi();
  // What the session's saved UI state and the other per-session stores know it by: the bare id on this
  // node, node:id on a peer (lib/node.tsx).
  const uiKey = useSessionKey(session.id);
  const confirm = useConfirm();
  // Closed: the session is a row and a folder, with no process behind either. Everything reading the
  // folder works as it always did; what needs something to talk to — the terminal, stopping — is
  // out, and the Reopen button stands where the terminal would be.
  const closed = session.state === "Restorable";
  const terminalRef = useRef<TerminalPaneHandle>(null);
  // Whether Claude's tab shows the terminal or the chat read from it: this browser's choice, else the
  // session's own (lib/chatView.ts).
  const [chatFor, setChatFor] = useState(() => ({ id: session.id, on: chatViewOf(uiKey) }));
  const chatMode = chatFor.id === session.id ? chatFor.on : chatViewOf(uiKey);
  const setChatMode = (on: boolean) => {
    setChatView(uiKey, on);
    setChatFor({ id: session.id, on });
    if (!on) requestAnimationFrame(() => terminalRef.current?.focus());
  };
  const chatModeRef = useRef(chatMode);
  chatModeRef.current = chatMode;
  // The counter on the session's row opens its marks: the chat, if this was on the terminal.
  const setChatModeRef = useRef(setChatMode);
  setChatModeRef.current = setChatMode;
  useEffect(
    () =>
      onOpenChatMarks((key) => {
        if (key === uiKey && !chatModeRef.current) setChatModeRef.current(true);
      }),
    [uiKey]
  );
  const claudePaneRef = useRef<HTMLDivElement>(null);
  // The chat's message box, where the postponed pool's buttons sit while the chat is showing.
  const [poolSlot, setPoolSlot] = useState<HTMLElement | null>(null);
  const [stopping, setStopping] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const wide = useWide();
  // The files this session has open. Each is a tab in whichever group of the pane holds it.
  const { fileTabs, closeGuard, settleCloseGuard } = useFileTabs(uiKey);
  const [copiedPath, setCopiedPath] = useState(false);
  const fileBrowserRef = useRef<FileBrowserHandle>(null);
  // Each shell's terminal, so a group taking focus from the keyboard can put the keys into it.
  const shellHandles = useRef(new Map<string, TerminalPaneHandle>());
  // Candidates when a bare filename clicked in the terminal matched more than one file.
  const [filePicker, setFilePicker] = useState<{ name: string; matches: string[] } | null>(null);
  // The session's shell tabs — a real shell in its working folder, beside the Claude terminal. The
  // hook owns the server-side list; this view only decides what to do with it.
  const shells = useShells({
    owner: { sessionId: session.id, workingDirectory: session.workingDirectory },
    shellsRev,
    initialActive: () => loadSessionUi(uiKey).shell ?? null,
    // A click is a choice worth remembering, and the bag is shared, so it follows to every device.
    onActivate: (id) => saveSessionUi(uiKey, { shell: id }),
    onError: (message) =>
      void confirm({
        title: "Could not open a shell",
        description: message,
        confirmLabel: "OK",
        destructive: false,
      }),
  });

  // The web pages pinned to this session — a Jira issue, a PR, a doc — as tabs beside the shells.
  // Unlike the shells there is no process behind them, so they live in the session's UI bag and the
  // hook is the whole of the feature's state.
  const links = useSessionLinks(uiKey);
  // The add/edit dialog: null when closed, `{}` when adding, `{ edit }` when changing one.
  const [linkDialog, setLinkDialog] = useState<{ edit?: SessionLink } | null>(null);

  // The pull requests this session has open as tabs. Like the links they live in the session's UI
  // bag, so a review follows the session to every device; unlike them, what is drawn under the tab
  // is fetched from GitHub each time it is opened.
  const pulls = useSessionPulls(uiKey);

  // Remote files tabs (SSH). Like the links, the list lives in the session's UI bag; the connection
  // behind each one is held by the server, in memory, under the tab's id.
  const remotes = useSessionRemotes(uiKey);
  const [remoteDialog, setRemoteDialog] = useState(false);
  const remoteTarget = useRef<string | null>(null);

  // The session's notes (lib/sessionNotes.ts): read here once, whether their tab is open or not, so the
  // header's button and the closed session's placeholder say what they hold. Whether the tab is open
  // lives in the UI bag, like the links, so it follows the session to the user's other devices.
  const notesSource = useMemo(() => sessionNotesSource(api, session.id, uiKey), [api, session.id, uiKey]);
  const notes = useNotesDoc(notesSource, session.notesRev ?? 0);
  const [notesOpen, setNotesOpenState] = useState(() => !!loadSessionUi(uiKey).notes);
  const setNotesOpen = useCallback(
    (open: boolean) => {
      setNotesOpenState(open);
      saveSessionUi(uiKey, { notes: open });
    },
    [uiKey]
  );
  useEffect(() => {
    setNotesOpenState(!!loadSessionUi(uiKey).notes);
    return subscribeSessionUi(uiKey, () => setNotesOpenState(!!loadSessionUi(uiKey).notes));
  }, [uiKey]);
  const hasNotes = notes.status === "loading" ? !!session.notesRev : notes.text.trim() !== "";
  // A reopen mints a new session id and forgets this one, so notes still waiting for the debounce would be
  // saved against an id that no longer answers: they go first, then the session is reopened.
  const reopen = useCallback(() => void notes.flush().finally(onReopen), [notes.flush, onReopen]);
  const reopenWithOptions = useMemo(
    () => (onReopenWithOptions ? () => void notes.flush().finally(onReopenWithOptions) : undefined),
    [notes.flush, onReopenWithOptions]
  );

  // Widgets (docs/design/widgets.md): the instances open here live in the UI bag like the links; the
  // types they are instances of come from the server, read again whenever one is written anywhere.
  // A tab or a tab-strip button is a tab in the layout; a header widget is a chip above it.
  const widgets = useSessionWidgets(uiKey);
  const widgetTypes = useWidgetTypes(api, session.id, widgetsRev);
  const [widgetDialog, setWidgetDialog] = useState(false);
  const widgetTarget = useRef<string | null>(null);
  // The widget whose popover is open, and what it hangs from (its tab-strip button or header chip).
  const [widgetPop, setWidgetPop] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const closeWidgetPop = useCallback(() => setWidgetPop(null), []);
  // Its anchor gone (the tab closed, the chip's widget moved), the popover goes too — and is not left
  // marked open on whatever takes the anchor's place.
  useEffect(() => {
    if (widgetPop && !widgetPop.anchor.isConnected) setWidgetPop(null);
  });

  // ---- The pane's layout ------------------------------------------------------------------------
  // Every tab the session has, in the order a single group lists them: the two that always exist,
  // then the reviews, the files, the shells and the pages.
  const present = useMemo<PaneRef[]>(
    () => [
      CLAUDE,
      FILES,
      ...(notesOpen ? [NOTES] : []),
      ...pulls.pulls.map((p) => pullRef(pullKey(p))),
      ...fileTabs.tabs.map((t) => fileRef(t.path)),
      ...shells.shells.map((s) => shellRef(s.id)),
      ...links.links.map((l) => linkRef(l.id)),
      ...remotes.remotes.map((r) => remoteRef(r.id)),
      ...widgets.instances.filter((w) => w.placement !== "header").map((w) => widgetRef(w.id)),
    ],
    [notesOpen, pulls.pulls, fileTabs.tabs, shells.shells, links.links, remotes.remotes, widgets.instances]
  );

  const { layout, update, current, seedTick, seeded } = useSessionLayout(uiKey, () =>
    legacyLayout(uiKey, present)
  );
  const groups = groupsOf(layout.root);

  // A shell tab on screen is how its finished command gets seen (see useShownShellsSeen).
  useShownShellsSeen(
    groups
      .map((g) => g.active)
      .filter((ref): ref is PaneRef => !!ref && paneKind(ref) === "shell")
      .map((ref) => paneArg(ref)),
    shellActivity,
    shellsSeen,
    onShellSeen
  );

  // Groups in the order they last had focus: a file opened from the tree or the terminal goes to the
  // group most recently used for reading files.
  const mru = useRef<string[]>([]);
  useEffect(() => {
    mru.current = [layout.active, ...mru.current.filter((id) => id !== layout.active)].slice(0, 8);
  }, [layout.active]);
  const wideRef = useRef(wide);
  wideRef.current = wide;

  /**
   * The group a file being opened should land in: the focused group if it is showing a file, else
   * the one that showed one most recently, else wherever the explorer is. Narrow, only the focused
   * group is on screen, so that is where it goes.
   */
  const fileTarget = useCallback((l: PaneLayout): string => {
    if (!wideRef.current) return l.active;
    const gs = groupsOf(l.root);
    const showsFile = (g?: PaneGroup) => !!g?.active && paneKind(g.active) === "file";
    const focused = gs.find((g) => g.id === l.active);
    if (focused && showsFile(focused)) return focused.id;
    for (const id of mru.current) {
      const g = gs.find((x) => x.id === id);
      if (g && showsFile(g)) return g.id;
    }
    return gs.find(showsFile)?.id ?? groupOf(l, FILES)?.id ?? l.active;
  }, []);

  // A tab about to be created from a group's "+" (a shell, a page, a review) lands in that group and
  // is shown there — or, asked for `beside`, in a new group split off that group's right edge. Anything
  // that appears without one (another device opened it) goes to the focused group, behind whatever it
  // is showing.
  // `show` false places it there without showing it: a widget's tab-strip button is a tab that is never on show.
  const pending = useRef<{ kind: PaneKind; group: string; beside?: boolean; show?: boolean; at: number } | null>(null);
  const expect = useCallback((kind: PaneKind, group: string, beside?: boolean, show = true) => {
    pending.current = { kind, group, beside, show, at: Date.now() };
  }, []);
  // A file just opened from the tree or the terminal, to be shown once its tab exists.
  // Stamped, so one whose open was cancelled at a save prompt cannot fire on a later, unrelated open.
  const pendingReveal = useRef<{ ref: PaneRef; target: string; at: number } | null>(null);
  // The active file, where the placement below can read it: a file tab that arrives already active
  // was opened by something that meant it to be seen — the self-open API, another device.
  const activePathRef = useRef(fileTabs.activePath);
  activePathRef.current = fileTabs.activePath;
  // The same, for a review: one that arrives already active was opened to be looked at.
  const activePullRef = useRef(pulls.activeKey);
  activePullRef.current = pulls.activeKey;
  // And for a widget: the one last opened (from the dialog, or by the session through the self API).
  const shownWidgetRef = useRef(widgets.shown);
  shownWidgetRef.current = widgets.shown;
  const widgetsRef = useRef(widgets.instances);
  widgetsRef.current = widgets.instances;
  // Asked for again (the self API opening one already open): bring its tab forward. A widget that is
  // new is placed and shown by the reconcile above instead, when its tab first appears; the first value
  // seen is the one the session was opened with, which asks for nothing.
  const seenShownAt = useRef(widgets.shownAt);
  useEffect(() => {
    if (widgets.shownAt === seenShownAt.current) return;
    seenShownAt.current = widgets.shownAt;
    const w = widgets.instances.find((x) => x.id === widgets.shown);
    if (w?.placement === "tab" && groupOf(current(), widgetRef(w.id))) update((l) => revealRef(l, widgetRef(w.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [widgets.shownAt]);

  // Keep the layout in step with the tabs: place what appeared, drop what went away.
  const presentKey = present.join("\n");
  useEffect(() => {
    update((l) => {
      // Split off only once the tab exists: a launch that fails leaves no empty group behind.
      let beside = null as { ref: PaneRef; group: string } | null;
      let next = reconcile(
        l,
        present,
        (kind) => kind !== "shell" || shells.loaded,
        (cur, ref) => {
          const p = pending.current;
          if (p && p.kind === paneKind(ref) && Date.now() - p.at < 15_000 && findGroup(cur, p.group)) {
            pending.current = null;
            if (p.beside) beside = { ref, group: p.group };
            // One on its way to a group of its own passes through this one unshown: shown here first,
            // it would leave this group on its neighbour (often Files) when it moved on, not on what
            // was showing before.
            return { group: p.group, activate: !p.beside && p.show !== false };
          }
          if (paneKind(ref) === "file") {
            const group = fileTarget(cur);
            // Shown, unless the explorer is showing there: it previews the active file already.
            const activate = paneArg(ref) === activePathRef.current && findGroup(cur, group)?.active !== FILES;
            return { group, activate };
          }
          if (paneKind(ref) === "pull" && paneArg(ref) === activePullRef.current) {
            // Where reviews are being read, if one is on screen; else where files are.
            const showsPull = (g?: PaneGroup) => !!g?.active && paneKind(g.active) === "pull";
            const gs = groupsOf(cur.root);
            const focused = gs.find((g) => g.id === cur.active);
            const group = (showsPull(focused) ? focused : gs.find(showsPull))?.id ?? fileTarget(cur);
            return { group, activate: true };
          }
          // A widget tab opened to be looked at (the self API names it as the one shown): in the
          // focused group, in front. A tab-strip button is never shown, only placed.
          if (paneKind(ref) === "widget" && paneArg(ref) === shownWidgetRef.current) {
            const w = widgetsRef.current.find((x) => x.id === paneArg(ref));
            return { group: cur.active, activate: w?.placement === "tab" };
          }
          return { group: cur.active, activate: false };
        }
      );
      if (beside && groupOf(next, beside.ref)) next = splitGroup(next, beside.group, "right", beside.ref);
      const r = pendingReveal.current;
      if (r && Date.now() - r.at > 10_000) pendingReveal.current = null;
      else if (r && groupOf(next, r.ref)) {
        pendingReveal.current = null;
        next = revealFileIn(next, r.ref, r.target);
      }
      return next;
      // Not saved until the server's copy has been seen: a first look from a new device would
      // otherwise write its own guess over the arrangement another device left.
    }, seeded());
    // `present` is read through its key: a new array holding the same tabs is not a change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presentKey, shells.loaded, seedTick, update, fileTarget, seeded]);

  // What is on screen, and what has been at least once. Pages and reviews stay mounted behind the
  // other tabs after their first showing (a frame keeps its place, a review its folds), and so does
  // the explorer. A file preview is only mounted while it shows.
  const visible = useMemo(() => new Set(visibleRefs(layout, wide)), [layout, wide]);
  const terminalShown = visible.has(CLAUDE);
  const onTerminalShownRef = useRef(onTerminalShown);
  onTerminalShownRef.current = onTerminalShown;
  useEffect(() => {
    onTerminalShownRef.current?.(session.id, terminalShown);
  }, [session.id, terminalShown]);
  // Gone with the view: whatever replaces it reports for itself.
  useEffect(() => () => onTerminalShownRef.current?.(session.id, false), [session.id]);
  const [everShown, setEverShown] = useState<ReadonlySet<PaneRef>>(() => new Set());
  useEffect(() => {
    setEverShown((prev) => {
      const add = [...visible].filter((r) => !prev.has(r));
      return add.length ? new Set([...prev, ...add]) : prev;
    });
  }, [visible]);
  const kept = (r: PaneRef) => visible.has(r) || everShown.has(r);

  // Every open widget's data. A tab polls only while it is on screen; a tab-strip button and a header
  // chip always show their badge, so they poll while this session is open.
  const widgetFeeds = useWidgetFeeds(api, session.id, widgets.instances, widgetTypes.byName, (w) =>
    w.placement === "tab" ? visible.has(widgetRef(w.id)) : true
  );
  // Text for the message box — a widget's, or a comment on a file's text: added to what is there, and the
  // chat brought up to show it.
  const textToChat = useCallback(
    (text: string) => {
      const draft = loadChatDraft(uiKey);
      saveChatDraft(uiKey, { ...draft, text: draft.text.trim() ? `${draft.text.trimEnd()}

${text}` : text });
      setChatModeRef.current(true);
      setWidgetPop(null);
      update((l) => revealRef(l, CLAUDE));
      requestAnimationFrame(() =>
        claudePaneRef.current?.querySelector<HTMLTextAreaElement>("[data-chat-composer]")?.focus()
      );
    },
    [uiKey, update]
  );
  // A widget's files: its folder shown in the Files tab, and widget.json opened in the file viewer —
  // the viewer any server path opens in, so a widget is read (and edited) like any other file there.
  const openWidgetSource = (folder: string) => {
    setWidgetPop(null);
    const sep = folder.includes("\\") ? "\\" : "/";
    onRevealFolder?.(folder);
    onOpenServerFile?.(`${folder.replace(/[\\/]+$/, "")}${sep}widget.json`);
  };
  const widgetBody = (id: string) => {
    const w = widgets.instances.find((x) => x.id === id);
    if (!w) return null;
    const type = widgetTypes.byName.get(w.type.toLowerCase());
    return widgetBodyOf(w, type);
  };
  const widgetBodyOf = (w: WidgetInstance, type: WidgetTypeInfo | undefined) => {
    return {
      sessionId: session.id,
      instance: w,
      type,
      feed: widgetFeeds.state(w.id),
      inProject: !!project,
      onRefresh: () => widgetFeeds.refresh(w.id),
      onToChat: textToChat,
      onSecretsSaved: () => {
        widgetTypes.reload();
        void widgetFeeds.refresh(w.id);
      },
      onSource: type?.folder ? () => openWidgetSource(type.folder!) : undefined,
    };
  };

  // The explorer drops its own preview while a file is showing in another group beside it: the
  // files it opens go there, the way an IDE's explorer sits beside its editors.
  const explorerGroup = groupOf(layout, FILES)?.id;
  // Not while its own preview holds edits, though — dropping the preview would drop them.
  const explorerTreeOnly =
    wide &&
    !fileTabs.dirty.has(EXPLORER_GUARD) &&
    [...visible].some((r) => paneKind(r) === "file" && groupOf(layout, r)?.id !== explorerGroup);

  // The focused group's tab. A shell there owns what is pasted (see TerminalPane's imagePaste).
  const focusedRef = findGroup(layout, layout.active)?.active ?? null;

  /** Open a file (from the tree, a terminal link, the picker) and show it where files are read. */
  const openFile = useCallback(
    async (f: FileEntry, pin: boolean) => {
      const ref = fileRef(f.path);
      const l0 = current();
      const target = groupOf(l0, ref)?.id ?? fileTarget(l0);
      const existed = fileTabs.tabs.some((t) => t.path === f.path);
      await fileTabs.open(f, pin);
      if (existed) update((l) => revealFileIn(l, ref, target));
      else pendingReveal.current = { ref, target, at: Date.now() };
    },
    [current, fileTarget, fileTabs, update]
  );
  // The tab api the file browsers get: the same, except that opening a file also shows it.
  const paneTabs = useMemo<FileTabs>(() => ({ ...fileTabs, open: openFile }), [fileTabs, openFile]);

  const copyPath = useCallback(async () => {
    await writeToClipboard(session.workingDirectory);
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 1500);
  }, [session.workingDirectory]);

  // Open a working-tree-relative file. With the explorer mounted, reveal it there: that also expands
  // the tree down to it, and opens it the way a click in the tree does. Otherwise open the tab
  // directly; the saved `file` is written first so the tree expands to it when the explorer mounts.
  const openInFiles = useCallback(
    (rel: string) => {
      if (fileBrowserRef.current) {
        fileBrowserRef.current.revealFile(rel);
        return;
      }
      saveSessionUi(uiKey, { file: rel });
      void openFile(fileEntryFromPath(rel), false);
    },
    [session.id, openFile]
  );

  // A full file path clicked in the terminal: under the working directory it opens in this session's
  // Files panel, as a tab beside the terminal. Anywhere else -- another drive, a OneDrive folder, a
  // sibling repo -- the panel can't show it, so it opens in the app's own file viewer instead, the one
  // a file picked in the sidebar's Files tab opens in; closing that comes back here.
  const onTerminalOpenFile = useCallback(
    (absolutePath: string) => {
      const rel = toWorkingDirRelative(session.workingDirectory, absolutePath);
      if (rel) openInFiles(rel);
      else onOpenServerFile?.(absolutePath);
    },
    [session.workingDirectory, openInFiles, onOpenServerFile]
  );

  // A bare filename clicked in the terminal: search the working directory. Open the single hit, or
  // offer a picker when several match. A build's copies (bin/, dist/) count only when there is no other.
  const onTerminalFindFile = useCallback(
    async (name: string) => {
      try {
        const res = await api.searchSessionFiles(session.id, name);
        const files = res.entries.filter((e) => !e.isDir);
        const exact = files.filter((e) => e.name === name);
        const named = exact.length ? exact : files;
        const own = named.filter((e) => !e.output);
        const list = (own.length ? own : named).map((e) => e.path);
        if (list.length === 0) return;
        if (list.length === 1) openInFiles(list[0]);
        else setFilePicker({ name, matches: list });
      } catch {
        /* ignore — search is best-effort */
      }
    },
    [session.id, openInFiles]
  );

  // `?tab=` named the one surface the pane showed; with groups there is no such thing. It is read
  // once, for a session with no layout yet (see legacyLayout), and cleared so it is not carried on.
  useEffect(() => patchUrlState({ tab: undefined }), []);

  // Leaving the session (this view is keyed by it) hands over whatever this browser still owes the
  // server, so the next device sees it.
  useEffect(() => () => flushSessionUi(uiKey), [session.id]);

  // The saved state lives on the server, so opening a session fetches it: this device may never have
  // seen the session, or may have last seen it before another one moved things around.
  useEffect(() => {
    void syncSessionUi(uiKey, true);
  }, [session.id]);

  // A revision on the session list higher than the one this browser holds means another browser
  // wrote — re-fetch (the tabs follow through their hooks' own subscriptions).
  useEffect(() => {
    noteSessionUiRev(uiKey, session.uiRev);
  }, [session.id, session.uiRev]);

  // Which shell the saved state names is handled by useShells, which reconciles the remembered id
  // against what the server actually has. `restore`, not `activate`: adopting a value that came FROM
  // the bag must not write it back.
  useEffect(
    () =>
      subscribeSessionUi(uiKey, (seed) => {
        if (!seed) return;
        const ui = loadSessionUi(uiKey);
        if (ui.shell) shells.restore(ui.shell);
        // The session's view, for a browser with no choice of its own — this one reopened, or never
        // opened here. A choice made before the session kept one is handed over to it.
        const own = localChatView(uiKey);
        if (own === null) setChatFor({ id: session.id, on: ui.chat ?? false });
        else if (ui.chat === undefined) saveSessionUi(uiKey, { chat: own });
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session.id]
  );

  // ---- Tab actions ------------------------------------------------------------------------------

  /** A tab clicked: show it in its group, focus the group, and tell the tab's own hook. */
  const activateTab = useCallback(
    async (ref: PaneRef) => {
      update((l) => revealRef(l, ref));
      const arg = paneArg(ref);
      const kind = paneKind(ref);
      if (kind === "file") void fileTabs.activate(arg);
      else if (kind === "shell") shells.activate(arg);
      else if (kind === "link") links.activate(arg);
      else if (kind === "pull") pulls.activate(arg);
    },
    // The hooks' callbacks are stable; the handles themselves are fresh objects every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [update, fileTabs.activate, shells.activate, links.activate, pulls.activate]
  );

  // A shell picked in the Shells tab: shown, as a click on its tab would, once the layout has placed
  // it — on a fresh view that is a beat after the shell list arrives. Once per request, so a later
  // click elsewhere is not dragged back to it.
  const revealed = useRef<ShellFocus | null>(null);
  const onShellRevealedRef = useRef(onShellRevealed);
  onShellRevealedRef.current = onShellRevealed;
  useEffect(() => {
    if (!revealShell || revealed.current === revealShell) return;
    const ref = shellRef(revealShell.id);
    if (!groupOf(layout, ref)) return;
    revealed.current = revealShell;
    void activateTab(ref);
    onShellRevealedRef.current?.();
  }, [revealShell, layout, activateTab]);

  const closeTab = useCallback(
    (ref: PaneRef) => {
      const arg = paneArg(ref);
      const kind = paneKind(ref);
      if (kind === "file") void fileTabs.close(arg);
      else if (kind === "notes") {
        // Closing the tab keeps the notes: it only puts them away, saving what was still waiting.
        void notes.flush();
        setNotesOpen(false);
      } else if (kind === "shell") void shells.close(arg);
      else if (kind === "link") links.remove(arg);
      else if (kind === "pull") pulls.close(arg);
      else if (kind === "widget") widgets.remove(arg);
      else if (kind === "remote") {
        // Closing the tab ends the connection: the server forgets it, password and all — and
        // anything copied in it, which nothing could paste any more.
        remotes.remove(arg);
        const clip = getFileClip();
        if (clip?.source.kind === "remote" && clip.source.tab === arg) clearFileClip();
        void api.remoteDisconnect(arg).catch(() => {});
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fileTabs.close, shells.close, links.remove, pulls.close, remotes.remove, widgets.remove, notes.flush, setNotesOpen]
  );

  /**
   * Show the notes: their tab brought forward where it is, or opened in the focused group — in front,
   * with the editor focused, as the header's button and Alt+M both want.
   */
  const openNotes = useCallback(() => {
    const l = current();
    if (groupOf(l, NOTES)) update((x) => revealRef(x, NOTES));
    else {
      expect("notes", l.active);
      setNotesOpen(true);
    }
    // Once the tab is drawn: the editor is not there to focus before.
    window.setTimeout(() => {
      document.querySelector<HTMLTextAreaElement>("[data-notes-pane] textarea")?.focus();
    }, 50);
  }, [current, update, expect, setNotesOpen]);

  // Alt+M (⌥M): the session's notes ("memo"), from anywhere in the session, the terminal included. By
  // the key's place, so a layout that types something else there (or ⌥M's µ on a Mac) has it too.
  const openNotesRef = useRef(openNotes);
  openNotesRef.current = openNotes;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "KeyM" || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      e.stopPropagation();
      openNotesRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  /** A tab dropped on a group: its middle to move there, an edge to split it off beside it. */
  const dropTab = useCallback(
    (ref: PaneRef, groupId: string, zone: DropZone, index?: number) => {
      if (zone === "center") {
        update((l) => moveRef(l, ref, groupId, index));
        return;
      }
      // A group's only tab split off its own edge: there is nothing to leave behind, so what opens
      // beside it is an empty group, waiting for something to be dropped or opened in it.
      const g = findGroup(current(), groupId);
      const alone = !!g && g.tabs.length === 1 && g.tabs[0] === ref;
      update((l) => splitGroup(l, groupId, zone, alone ? null : ref));
    },
    [update, current]
  );

  const focusContent = useCallback((ref: PaneRef) => {
    // After the group is drawn: the keys go nowhere while it is still hidden.
    requestAnimationFrame(() => {
      // In chat mode the terminal is under the chat: focusing it would send what is typed next, unseen.
      if (ref === CLAUDE && chatModeRef.current)
        claudePaneRef.current?.querySelector<HTMLTextAreaElement>("[data-chat-composer]")?.focus();
      else if (ref === CLAUDE) terminalRef.current?.focus();
      else if (paneKind(ref) === "shell") shellHandles.current.get(paneArg(ref))?.focus();
    });
  }, []);

  // Ctrl+`: Claude's tab between the chat and the terminal, the way VS Code's shows and hides its
  // terminal. From another tab it first brings Claude's back, as it was left; a second press flips it.
  // Ctrl on a Mac too, where ⌘` is the system's next-window key. By the key's place, not its
  // character, so a layout that types ё there has it as well. From anywhere, the terminal included —
  // caught before xterm, which would send a NUL for it — and a text box, where it types nothing.
  const chatKey = useRef({ current, activateTab, focusContent, wide });
  chatKey.current = { current, activateTab, focusContent, wide };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Backquote" || !e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      e.stopPropagation();
      const { current: layout, activateTab: activate, focusContent: focus, wide: w } = chatKey.current;
      const l = layout();
      const g = groupOf(l, CLAUDE);
      const showing = !!g && g.active === CLAUDE && (w ? !l.max || l.max === g.id : l.active === g.id);
      void activate(CLAUDE);
      if (showing) setChatModeRef.current(!chatModeRef.current);
      focus(CLAUDE);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // The notes' mark on the session's row asked for them: now, or as this view comes up for it.
  useEffect(() => {
    if (takeNotesRequest(uiKey)) openNotesRef.current();
    return onOpenSessionNotes((key) => {
      if (key === uiKey && takeNotesRequest(key)) openNotesRef.current();
    });
  }, [uiKey]);

  // Opening from a group's "+": the new tab is expected there, or in a new group on its right.
  const openShell = useCallback(
    (shell: string, group: string, beside?: boolean) => {
      expect("shell", group, beside);
      void shells.open(shell);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [expect, shells.open]
  );

  // ---- Running a chat code block in a shell (see RunInShell) ------------------------------------
  // The shell a plain Run goes to: the one last run in, until it closes; else the one last picked.
  const [lastRun, setLastRun] = useState<string | null>(null);
  // Read by the callbacks below, which outlive the render that made them while a new shell starts.
  const runState = useRef({ shellActivity, wide });
  runState.current = { shellActivity, wide };

  const runShellOf = useCallback((sh: ShellInfo): RunShell => {
    const a = runState.current.shellActivity?.[sh.id];
    return {
      id: sh.id,
      label: shellTabLabel(sh),
      kind: sh.kind,
      busy: !!a?.running && !a.waiting,
    };
  }, []);

  /** Type the text into the shell, then bring its tab forward if that keeps the chat on screen too. */
  const pasteInShell = useCallback(
    (sh: ShellInfo, text: string, enter: boolean): RunResult => {
      const shell = runShellOf(sh);
      const handle = shellHandles.current.get(sh.id);
      if (!handle?.isReady()) return { ok: false, message: `${shell.label} is not connected` };
      if (!handle.paste(text, enter)) return { ok: false, message: "Several lines can only be run, not pasted" };
      setLastRun(sh.id);
      const ref = shellRef(sh.id);
      const l = current();
      const w = runState.current.wide;
      if (visibleRefs(l, w).includes(ref)) return { ok: true, shell, shown: true };
      // Shown in its group, unless that would cover the chat the Run was clicked in: then the notice
      // by the block says where it went, with a Show.
      const next = activateRef(l, ref);
      const seen = visibleRefs(next, w);
      if (!seen.includes(ref) || !seen.includes(CLAUDE)) return { ok: true, shell, shown: false };
      update(() => next);
      shells.activate(sh.id);
      return { ok: true, shell, shown: true };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runShellOf, current, update, shells.activate]
  );

  /**
   * Wait for a shell just opened to be at its prompt: its terminal mounted and connected, and its
   * screen showing something and then holding still for a moment. Typed any sooner, the text lands
   * while the shell is still starting, and a prompt like PSReadLine's can drop or garble it.
   */
  const shellPrompt = useCallback(async (id: string): Promise<boolean> => {
    const deadline = Date.now() + PROMPT_WAIT_MS;
    let last = "";
    let since = Date.now();
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      const h = shellHandles.current.get(id);
      if (!h?.isReady()) continue;
      const screen = h.screenLines().join("\n").trimEnd();
      if (screen !== last) {
        last = screen;
        since = Date.now();
      } else if (screen && Date.now() - since >= PROMPT_SETTLE_MS) return true;
    }
    return false;
  }, []);

  const shellList = useRef(shells.shells);
  shellList.current = shells.shells;
  const runShells = useMemo(
    () => shells.shells.filter((s) => s.running).map(runShellOf),
    // shellActivity: whether each is busy is read from it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shells.shells, shellActivity, runShellOf]
  );
  const shellRun = useMemo<ShellRunApi>(
    () => ({
      shells: runShells,
      defaultId: [lastRun, shells.activeId].find((id) => id && runShells.some((s) => s.id === id)) ?? null,
      run: async (id, text, enter) => {
        const sh = shellList.current.find((s) => s.id === id);
        return sh ? pasteInShell(sh, text, enter) : { ok: false, message: "That shell has closed" };
      },
      openAndRun: async (option, text, enter) => {
        // Wide, the new shell opens beside the chat, where its output can be watched; narrow, only one
        // group shows, so it opens behind the chat and the notice offers to show it.
        if (runState.current.wide) {
          const l = current();
          expect("shell", groupOf(l, CLAUDE)?.id ?? l.active, true);
        }
        const sh = await shells.open(option);
        if (!sh) return { ok: false, message: "Could not open the shell" };
        if (!(await shellPrompt(sh.id))) return { ok: false, message: `${shellTabLabel(sh)} did not start in time` };
        return pasteInShell(sh, text, enter);
      },
      show: (id) => {
        void activateTab(shellRef(id));
        focusContent(shellRef(id));
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runShells, lastRun, shells.activeId, pasteInShell, shellPrompt, current, expect, shells.open, activateTab, focusContent]
  );

  const linkTarget = useRef<string | null>(null);
  // The "+" menu's "Pull request…" opens the picker of the same group: which group, and a count that
  // moves on every ask so asking twice opens it twice.
  const [pullAsk, setPullAsk] = useState<{ group: string; n: number }>({ group: "", n: 0 });
  // Pinning a page shows it straight away — adding it is asking to look at it. Re-pinning one already
  // on the bar goes back to its tab instead, wherever that is.
  const addLink = useCallback(
    (l: Omit<SessionLink, "id">) => {
      const had = links.links.some((x) => x.url === l.url);
      if (!had) expect("link", linkTarget.current ?? current().active);
      const stored = links.add(l);
      if (had) update((x) => revealRef(x, linkRef(stored.id)));
    },
    [links, expect, current, update]
  );

  // A remote tab appears only once its connection is up (the dialog connects before it closes), and
  // shows straight away in the group whose "+" asked for it.
  const addRemote = useCallback(
    (tabId: string, connection: Parameters<typeof remotes.add>[0]) => {
      expect("remote", remoteTarget.current ?? current().active);
      remotes.add(connection, tabId);
    },
    [remotes, expect, current]
  );

  // Opening a review from a group's picker: the same, for a PR.
  const openPull = useCallback(
    (pull: SessionPull, group: string) => {
      const key = pullKey(pull);
      const had = pulls.pulls.some((p) => pullKey(p) === key);
      if (!had) expect("pull", group);
      pulls.open(pull);
      if (had) update((l) => revealRef(l, pullRef(key)));
    },
    [pulls, expect, update]
  );

  const [git, setGit] = useState<GitStatus | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const bump = useCallback(() => setRefreshToken((t) => t + 1), []);
  const loadGit = useCallback(() => {
    api.gitStatus(session.id).then(setGit).catch(() => setGit(null));
  }, [session.id]);
  const onRefresh = useCallback(() => {
    bump();
    loadGit();
  }, [bump, loadGit]);

  // Auto-refresh: poll the working dir's change counter; when it moves, reload tree + git.
  //
  // The counter belongs to a live session's folder watcher, so a closed session has none to ask for
  // — and nothing is writing in there on its behalf anyway. It reads its folder once, on arrival,
  // and the refresh button covers anything that changes it from outside.
  useEffect(() => {
    setGit(null);
    loadGit();
    if (closed) return;
    let last = -1;
    let stopped = false;
    const tick = async () => {
      try {
        const v = await api.fsVersion(session.id);
        if (stopped) return;
        if (v !== last) {
          if (last !== -1) {
            bump();
            loadGit();
          }
          last = v;
        }
      } catch {
        /* session gone / not ready */
      }
    };
    tick();
    const t = setInterval(tick, 2500);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [session.id, closed, loadGit, bump]);

  // The worktree whose branch the header's badge names (see BranchBadge); "" = the session's own
  // folder. It is the session's, not this browser's, so it follows a pick made anywhere -- another
  // browser, or the session itself through /api/self/worktree.
  // A move of it takes the Files panel along: the badge names where the work is, and that is the
  // folder worth browsing. Only a move does -- the seed that arrives when the session is opened
  // carries the panel's own saved root, which may have been put somewhere else on purpose since.
  const [gitRoot, setGitRoot] = useState(() => loadSessionUi(uiKey).gitWorktree ?? "");
  useEffect(() => {
    let last = loadSessionUi(uiKey).gitWorktree ?? "";
    const read = (seed?: boolean) => {
      const next = loadSessionUi(uiKey).gitWorktree ?? "";
      setGitRoot(next);
      if (seed === false && next !== last) {
        // A panel not mounted yet reads its root from the bag when it is.
        if (fileBrowserRef.current) fileBrowserRef.current.followWorktree(next);
        else saveSessionUi(uiKey, { worktree: next });
      }
      last = next;
    };
    read();
    return subscribeSessionUi(uiKey, read);
  }, [session.id]);

  // That worktree's status. Its folder isn't the one the session's watcher follows, so on top of the
  // refreshes the session's own folder triggers it is polled, slowly, while the session runs.
  // A refresh keeps the last answer on screen until the new one lands: cleared on each one, the badge
  // fell back to the session's own folder in between, and flipped branch every time a file changed.
  const [rootGit, setRootGit] = useState<GitStatus | null>(null);
  useEffect(() => setRootGit(null), [session.id, gitRoot]);
  useEffect(() => {
    if (!gitRoot) return;
    let stopped = false;
    const load = () =>
      api.gitStatus(session.id, gitRoot)
        .then((st) => !stopped && setRootGit(st))
        .catch(() => !stopped && setRootGit(null));
    load();
    const t = closed ? undefined : setInterval(load, 10_000);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [session.id, gitRoot, closed, refreshToken]);

  // What the badge shows: the picked worktree, or the session's own folder when nothing is picked or
  // the pick no longer answers (a worktree removed since).
  const badgeRoot = gitRoot && rootGit?.isRepo ? gitRoot : "";
  const badgeGit = badgeRoot ? rootGit : git;
  const changeCount = badgeGit?.isRepo ? Object.keys(badgeGit.files).length : 0;

  // Open this session's git-changes view (from the header branch badge): the explorer, showing the
  // changes of the root the badge names. A Files panel on screen moves there itself (it guards
  // unsaved edits and leaves a linked folder's tabs behind on the way); one that isn't mounted yet is
  // asked to as soon as it is, so the move goes through that same path rather than around it.
  const [pendingChanges, setPendingChanges] = useState<string | null>(null);
  const openChanges = useCallback(() => {
    saveSessionUi(uiKey, { changes: true });
    if (fileBrowserRef.current) fileBrowserRef.current.showChanges(badgeRoot);
    else setPendingChanges(badgeRoot);
    update((l) => revealRef(l, FILES));
  }, [session.id, update, badgeRoot]);
  useEffect(() => {
    if (pendingChanges === null || !fileBrowserRef.current) return;
    fileBrowserRef.current.showChanges(pendingChanges);
    setPendingChanges(null);
  });

  /**
   * Close the session. It stays in the list, in its project and folder, and can be reopened — this
   * ends the work rather than clearing it away, and taking the row out of the list is the sidebar
   * menu's job one deliberate step later. A session that has already exited goes the same way: there
   * is no process left to kill, but closing it is what turns the row into one that can be reopened.
   */
  async function stop() {
    const running = session.state === "Running";
    // Only a live process is worth a dialog; closing one that already exited costs nothing.
    if (running) {
      const ok = await confirm({
        title: "Stop session?",
        description: (
          <>
            This kills the <span className="font-medium text-foreground">{session.name}</span>{" "}
            process.
            {session.remoteControl && " Its Remote Control session in the Claude Code app ends too."}{" "}
            The session stays in the list and can be reopened.
          </>
        ),
        confirmLabel: "Stop",
      });
      if (!ok) return;
    }
    setStopping(true);
    try {
      onStopped(await api.stopSession(session.id));
    } catch {
      // The session list is left exactly as it is: the poll and the live stream both carry what
      // really happened, and drawing this session as closed on a failed call would be a lie.
    } finally {
      setStopping(false);
    }
  }

  const gitFiles = git?.isRepo ? git.files : undefined;

  /** How each tab is drawn in its group's strip; null for one whose tab has already gone. */
  const tabInfo = (ref: PaneRef): PaneTab | null => {
    const label = (text: string, className?: string) => (
      <span className={cn("max-w-[10rem] truncate", className)}>{text}</span>
    );
    const arg = paneArg(ref);
    switch (paneKind(ref)) {
      case "claude":
        return {
          icon: (
            <span className="relative inline-flex shrink-0">
              <ChatModeSwitch chat={chatMode} onChange={setChatMode} />
              <HeadingActivityMark activity={activity} label={activityLabel} />
            </span>
          ),
          label: label(chatMode ? "Chat" : "Terminal"),
          title: `Claude's ${chatMode ? "chat" : "terminal"}${activityLabel ? ` — ${activityLabel}` : ""}`,
          closable: false,
        };
      case "files":
        return {
          icon: <FolderTree className="size-4 shrink-0" />,
          label: label("Files"),
          title: "The session's files, and its git changes",
          closable: false,
        };
      case "notes":
        return {
          icon: <NotebookPen className="size-4 shrink-0" />,
          label: (
            <>
              {label("Notes")}
              {(notes.status === "unsaved" || notes.status === "saving") && (
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground/60" />
              )}
              {(notes.status === "conflict" || notes.status === "error") && (
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-amber-500" />
              )}
            </>
          ),
          title: "The session's notes (Alt+M) — closing the tab keeps them",
          closable: true,
        };
      case "file": {
        const t = fileTabs.tabs.find((x) => x.path === arg);
        if (!t) return null;
        const kind = fileKind(t.name);
        const Icon = kind === "image" ? ImageIcon : kind === "video" ? Video : kind === "model" ? Box : kind === "binary" ? FileIcon : FileText;
        return {
          icon: <Icon className="size-4 shrink-0" />,
          // The transient preview tab (a single click reuses it) is in italics; double-click keeps it.
          label: label(t.name, cn(t.path === fileTabs.previewPath && "italic", gitFiles?.[t.path] && STATUS_COLOR[gitFiles[t.path]])),
          title: t.path,
          closable: true,
          onDoubleClick: () => fileTabs.pin(t.path),
        };
      }
      case "shell": {
        const s = shells.shells.find((x) => x.id === arg);
        if (!s) return null;
        const Icon = shellIcon(s.kind);
        const a = shellActivity?.[s.id];
        const mark = shellMark(a, shellsSeen?.[s.id]);
        return {
          icon: (
            <span className="relative inline-flex shrink-0">
              <Icon className="size-4" />
              {mark && a && <HeadingActivityMark activity={mark} label={shellMarkLabel(mark, a)} />}
            </span>
          ),
          // A shell whose process has ended keeps its tab (the output is still worth reading) but
          // says so, rather than looking like a live prompt that ignores typing.
          label: label(shellTabLabel(s), cn(!s.running && "line-through opacity-60")),
          title: `${s.label} — ${s.workingDirectory}${s.running ? "" : " (exited)"}${mark && a ? ` — ${shellMarkLabel(mark, a)}` : ""}`,
          closable: true,
        };
      }
      case "link": {
        const l = links.links.find((x) => x.id === arg);
        if (!l) return null;
        return {
          icon: <LinkIcon src={l.icon} className="size-4 shrink-0 rounded-[2px]" />,
          label: (
            <>
              {label(linkTabLabel(l))}
              {!l.embed && <SquareArrowOutUpRight className="size-3 shrink-0 opacity-60" />}
            </>
          ),
          title: `${linkTabLabel(l)} — ${l.url}${l.embed ? "" : " (opens in a browser tab)"}\nDouble-click to edit`,
          closable: true,
          onDoubleClick: () => setLinkDialog({ edit: l }),
        };
      }
      case "remote": {
        const r = remotes.remotes.find((x) => x.id === arg);
        if (!r) return null;
        return {
          icon: <Server className="size-4 shrink-0" />,
          label: label(remoteTabLabel(r)),
          title: `${remoteTabLabel(r)} — ${connectionTarget(r.connection)} (SSH)`,
          closable: true,
        };
      }
      case "widget": {
        const w = widgets.instances.find((x) => x.id === arg);
        if (!w) return null;
        const type = widgetTypes.byName.get(w.type.toLowerCase());
        const feed = widgetFeeds.state(w.id);
        const Icon = widgetIcon(type?.icon);
        const name = feed.answer?.title || type?.title || w.type;
        return {
          icon: <Icon className="size-4 shrink-0" />,
          label: <WidgetLabel type={type} feed={feed} bare />,
          title: [name, type?.description, w.placement === "tab-popover" ? "Click to open" : null].filter(Boolean).join(" — "),
          closable: true,
          // A tab-strip button opens its popover; it is never the tab on show.
          onClick:
            w.placement === "tab-popover"
              ? (el) => setWidgetPop((cur) => (cur?.id === w.id ? null : { id: w.id, anchor: el }))
              : undefined,
        };
      }
      case "pull": {
        const p = pulls.pulls.find((x) => pullKey(x) === arg);
        if (!p) return null;
        return {
          icon: <GitPullRequest className="size-4 shrink-0" />,
          label: (
            <>
              {/* A review of another repo says which: #42 of two repos would otherwise be two tabs
                  reading as one. Nothing is said for the session's own, which is the usual case. */}
              {p.repo && (
                <span className="max-w-[6rem] shrink-0 truncate text-xs text-muted-foreground">
                  {repoShortName(p.repo)}
                </span>
              )}
              <span className="shrink-0 text-xs text-muted-foreground">#{p.number}</span>
              {label(p.title)}
            </>
          ),
          title: `${p.repo ? `${p.repo} ` : ""}#${p.number} ${p.title}`,
          closable: true,
        };
      }
    }
  };

  /** What each tab shows. Null leaves it unmounted — not shown yet, or not kept once hidden. */
  const renderContent = (ref: PaneRef): ReactNode | null => {
    const arg = paneArg(ref);
    switch (paneKind(ref)) {
      case "claude":
        // Always mounted, whatever is showing: its socket and its screen outlive any tab switch.
        return (
          // relative: the postponed pool floats over this corner rather than taking a bar under it.
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <div ref={claudePaneRef} className="relative min-h-0 flex-1">
              {/* A closed session has no pty to attach to: mounting the pane would open a socket
                  against nothing and leave a black rectangle that looks like a terminal failing.
                  What goes there instead says what happened and offers the one way out of it. */}
              {closed ? (
                <ClosedTerminal
                  session={session}
                  notes={notes.text}
                  onReopen={reopen}
                  onReopenWithOptions={reopenWithOptions}
                  onEditNotes={openNotes}
                />
              ) : (
                <TerminalPane
                  key={session.id}
                  ref={terminalRef}
                  sessionId={session.id}
                  workingDirectory={session.workingDirectory}
                  // A shell has focus: an image pasted there is not Claude's to upload.
                  imagePaste={!chatMode && (!focusedRef || paneKind(focusedRef) !== "shell")}
                  cornerTaken
                  onRenameDetected={(name) => onTerminalRename?.(session.id, name)}
                  onColorDetected={(color) => onTerminalColor?.(session.id, color)}
                  onOpenFile={onTerminalOpenFile}
                  onFindFile={onTerminalFindFile}
                />
              )}
              {/* The chat covers the terminal rather than replacing it: the terminal stays mounted and
                  sized underneath, so its socket and screen are there the moment you switch back, and
                  it is what the chat types into. */}
              {chatMode && (
                <div className="absolute inset-0 z-10">
                  {/* The chat's code blocks get a Run button that types them into a shell here. */}
                  <ShellRunContext.Provider value={shellRun}>
                    <ChatView
                      key={session.id}
                      sessionId={session.id}
                      workingDirectory={session.workingDirectory}
                      conversation={session.claudeSessionId}
                      closed={closed}
                      busy={!!busy}
                      activity={activity}
                      activityLabel={activityLabel}
                      terminalRef={terminalRef}
                      onShowTerminal={() => setChatMode(false)}
                      poolSlot={setPoolSlot}
                      onReopen={closed ? reopen : undefined}
                      onReopenWithOptions={closed ? reopenWithOptions : undefined}
                    />
                  </ShellRunContext.Provider>
                </div>
              )}
            </div>
            {/* Still here when the session is closed: the stash was written for this session and is
                worth reading back, and throwing out a message you are no longer going to send is the
                other half of that. It does not travel — the pool is keyed by session id and a reopen
                mints a new one, which starts empty — so sending is the one thing it stops offering. */}
            <PostponedPool
              sessionId={session.id}
              busy={busy}
              terminalRef={terminalRef}
              closed={closed}
              serverCount={session.postponedCount}
              autoSend={!!session.postponedAutoSend}
              composeDraftRev={session.composeDraftRev ?? 0}
              slot={chatMode ? poolSlot : null}
            />
          </div>
        );
      case "files":
        if (!kept(ref)) return null;
        return (
          <div className="min-h-0 flex-1">
            <FileBrowser
              ref={fileBrowserRef}
              sessionId={session.id}
              workingDirectory={session.workingDirectory}
              gitFiles={gitFiles}
              tabs={paneTabs}
              treeOnly={explorerTreeOnly}
              onRefresh={onRefresh}
              refreshToken={refreshToken}
              onToChat={textToChat}
              closed={closed}
            />
          </div>
        );
      case "notes":
        // Kept once shown, like the explorer: the editor keeps its caret and scroll behind other tabs.
        if (!kept(ref)) return null;
        return (
          <div data-notes-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
            <NotesEditor doc={notes} folder={session.workingDirectory} />
          </div>
        );
      case "file":
        // Mounted while it shows — and while it holds unsaved edits, showing or not, so moving,
        // zooming or switching tabs never throws edits away.
        if ((!visible.has(ref) && !fileTabs.dirty.has(arg)) || !fileTabs.tabs.some((t) => t.path === arg)) return null;
        return (
          <div className="min-h-0 flex-1">
            <FileBrowser
              sessionId={session.id}
              workingDirectory={session.workingDirectory}
              gitFiles={gitFiles}
              tabs={paneTabs}
              previewPath={arg}
              onRefresh={onRefresh}
              refreshToken={refreshToken}
              onToChat={textToChat}
              closed={closed}
            />
          </div>
        );
      case "shell": {
        // Every open shell stays mounted, showing or not: switching away from a build must not drop
        // its socket and stop showing its output. `data-owns-image-paste` keeps the Claude
        // terminal's document-level paste handler out of a shell — an image dropped at a shell
        // prompt is a path nobody asked for.
        const sh = shells.shells.find((s) => s.id === arg);
        if (!sh) return null;
        return (
          <div data-owns-image-paste className="flex min-h-0 min-w-0 flex-1 flex-col">
            <TerminalPane
              ref={(h) => {
                if (h) shellHandles.current.set(sh.id, h);
                else shellHandles.current.delete(sh.id);
              }}
              sessionId={session.id}
              socketPath={`/hub/shells/${sh.id}/terminal`}
              imagePaste={false}
              workingDirectory={sh.workingDirectory}
              onOpenFile={onTerminalOpenFile}
              onFindFile={onTerminalFindFile}
            />
          </div>
        );
      }
      case "link": {
        // A page stays mounted once it has been opened, so returning to it finds it where it was
        // left rather than reloading.
        const l = links.links.find((x) => x.id === arg);
        if (!l || !kept(ref)) return null;
        return (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <WebLinkView link={l} onEdit={() => setLinkDialog({ edit: l })} />
          </div>
        );
      }
      case "remote": {
        // Mounted once opened and kept: the tree, its expanded folders and the preview survive a
        // switch to another tab, the way a pinned page does.
        const r = remotes.remotes.find((x) => x.id === arg);
        if (!r || !kept(ref)) return null;
        return (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <RemoteFilesView sessionId={session.id} remote={r} />
          </div>
        );
      }
      case "widget": {
        // Kept once shown, like a page: a view keeps what it drew, and its frame is not reloaded on
        // every switch. A tab-strip button's view lives in its popover, unless it ends up the only
        // tab of a group, where it is shown here instead of an empty pane.
        const body = widgetBody(arg);
        if (!body || !kept(ref)) return null;
        return (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <WidgetBody {...body} />
          </div>
        );
      }
      case "pull": {
        // A review stays mounted once it has been opened, so coming back to it finds it loaded and
        // folded the way it was left rather than asking GitHub again.
        if (!pulls.pulls.some((p) => pullKey(p) === arg) || !kept(ref)) return null;
        const { repo, number } = parsePullKey(arg);
        return (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <PullRequestView
              sessionId={session.id}
              number={number}
              repo={repo}
              closed={closed}
              onTitle={(title) => pulls.retitle(arg, title)}
            />
          </div>
        );
      }
    }
  };

  return (
    <div className="flex h-full flex-col">
      <header className="relative flex shrink-0 flex-col">
        {/* Row 1: session name + badges on the left, uptime/info/RC and session actions on the
            right — h-14 so it lines up with the sidebar's app header. On a phone the width goes to
            the name instead: the folder and branch drop to a second line and the right-hand cluster
            collapses into a "⋯" menu. */}
        {/* A container, so what the row drops when it runs out of width is decided by the width the
            row actually has -- which is the window minus a sidebar the user can resize or collapse,
            and nothing a viewport breakpoint can see. */}
        <div className="@container relative flex min-h-10 min-w-0 shrink-0 items-center gap-2 border-b px-3 py-1 md:h-10 md:py-0">
          {/* Session color (set via `/color`) as a left accent border, the same color the sidebar row
              shows. Scoped to this row rather than the whole header: run down the header and it lines
              up alongside the Terminal/Split/Files tabs too, which the colour says nothing about. */}
          {sessionColor(session.color) && (
            <span
              aria-hidden
              className="absolute inset-y-0 left-0 w-1"
              style={{ backgroundColor: sessionColor(session.color)! }}
              title={`Color: ${session.color}`}
            />
          )}
          {/* The sidebar toggle. Pulled back by the button's own centering inset (-ml-2.5) so the
              glyph -- not the box around it -- starts on the row's padding edge, lining up with the
              tab icons below and with the session name when the sidebar is open and the button is
              gone. The inset is 10px, not 8: Button's `[&_svg]:size-4` outranks a `size-5` written
              here, so the glyph is 16px however it is asked for, and it centres in a 36px box. */}
          <Button
            variant="ghost"
            size="icon"
            className="-ml-2.5 size-9 shrink-0 md:hidden"
            onClick={onToggleSidebar}
          >
            <Menu />
          </Button>
          <MobileSessionsProgress />
          {collapsed && (
            <ShowSidebarButton className="-ml-2.5" onClick={onToggleCollapsed} />
          )}
          {/* No overflow-hidden here — it would clip the info popup; children truncate themselves.
              Two stacked lines on a phone (name, then folder/branch), one line from md up. */}
          <div className="group flex min-w-0 flex-1 flex-col gap-0.5 md:flex-row md:items-center md:gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {renaming ? (
                <RenameField
                  value={session.name}
                  onSubmit={(name) => {
                    onRename(session.id, name);
                    setRenaming(false);
                  }}
                  onCancel={() => setRenaming(false)}
                  className="max-w-[16rem] font-semibold"
                />
              ) : (
                <h2
                  className="min-w-0 cursor-text truncate font-semibold"
                  title="Double-click to rename"
                  onDoubleClick={() => setRenaming(true)}
                >
                  {session.name}
                </h2>
              )}
              {!renaming && (
                <button
                  onClick={() => setRenaming(true)}
                  title="Rename session"
                  className="shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                >
                  <Pencil className="size-3.5" />
                </button>
              )}
              <StateBadge state={session.state} />
            </div>

            {/* Second line on a phone, same line from md up: where the session lives. From md up its
                parts join the row itself, so the badges can hold their width against the name beside
                them: a line squeezed as a whole gave them no room, and they spilled over the buttons
                on the right. The folder takes only what is left over, and goes first. */}
            <div className="flex min-w-0 items-center gap-2 md:contents">
              {session.parentSessionId && <ForkedFrom parent={parent} name={session.parentName} onOpen={onSelectSession} />}
              {badgeGit?.isRepo && badgeGit.branch && (
                <BranchBadge
                  sessionId={session.id}
                  branch={badgeGit.branch}
                  changeCount={changeCount}
                  worktree={badgeRoot}
                  onOpenChanges={openChanges}
                />
              )}
              <button
                type="button"
                onClick={copyPath}
                title="Copy working directory"
                className="group/path flex min-w-0 flex-1 items-center gap-1 font-mono text-[11px] text-muted-foreground hover:text-foreground"
              >
                <span className="truncate">{session.workingDirectory}</span>
                {copiedPath ? (
                  <Check className="size-3 shrink-0 text-emerald-500" />
                ) : (
                  <Copy className="size-3 shrink-0 opacity-0 transition-opacity group-hover/path:opacity-100" />
                )}
              </button>
            </div>
          </div>

          {/* Header widgets: a chip each, its badge on it, opening the view in a popover. At every
              width, unlike the cluster beside it — on a phone a chip is its icon and badge. The notes'
              button leads them, at every width too: a closed session's notes are edited from here. */}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <NotesButton has={hasNotes} preview={session.notesPreview ?? null} onClick={openNotes} />
              {widgets.instances
                .filter((w) => w.placement === "header")
                .map((w) => {
                  const type = widgetTypes.byName.get(w.type.toLowerCase());
                  const feed = widgetFeeds.state(w.id);
                  const open = widgetPop?.id === w.id;
                  return (
                    <button
                      key={w.id}
                      type="button"
                      aria-expanded={open}
                      title={feed.answer?.title || type?.title || w.type}
                      onClick={(e) => {
                        const el = e.currentTarget;
                        setWidgetPop((cur) => (cur?.id === w.id ? null : { id: w.id, anchor: el }));
                      }}
                      className={cn(
                        "flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                        open && "bg-accent text-foreground"
                      )}
                    >
                      <WidgetLabel type={type} feed={feed} compact={!wide} />
                    </button>
                  );
                })}
          </div>
          {/* Right side of the title row: info popup · RC badge · actions — desktop only; the phone
              gets the same set through the "⋯" menu below. No uptime: the right-hand cluster does not
              shrink, so every pixel it holds is taken off the branch and the folder opposite, and
              uptime is a number for the info popup, not the header. */}
          <div className="hidden shrink-0 items-center gap-2 md:flex">
              {/* The pane's arrangement: presets, and the keys that split and move between groups. */}
              <LayoutMenu groups={groups.length} onPick={(preset) => update((l) => applyPreset(l, preset))} />
              <SessionInfoPopover session={session} />
              {session.remoteControl &&
                (session.state === "Running" ? (
                  <a
                    href={session.remoteUrl ?? "https://claude.ai/code"}
                    target="_blank"
                    rel="noreferrer"
                    className={cn(
                      badgeVariants({ variant: "outline" }),
                      "hidden gap-1 border-emerald-500/40 text-emerald-600 transition-colors hover:bg-emerald-500/10 dark:text-emerald-500 sm:inline-flex"
                    )}
                    title="Open this Remote Control session in the Claude Code app"
                  >
                    <Radio className="size-3" /> RC
                  </a>
                ) : (
                  <Badge
                    variant="outline"
                    className="hidden gap-1 border-emerald-500/40 text-emerald-600 dark:text-emerald-500 sm:inline-flex"
                    title="Registered for Remote Control — drive it from the Claude Code app"
                  >
                    <Radio className="size-3" /> RC
                  </Badge>
                ))}
              {/* Shown greyed rather than dropped while the conversation id is still unknown -- see
                  the same call in the sidebar's row menu for what is missing and why. */}
              <Button
                variant="ghost"
                size="icon"
                className="size-[30px]"
                disabled={!session.canFork}
                onClick={() => onFork(session)}
                title={
                  session.canFork
                    ? "Fork — branch this conversation into a new session"
                    : "Fork needs Claude's conversation id — send this session a message first"
                }
              >
                <GitFork className="size-4" />
              </Button>
              {/* A closed session has no process to stop — the one thing its header can do is start
                  it again, so the button in the same corner reopens it instead. */}
              {closed ? (
                <Button
                  variant="outline"
                  size="icon"
                  className="size-[30px]"
                  onClick={reopen}
                  title="Reopen this session — relaunch Claude and resume the conversation"
                >
                  <RotateCcw className="size-4" />
                </Button>
              ) : (
                <Button
                  variant="destructive"
                  size="icon"
                  className="size-[30px]"
                  onClick={stop}
                  disabled={stopping}
                  title={session.state === "Running" ? "Stop session" : "Close session"}
                >
                  {stopping ? <Loader2 className="size-4 animate-spin" /> : <Square className="size-4" />}
                </Button>
              )}
          </div>

          <SessionActionsMenu
            session={session}
            onFork={() => onFork(session)}
            onStop={stop}
            onReopen={reopen}
            stopping={stopping}
          />
        </div>

      </header>

      {/* The pane: one group of tabs, or several side by side and stacked (see PaneGroups). */}
      <PaneGroups
        layout={layout}
        update={update}
        wide={wide}
        tabInfo={tabInfo}
        renderContent={renderContent}
        onActivate={(ref) => void activateTab(ref)}
        onClose={closeTab}
        onDrop={dropTab}
        onContentFocus={focusContent}
        onCloseAllFiles={() => void fileTabs.closeAll()}
        renderAdd={(groupId) => {
          const g = findGroup(layout, groupId);
          return (
            <>
              {/* Pull requests, opened into this group. Which repos this session can review — its
                  folder's own, the ones linked to it, the ones its project names — is the picker's
                  own business (lib/sessionRepos.ts), including whether it draws a button at all. */}
              <PullPicker
                atEnd
                sessionId={session.id}
                openSignal={pullAsk.group === groupId ? pullAsk.n : 0}
                onOpen={(p) => openPull(p, groupId)}
              />
              <GroupAddMenu
                busy={shells.opening}
                hasClaude={!!g?.tabs.includes(CLAUDE)}
                hasFiles={!!g?.tabs.includes(FILES)}
                onBring={(what) => update((l) => moveRef(l, what, groupId))}
                onOpenShell={(sh) => openShell(sh, groupId)}
                // Ctrl+click opens it beside, while the pane is one group: once it is split, there
                // is already a group on the right to open it in from that group's own "+".
                onOpenShellBeside={
                  wide && groupsOf(layout.root).length === 1 ? (sh) => openShell(sh, groupId, true) : undefined
                }
                onOpenPull={() => setPullAsk((a) => ({ group: groupId, n: a.n + 1 }))}
                onAddLink={() => {
                  linkTarget.current = groupId;
                  setLinkDialog({});
                }}
                onAddWidget={() => {
                  widgetTarget.current = groupId;
                  setWidgetDialog(true);
                }}
                onAddRemote={
                  remotes.remotes.length < MAX_REMOTES
                    ? () => {
                        remoteTarget.current = groupId;
                        setRemoteDialog(true);
                      }
                    : undefined
                }
              />
            </>
          );
        }}
      />

      {/* Pin a web page to this session, or change one already pinned. */}
      {linkDialog && (
        <LinkDialog
          edit={linkDialog.edit}
          full={!linkDialog.edit && links.links.length >= MAX_LINKS}
          onSave={(l) => {
            if (linkDialog.edit) links.update(linkDialog.edit.id, l);
            else addLink(l);
          }}
          onClose={() => setLinkDialog(null)}
        />
      )}

      {/* Open a widget in this session. */}
      {widgetDialog && (
        <WidgetDialog
          answer={widgetTypes.answer}
          failed={widgetTypes.failed}
          full={widgets.instances.length >= MAX_WIDGETS}
          onOpen={(w) => {
            const existing = widgets.instances.find((x) => sameInstance(x, w));
            if (w.placement !== "header" && !existing)
              expect("widget", widgetTarget.current ?? current().active, false, w.placement === "tab");
            const opened = widgets.open(w);
            if (existing && w.placement === "tab") update((l) => revealRef(l, widgetRef(opened.id)));
          }}
          onClose={() => setWidgetDialog(false)}
        />
      )}

      {/* A tab-strip button's or a header chip's widget, in a popover under it. */}
      {widgetPop &&
        (() => {
          const body = widgetBody(widgetPop.id);
          if (!body || !widgetPop.anchor.isConnected) return null;
          const w = body.instance;
          const canTab = !!body.type?.placements.includes("tab");
          return (
            <WidgetPopover anchor={widgetPop.anchor} width={body.type?.popover?.width} onClose={closeWidgetPop}>
              {(max) => (
                <>
                  <div className="flex h-8 shrink-0 items-center gap-1.5 border-b px-2 text-sm">
                    <span className="min-w-0 flex-1 truncate font-medium">{body.feed.answer?.title || body.type?.title || w.type}</span>
                    {canTab && (
                      <button
                        type="button"
                        className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                        title="Show it as a tab instead"
                        onClick={() => {
                          setWidgetPop(null);
                          // A tab-strip button is in the layout already: it only has to be shown. A
                          // header chip is not, so its tab is expected where focus is.
                          if (w.placement === "header") expect("widget", current().active);
                          widgets.update(w.id, { placement: "tab" });
                          if (w.placement !== "header") update((l) => revealRef(l, widgetRef(w.id)));
                        }}
                      >
                        As a tab
                      </button>
                    )}
                    {body.onSource && (
                      <button
                        type="button"
                        className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                        title="Open this widget's files: its folder in the Files tab, widget.json in the viewer"
                        onClick={body.onSource}
                      >
                        Source
                      </button>
                    )}
                    <button
                      type="button"
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                      title="Close this widget"
                      onClick={() => {
                        setWidgetPop(null);
                        widgets.remove(w.id);
                      }}
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                  {/* Source is in the header above; the status line under it would only repeat it. */}
                  <WidgetBody {...body} onSource={undefined} fit={{ max }} />
                </>
              )}
            </WidgetPopover>
          );
        })()}

      {/* Open a remote files tab over SSH. */}
      {remoteDialog && (
        <RemoteConnectDialog
          project={project}
          onProjectsChange={onProjectsChange}
          onConnected={addRemote}
          onClose={() => setRemoteDialog(false)}
        />
      )}

      {/* Save-changes prompt shown when a tab with unsaved edits is about to close. */}
      <Dialog open={!!closeGuard} onOpenChange={(o) => !o && settleCloseGuard("cancel")}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Save changes?</DialogTitle>
            <DialogDescription>
              <span className="font-medium text-foreground">{closeGuard?.name}</span> has unsaved
              changes. Save them before closing?
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => settleCloseGuard("cancel")}>
              Cancel
            </Button>
            <Button variant="outline" onClick={() => settleCloseGuard("discard")}>
              Don't save
            </Button>
            <Button onClick={() => settleCloseGuard("save")} autoFocus>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Picker shown when a bare filename clicked in the terminal matched more than one file. */}
      <Dialog open={!!filePicker} onOpenChange={(o) => !o && setFilePicker(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="truncate">Open “{filePicker?.name}”</DialogTitle>
            <DialogDescription>
              {filePicker?.matches.length} files match under the working directory — pick one.
            </DialogDescription>
          </DialogHeader>
          <div className="-mx-1 max-h-80 overflow-auto">
            {filePicker?.matches.map((rel) => (
              <button
                key={rel}
                onClick={() => {
                  openInFiles(rel);
                  setFilePicker(null);
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent"
                title={rel}
              >
                <FileText className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{rel}</span>
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * "Forked from <parent>" badge for a session that branched another one's conversation. Clickable
 * while the parent is still listed; once it's closed and forgotten there's nothing to navigate to,
 * so it degrades to the plain name recorded at fork time.
 */
function ForkedFrom({
  parent,
  name,
  onOpen,
}: {
  parent?: SessionInfo | null;
  name: string | null;
  onOpen: (id: string) => void;
}) {
  const label = parent?.name ?? name;
  if (!label) return null;

  const content = (
    <>
      <GitFork className="size-3 shrink-0" />
      <span className="max-w-[8rem] truncate sm:max-w-[12rem]">{label}</span>
    </>
  );

  if (!parent)
    return (
      <span
        className={cn(badgeVariants({ variant: "outline" }), "gap-1 text-muted-foreground")}
        title={`Forked from “${label}”, which is no longer in the session list`}
      >
        {content}
      </span>
    );

  return (
    <button
      type="button"
      onClick={() => onOpen(parent.id)}
      className={cn(badgeVariants({ variant: "outline" }), "gap-1 transition-colors hover:bg-accent")}
      title={`Forked from “${label}” — click to open it`}
    >
      {content}
    </button>
  );
}

// The "i" popup holding the session details that used to crowd the header line (pid, model, …).
function SessionInfoPopover({ session }: { session: SessionInfo }) {
  const [open, setOpen] = useState(false);
  const ref = useDismissable(open, useCallback(() => setOpen(false), []));

  return (
    <div ref={ref} className="relative flex shrink-0 items-center">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title="Session info"
        aria-expanded={open}
        className={cn(
          "text-muted-foreground transition-colors hover:text-foreground",
          open && "text-foreground"
        )}
      >
        <Info className="size-3.5" />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-80 max-w-[calc(100vw-2rem)] rounded-md popover-edge bg-popover p-3 text-popover-foreground shadow-md">
          <SessionInfoList session={session} />
        </div>
      )}
    </div>
  );
}

function SessionInfoList({ session }: { session: SessionInfo }) {
  const api = useApi();
  // Ticks so the uptime stays live, and only while the list is open: nothing else shows it.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (session.state !== "Running") return;
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [session.state]);
  const paused = !!session.activityPaused;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
      <InfoRow label="State">{session.state}</InfoRow>
      {/* Only where there was a process to have one. A closed session reports 0, which is not a pid
          and reads as one. */}
      {session.state !== "Restorable" && (
        <InfoRow label="PID">
          {session.processId}
          {/* Survived a restart of the app: still the original process, re-attached rather than
              relaunched, so whatever it was in the middle of is intact. */}
          {session.adopted && (
            <span className="text-muted-foreground"> · re-attached after an app restart</span>
          )}
        </InfoRow>
      )}
      {session.model && <InfoRow label="Model">{session.model}</InfoRow>}
      {session.permissionMode && <InfoRow label="Permissions">{session.permissionMode}</InfoRow>}
      <InfoRow label="Remote Control">{session.remoteControl ? "on" : "off"}</InfoRow>
      {/* Paused: what it does shows on its own row and nowhere above it. No optimistic flip -- the
          session list pushed back after the write carries it, here and in every other browser. */}
      <InfoRow label="Activity">
        <span className="flex flex-wrap items-center gap-x-2">
          {paused ? "paused" : "counted"}
          <button
            type="button"
            onClick={() => void api.setActivityPaused(session.id, !paused).catch(() => {})}
            title={
              paused
                ? "Count this session's activity again in the groups above it and in the totals"
                : "Stop counting this session's activity in the groups above it and in the totals; its own row still shows it"
            }
            className="inline-flex items-center gap-1 rounded px-1 font-sans text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {paused ? <CirclePlay className="size-3" /> : <CirclePause className="size-3" />}
            {paused ? "Resume" : "Pause"}
          </button>
        </span>
      </InfoRow>
      <InfoRow label="Started">{new Date(session.createdAt).toLocaleString()}</InfoRow>
      {session.state === "Running" && (
        <InfoRow label="Uptime">{formatUptime(nowTick - new Date(session.createdAt).getTime())}</InfoRow>
      )}
      <InfoRow label="Folder">{session.workingDirectory}</InfoRow>
      <InfoRow label="Session id">{session.id}</InfoRow>
    </dl>
  );
}

/**
 * Phone-sized replacement for the header's right-hand cluster: one "⋯" button holding the RC link,
 * fork, stop and the full info list. Everything the wide header shows inline lives here, so the title
 * row can spend its width on the session name and folder.
 */
function SessionActionsMenu({
  session,
  onFork,
  onStop,
  onReopen,
  stopping,
}: {
  session: SessionInfo;
  onFork: () => void;
  onStop: () => void;
  onReopen: () => void;
  stopping: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismissable(open, useCallback(() => setOpen(false), []));
  const running = session.state === "Running";
  const closed = session.state === "Restorable";

  return (
    <div ref={ref} className="relative flex shrink-0 items-center md:hidden">
      <Button
        variant="ghost"
        size="icon"
        className="size-8"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title="Session actions"
      >
        <MoreVertical className="size-5" />
      </Button>
      {open && (
        <div className="absolute right-0 top-full z-50 mt-1 w-72 max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-md popover-edge bg-popover text-popover-foreground shadow-md">
          <div className="flex flex-col py-1">
            {session.remoteControl && running && (
              <a
                href={session.remoteUrl ?? "https://claude.ai/code"}
                target="_blank"
                rel="noreferrer"
                onClick={() => setOpen(false)}
                className="flex items-center gap-2 px-3 py-2 text-sm text-emerald-600 hover:bg-accent dark:text-emerald-500"
              >
                <Radio className="size-4" /> Open in Claude Code app
              </a>
            )}
            <MenuItem
              disabled={!session.canFork}
              title={
                session.canFork
                  ? undefined
                  : "Fork needs Claude's conversation id — send this session a message first"
              }
              onClick={() => {
                onFork();
                setOpen(false);
              }}
            >
              <GitFork className="size-4" /> Fork session…
            </MenuItem>
            {/* Closed: the only thing left to do to this session is start it again. */}
            {closed ? (
              <MenuItem
                onClick={() => {
                  onReopen();
                  setOpen(false);
                }}
              >
                <RotateCcw className="size-4" /> Reopen session
              </MenuItem>
            ) : (
              <MenuItem
                destructive
                disabled={stopping}
                onClick={() => {
                  onStop();
                  setOpen(false);
                }}
              >
                {stopping ? <Loader2 className="size-4 animate-spin" /> : <Square className="size-4" />}
                {running ? "Stop session" : "Close session"}
              </MenuItem>
            )}
          </div>
          <div className="max-h-64 overflow-auto border-t p-3">
            <SessionInfoList session={session} />
          </div>
        </div>
      )}
    </div>
  );
}

function MenuItem({
  onClick,
  destructive,
  disabled,
  title,
  children,
}: {
  onClick: () => void;
  destructive?: boolean;
  disabled?: boolean;
  /** Why an entry is disabled — the one thing a greyed row cannot say for itself. */
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        "flex items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-accent disabled:opacity-50",
        destructive && "text-destructive"
      )}
    >
      {children}
    </button>
  );
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="whitespace-nowrap text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all font-mono">{children}</dd>
    </>
  );
}

/**
 * Terminal or chat, for Claude's tab: two icons in the tab itself, the lit one the view showing. A click on
 * either also selects the tab (the click goes on to it), so the other view is one click from anywhere.
 */
function ChatModeSwitch({ chat, onChange }: { chat: boolean; onChange: (chat: boolean) => void }) {
  const option = (on: boolean, Icon: typeof TerminalSquare, title: string) => (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={chat === on}
      onClick={() => onChange(on)}
      className={cn(
        "grid size-5 place-items-center rounded-[3px] transition-colors",
        chat === on ? "bg-muted text-foreground" : "text-muted-foreground/70 hover:text-foreground"
      )}
    >
      <Icon className="size-3.5" />
    </button>
  );
  return (
    <span className="inline-flex items-center gap-px rounded border p-px">
      {option(true, MessageSquare, "Chat — read the session as a chat")}
      {option(false, TerminalSquare, "Terminal")}
    </span>
  );
}
