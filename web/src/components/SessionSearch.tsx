import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ClaudeConversation, NotesIndex, Project, SessionInfo } from "@/types";
import { recentLabel, recentWhen, type RecentSession } from "@/lib/recentSessions";
import { sessionColor } from "@/lib/sessionColors";
import { apiForKey, splitSessionKey, useApi } from "@/lib/node";
import { projectForDir } from "@/lib/projects";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ProjectGlyph } from "@/components/ProjectGlyph";
import { cn } from "@/lib/utils";
import { GitBranch, History, NotebookPen, Radio, Search, Terminal } from "lucide-react";

/** Split a query into lowercase terms; every term must match somewhere for a row to be a hit. */
function tokenize(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * A row's searchable fields as one lowercase string. Fields are joined with a newline so a term can't
 * match across two of them (e.g. the end of a name plus the start of a path).
 */
function haystack(fields: (string | null | undefined)[]): string {
  return fields.filter(Boolean).join("\n").toLowerCase();
}

/** Whether all terms appear in a row's haystack. */
function matches(tokens: string[], hay: string): boolean {
  return tokens.every((t) => hay.includes(t));
}

/**
 * Rows rendered at a time; more are added as the list is scrolled to its end. With hundreds of sessions
 * and recents, rendering every hit made each keystroke (and each hover, which moves the highlight) slow.
 */
const PAGE = 50;

/** A search hit: a live session, a recent launch preset, or a Claude Code conversation no session holds. */
type Hit =
  | { kind: "session"; session: SessionInfo }
  | { kind: "recent"; recent: RecentSession }
  | { kind: "conversation"; conversation: ClaudeConversation };

/**
 * What the highlight follows: a session by its id, a recent by its place among the recents, a
 * conversation by Claude's id. Not an index into the rows, which shift under it whenever another page of
 * sessions is rendered above the recents.
 */
const sessionHitKey = (s: SessionInfo) => `s:${s.id}`;
const recentHitKey = (i: number) => `r:${i}`;
const conversationHitKey = (c: ClaudeConversation) => `c:${c.id}`;

/** What a conversation's row is called: its name, else how it opened, else its id. */
const conversationLabel = (c: ClaudeConversation) => c.title ?? c.firstPrompt ?? c.id;

/**
 * A launch preset that resumes this exact conversation in its own folder, for the New Session dialog —
 * the same path a recent preset takes, so the model and permissions can still be chosen first.
 */
function presetFromConversation(c: ClaudeConversation): RecentSession {
  return {
    workingDirectory: c.workingDirectory,
    name: c.title ?? "",
    command: "",
    model: "",
    remoteControl: true,
    permissionMode: "auto",
    claudeSessionId: c.id,
  };
}

/** The most of a field a row renders: each is one truncated line, so the rest would never show. */
const SHOWN_CHARS = 200;

/**
 * Cuts a long field down to what a row can show. A recent's prompt can run to thousands of characters,
 * and marking every hit of a one-letter query across all of them meant tens of thousands of elements per
 * keystroke. When the first hit lies past what would show, the cut starts just before it instead, so the
 * row still shows why it matched.
 */
function clip(text: string, tokens: string[]): string {
  if (text.length <= SHOWN_CHARS) return text;
  const lower = text.toLowerCase();
  const first = Math.min(...tokens.map((t) => lower.indexOf(t)).filter((i) => i >= 0));
  if (!Number.isFinite(first) || first < SHOWN_CHARS / 2) return text.slice(0, SHOWN_CHARS);
  return "…" + text.slice(first - 20, first - 20 + SHOWN_CHARS);
}

/** Renders `text` with every occurrence of any search term marked. */
function Highlight({ text: full, tokens }: { text: string; tokens: string[] }) {
  const text = full && clip(full, tokens);
  if (tokens.length === 0 || !text) return <>{text}</>;
  const lower = text.toLowerCase();
  // Mark the characters covered by any term, then emit alternating plain/marked runs — this keeps
  // overlapping terms ("cla claude") from producing nested or duplicated marks.
  const hit = new Array<boolean>(text.length).fill(false);
  for (const t of tokens) {
    for (let i = lower.indexOf(t); i !== -1; i = lower.indexOf(t, i + 1)) {
      for (let j = i; j < i + t.length; j++) hit[j] = true;
    }
  }
  const parts: ReactNode[] = [];
  let start = 0;
  for (let i = 1; i <= text.length; i++) {
    if (i === text.length || hit[i] !== hit[start]) {
      const chunk = text.slice(start, i);
      parts.push(
        hit[start] ? (
          <mark key={start} className="rounded bg-amber-300/50 text-inherit dark:bg-amber-400/30">
            {chunk}
          </mark>
        ) : (
          <span key={start}>{chunk}</span>
        )
      );
      start = i;
    }
  }
  return <>{parts}</>;
}

/** When something was last used, as the end of a row says it: "3h ago" this week, the date before that. */
function usedWhen(iso: string): string {
  const when = recentWhen(iso);
  return when === "now" ? "just now" : /^\d+[mhd]$/.test(when) ? `${when} ago` : when;
}

/** A date and time to the minute, with the year only once it isn't this one: "10 Nov, 14:02". */
function dateTime(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const sameYear = t.getFullYear() === new Date().getFullYear();
  return t.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * The line under a row's folder: when the row was last used on the left and, for a session, when it was
 * started on the right. Each one's full time is in its tooltip.
 */
function Times({ used, created }: { used: string | null | undefined; created?: string }) {
  if (!used && !created) return null;
  return (
    <div className="flex gap-3 text-[10px] tabular-nums text-muted-foreground">
      {used && <span title={`Last used: ${new Date(used).toLocaleString()}`}>used {usedWhen(used)}</span>}
      {created && (
        <span title={`Created: ${new Date(created).toLocaleString()}`} className="ml-auto">
          created {dateTime(created)}
        </span>
      )}
    </div>
  );
}

/**
 * When each session was last used: the time of the latest message in its conversation, yours or
 * Claude's — what the session switcher shows beside it (`/api/sessions/last-said`). Fetched for the
 * rows on screen, a request per machine as each page of them is rendered, and once per opening of the
 * dialog. Keyed by session key; null for a session with nothing said, or a machine too old to say.
 */
function useLastUsed(shown: SessionInfo[]): Map<string, string | null> {
  const [used] = useState(() => new Map<string, string | null>());
  const [, bump] = useState(0);
  // For the dialog's lifetime, not each run below: an answer to an earlier page lands while the query is
  // being typed, and still has to draw.
  const open = useRef(true);
  useEffect(() => {
    open.current = true; // again after a StrictMode remount
    return () => {
      open.current = false;
    };
  }, []);
  useEffect(() => {
    const byNode = new Map<string, string[]>();
    for (const s of shown) {
      if (used.has(s.id)) continue;
      // Marked before the answer, so the next page doesn't ask for it again while this one is out.
      used.set(s.id, null);
      if (!s.claudeSessionId) continue;
      const node = splitSessionKey(s.id).node ?? "";
      byNode.set(node, [...(byNode.get(node) ?? []), s.id]);
    }
    for (const keys of byNode.values()) {
      apiForKey(keys[0])
        .getLastSaid(keys.map((k) => splitSessionKey(k).id))
        .then((said) => {
          for (const k of keys) used.set(k, said[splitSessionKey(k).id]?.time ?? null);
          if (open.current) bump((n) => n + 1);
        })
        .catch(() => {}); // an older machine: its rows say when they were created, and no more
    }
  }, [shown, used]);
  return used;
}

/** The project a row's folder belongs to, beside its name. */
function ProjectLabel({ project, tokens }: { project: Project; tokens: string[] }) {
  return (
    <span
      title={`Project: ${project.name}`}
      className="flex min-w-0 shrink items-center gap-1 text-xs text-muted-foreground"
    >
      <ProjectGlyph project={project} className="size-3 shrink-0" />
      <span className="truncate">
        <Highlight text={project.name} tokens={tokens} />
      </span>
    </span>
  );
}

/** Small uppercase divider above each result section. */
function SectionLabel({ children, count }: { children: ReactNode; count: number }) {
  return (
    <div className="flex items-center gap-2 px-3 pb-1 pt-3 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
      <span>{children}</span>
      <span className="rounded bg-muted px-1">{count}</span>
    </div>
  );
}

const rowClass = (active: boolean) =>
  cn(
    "flex w-full cursor-pointer flex-col gap-1 rounded-md px-2.5 py-2 text-left text-sm",
    active && "bg-accent"
  );

/**
 * One live session's row. Memoized, with stable callbacks from the dialog, so moving the highlight
 * re-renders only the two rows it moves between rather than the whole list.
 */
const SessionRow = memo(function SessionRow({
  session: s,
  hitKey,
  tokens,
  active,
  current,
  nodeName,
  project,
  lastUsed,
  said,
  onHover,
  onActivate,
}: {
  session: SessionInfo;
  hitKey: string;
  tokens: string[];
  active: boolean;
  current: boolean;
  /** When its conversation last had a message; null when unknown (yet). */
  lastUsed: string | null;
  /**
   * The line of its conversation (name or prompt), or of its notes, that the query matched, when the
   * fields above don't explain the hit on their own; null otherwise.
   */
  said: Said | null;
  /** The machine's name for a peer's session; null for this machine's. */
  nodeName: string | null;
  /** The project its folder belongs to; null for none. */
  project: Project | null;
  onHover: (hitKey: string) => void;
  onActivate: (h: Hit) => void;
}) {
  const color = sessionColor(s.color);
  const restorable = s.state === "Restorable";
  return (
    <div
      data-hit={hitKey}
      role="button"
      tabIndex={-1}
      onMouseEnter={() => onHover(hitKey)}
      onClick={() => onActivate({ kind: "session", session: s })}
      className={rowClass(active)}
      title={restorable ? "Open this closed session — files, diff, and Reopen" : "Open this session"}
    >
      <div className="flex items-center gap-1.5">
        <span
          aria-hidden
          className={cn(
            "size-2 shrink-0 rounded-full",
            s.state === "Running" ? "bg-emerald-500" : "bg-muted-foreground/40"
          )}
          style={color ? { backgroundColor: color } : undefined}
        />
        <span className={cn("truncate font-medium", s.state !== "Running" && "text-muted-foreground")}>
          <Highlight text={s.name} tokens={tokens} />
        </span>
        {project && <ProjectLabel project={project} tokens={tokens} />}
        {s.remoteControl && (
          <Radio className="size-3 shrink-0 text-muted-foreground" aria-label="remote control" />
        )}
        {current && (
          <Badge variant="secondary" className="shrink-0">
            current
          </Badge>
        )}
        {/* What the row is, not what activating it does — that is "open", the same as
            every other row here. The word matches the badge the session header shows
            and the sidebar's own tooltip, so one state has one name. */}
        {restorable && <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">closed</span>}
      </div>
      <div className="flex flex-col gap-0.5 pl-3.5">
        {said && <SaidLine said={said} tokens={tokens} />}
        <span className="truncate font-mono text-[10px] text-muted-foreground">
          {nodeName !== null && (
            <>
              <Highlight text={nodeName} tokens={tokens} />
              {" · "}
            </>
          )}
          <Highlight text={s.workingDirectory} tokens={tokens} />
        </span>
        <Times used={lastUsed} created={s.createdAt} />
      </div>
    </div>
  );
});

/** One recent launch preset's row; memoized for the same reason as SessionRow. */
const RecentRow = memo(function RecentRow({
  recent: r,
  hitKey,
  tokens,
  active,
  project,
  said,
  onHover,
  onActivate,
}: {
  recent: RecentSession;
  hitKey: string;
  tokens: string[];
  active: boolean;
  /** The project its folder belongs to; null for none. */
  project: Project | null;
  /** The line of its notes the query matched, when its own fields don't explain the hit; null otherwise. */
  said: Said | null;
  onHover: (hitKey: string) => void;
  onActivate: (h: Hit) => void;
}) {
  return (
    <div
      data-hit={hitKey}
      role="button"
      tabIndex={-1}
      onMouseEnter={() => onHover(hitKey)}
      onClick={() => onActivate({ kind: "recent", recent: r })}
      className={rowClass(active)}
      title="Adjust and create a session from this preset"
    >
      <div className="flex items-center gap-1.5">
        <span className="truncate font-medium">
          <Highlight text={recentLabel(r)} tokens={tokens} />
        </span>
        {project && <ProjectLabel project={project} tokens={tokens} />}
        <Badge variant="secondary" className="shrink-0 capitalize">
          {r.model || "default"}
        </Badge>
        {r.remoteControl && (
          <Radio className="size-3 shrink-0 text-muted-foreground" aria-label="remote control" />
        )}
      </div>
      {r.command && (
        <span className="flex items-start gap-1 truncate text-[10px] text-muted-foreground">
          <Terminal className="mt-0.5 size-2.5 shrink-0" />
          <span className="truncate">
            <Highlight text={r.command} tokens={tokens} />
          </span>
        </span>
      )}
      {said && <SaidLine said={said} tokens={tokens} />}
      <div className="flex flex-col gap-0.5">
        <span className="truncate font-mono text-[10px] text-muted-foreground">
          <Highlight text={r.workingDirectory} tokens={tokens} />
        </span>
        <Times used={r.lastUsedAt} />
      </div>
    </div>
  );
});

/**
 * One Claude Code conversation that no session here holds; memoized for the same reason as SessionRow.
 * Activating it opens the New Session dialog set to resume it.
 */
const ConversationRow = memo(function ConversationRow({
  conversation: c,
  hitKey,
  tokens,
  active,
  project,
  onHover,
  onActivate,
}: {
  conversation: ClaudeConversation;
  hitKey: string;
  tokens: string[];
  active: boolean;
  /** The project its folder belongs to; null for none. */
  project: Project | null;
  onHover: (hitKey: string) => void;
  onActivate: (h: Hit) => void;
}) {
  // The opening prompt is shown under the name only when the name isn't already it.
  const opening = c.title ? c.firstPrompt : null;
  const latest = c.lastPrompt && c.lastPrompt !== c.firstPrompt ? c.lastPrompt : null;
  return (
    <div
      data-hit={hitKey}
      role="button"
      tabIndex={-1}
      onMouseEnter={() => onHover(hitKey)}
      onClick={() => onActivate({ kind: "conversation", conversation: c })}
      className={rowClass(active)}
      title={`Resume this Claude Code conversation in a new session (claude --resume ${c.id})`}
    >
      <div className="flex items-center gap-1.5">
        <History className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate font-medium">
          <Highlight text={conversationLabel(c)} tokens={tokens} />
        </span>
        {project && <ProjectLabel project={project} tokens={tokens} />}
        {c.gitBranch && c.gitBranch !== "HEAD" && (
          <span className="flex min-w-0 shrink items-center gap-0.5 text-[10px] text-muted-foreground">
            <GitBranch className="size-2.5 shrink-0" aria-hidden />
            <span className="truncate">
              <Highlight text={c.gitBranch} tokens={tokens} />
            </span>
          </span>
        )}
      </div>
      <div className="flex flex-col gap-0.5 pl-4.5">
        {opening && (
          <span className="truncate text-[11px] text-muted-foreground">
            <Highlight text={opening} tokens={tokens} />
          </span>
        )}
        {latest && (
          <span className="truncate text-[11px] text-muted-foreground" title="The latest prompt">
            {"… "}
            <Highlight text={latest} tokens={tokens} />
          </span>
        )}
        <span className="truncate font-mono text-[10px] text-muted-foreground">
          <Highlight text={c.workingDirectory} tokens={tokens} />
        </span>
        <Times used={c.updatedAt} created={c.startedAt ?? undefined} />
      </div>
    </div>
  );
});

/**
 * Claude Code's conversations on this machine, fetched once per opening of the dialog. Null while the
 * answer is out; empty when it failed (an older server).
 */
function useConversations(): ClaudeConversation[] | null {
  // The node the dialog is shown for, which is the one a picked conversation is resumed on too.
  const api = useApi();
  const [all, setAll] = useState<ClaudeConversation[] | null>(null);
  useEffect(() => {
    let gone = false;
    api
      .getClaudeConversations()
      .then((list) => !gone && setAll(list))
      .catch(() => !gone && setAll([]));
    return () => {
      gone = true;
    };
  }, [api]);
  return all;
}

/** A line that explains a hit its own fields don't: from its conversation, or from its notes. */
interface Said {
  line: string;
  notes: boolean;
}

function SaidLine({ said, tokens }: { said: Said; tokens: string[] }) {
  return (
    <span
      className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground"
      title={said.notes ? "From its notes" : "From its conversation"}
    >
      {said.notes && <NotebookPen className="size-2.5 shrink-0" />}
      <span className="truncate">
        <Highlight text={said.line} tokens={tokens} />
      </span>
    </span>
  );
}

/**
 * The line to show under a row's name: of its conversation's name and prompts, then of its notes, the
 * one holding the most of the terms its own fields don't. Null when its fields already explain the hit.
 */
function saidFor(
  conversation: ClaudeConversation | undefined,
  notes: string | undefined,
  ownHay: string,
  tokens: string[]
): Said | null {
  if ((!conversation && !notes) || tokens.length === 0) return null;
  const missing = tokens.filter((t) => !ownHay.includes(t));
  if (missing.length === 0) return null;
  let best: Said | null = null;
  let most = 0;
  const consider = (line: string | null | undefined, fromNotes: boolean) => {
    if (!line) return;
    const lower = line.toLowerCase();
    const n = missing.filter((t) => lower.includes(t)).length;
    if (n > most) {
      most = n;
      best = { line: line.trim(), notes: fromNotes };
    }
  };
  if (conversation) for (const line of [conversation.title, conversation.firstPrompt, conversation.lastPrompt]) consider(line, false);
  if (notes) for (const line of notes.split("\n")) consider(line, true);
  return best;
}

/**
 * Every note kept in this machine's sessions' and Recent entries' folders, fetched once per opening of
 * the dialog as the conversations are. Empty while the answer is out, and when it failed (an older server).
 */
function useNotesIndex(): NotesIndex | null {
  const api = useApi();
  const [index, setIndex] = useState<NotesIndex | null>(null);
  useEffect(() => {
    let gone = false;
    api
      .getNotesIndex()
      .then((x) => !gone && setIndex(x))
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [api]);
  return index;
}

/**
 * Search popup over the sidebar's two lists, live sessions and recent launch presets, plus every Claude
 * Code conversation on this machine that neither holds. Matching is a
 * plain all-terms substring search over exactly the fields each row shows, so every hit is visibly
 * explained by the highlighting. A session also matches on its conversation's name and prompts, and
 * when one of those is what matched, its row shows that line. Activating a hit opens the session — a
 * closed one included, on its files, with the button that reopens it where the terminal would be — or,
 * for a recent preset or a conversation, opens the New Session dialog prefilled from it. Either way
 * the popup closes.
 *
 * The sessions are every machine's: a peer's carry their `nodeId`, are found by its name too, and say
 * which machine they are on. Each session's `id` here is its sessionKey, which is what `onSelect` gets.
 */
export function SessionSearchDialog({
  sessions,
  nodeNames,
  sessionProjects,
  projects,
  recents,
  activeId,
  onSelect,
  onReuse,
  onClose,
}: {
  sessions: SessionInfo[];
  /** The peers' names, by node id. */
  nodeNames?: Record<string, string>;
  /** Each session's project, by session key; a session in no project is absent. */
  sessionProjects?: Record<string, Project>;
  /** This machine's projects, which its recents' folders are filed under. */
  projects?: Project[];
  recents: RecentSession[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onReuse: (r: RecentSession) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  // The highlighted row's hit key; null for the first row.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const listRef = useRef<HTMLDivElement>(null);
  // A state ref rather than useRef: the dialog's portal mounts its content a render after this one,
  // so the observer below has to run again once the row exists.
  const [moreEl, setMoreEl] = useState<HTMLDivElement | null>(null);

  const allConversations = useConversations();
  // This machine's notes: a session is found by what its notes say, and a Recent entry by its
  // conversation's notes, which outlive the session that took them.
  const notesIndex = useNotesIndex();
  const notesBySession = useMemo(
    () => new Map((notesIndex?.sessions ?? []).map((n) => [n.id, n.text])),
    [notesIndex]
  );
  const notesByConversation = useMemo(
    () =>
      new Map(
        (notesIndex?.conversations ?? []).map((n) => [`${n.folder.toLowerCase()}\n${n.conversation}`, n.text])
      ),
    [notesIndex]
  );
  // This machine's sessions' conversations, by Claude's id. A session is found by what was said in its
  // conversation too, which matters most for the closed ones: their name is often all there is to go on.
  const conversationById = useMemo(
    () => new Map((allConversations ?? []).map((c) => [c.id, c])),
    [allConversations]
  );

  // The haystacks are built once per list rather than on every keystroke.
  const sessionIndex = useMemo(
    () =>
      sessions.map((s) => {
        const own = haystack([s.name, s.workingDirectory, s.nodeId ? nodeNames?.[s.nodeId] : null, sessionProjects?.[s.id]?.name]);
        const conversation = !s.nodeId && s.claudeSessionId ? conversationById.get(s.claudeSessionId) : undefined;
        const said = conversation
          ? haystack([conversation.title, conversation.firstPrompt, conversation.lastPrompt])
          : "";
        const notes = !s.nodeId ? notesBySession.get(s.id) : undefined;
        return { s, own, conversation, notes, hay: haystack([own, said, notes]) };
      }),
    [sessions, nodeNames, sessionProjects, conversationById, notesBySession]
  );
  const recentIndex = useMemo(
    () =>
      recents.map((r) => {
        const project = projectForDir(r.workingDirectory, projects ?? []);
        const own = haystack([recentLabel(r), r.name, r.workingDirectory, r.command, r.model, project?.name]);
        const notes = r.claudeSessionId
          ? notesByConversation.get(`${r.workingDirectory.toLowerCase()}\n${r.claudeSessionId}`)
          : undefined;
        return { r, project, own, notes, hay: haystack([own, notes]) };
      }),
    [recents, projects, notesByConversation]
  );
  const recentEntry = useMemo(() => new Map(recentIndex.map((x) => [x.r, x])), [recentIndex]);
  const recentProject = useMemo(() => new Map(recentIndex.map((x) => [x.r, x.project])), [recentIndex]);
  // The conversations no session holds, which get rows of their own; a held one is found as its session,
  // and listing it again would offer a second session on the same conversation.
  const conversations = useMemo(() => {
    if (!allConversations) return null;
    const held = new Set(sessions.filter((s) => !s.nodeId && s.claudeSessionId).map((s) => s.claudeSessionId));
    return allConversations.filter((c) => !held.has(c.id));
  }, [allConversations, sessions]);
  const conversationIndex = useMemo(
    () =>
      (conversations ?? []).map((c) => {
        const project = projectForDir(c.workingDirectory, projects ?? []);
        return {
          c,
          project,
          hay: haystack([c.title, c.firstPrompt, c.lastPrompt, c.workingDirectory, c.gitBranch, c.id, project?.name]),
        };
      }),
    [conversations, projects]
  );
  const conversationProject = useMemo(
    () => new Map(conversationIndex.map((x) => [x.c.id, x.project])),
    [conversationIndex]
  );

  const tokens = useMemo(() => tokenize(query), [query]);
  const sessionHits = useMemo(
    () => sessionIndex.filter((x) => matches(tokens, x.hay)).map((x) => x.s),
    [sessionIndex, tokens]
  );
  // What each shown session's row says from its conversation, for a hit its own fields don't explain.
  const sessionEntry = useMemo(() => new Map(sessionIndex.map((x) => [x.s.id, x])), [sessionIndex]);
  const recentHits = useMemo(
    () => recentIndex.filter((x) => matches(tokens, x.hay)).map((x) => x.r),
    [recentIndex, tokens]
  );
  const conversationHits = useMemo(
    () => conversationIndex.filter((x) => matches(tokens, x.hay)).map((x) => x.c),
    [conversationIndex, tokens]
  );
  // Only the first `limit` hits — sessions, then recents, then conversations — are rendered (and
  // reachable by the arrows); the rest come in as the list is scrolled to its end.
  const shownSessions = useMemo(() => sessionHits.slice(0, limit), [sessionHits, limit]);
  const shownRecents = useMemo(
    () => recentHits.slice(0, Math.max(0, limit - sessionHits.length)),
    [recentHits, limit, sessionHits.length]
  );
  const shownConversations = useMemo(
    () => conversationHits.slice(0, Math.max(0, limit - sessionHits.length - recentHits.length)),
    [conversationHits, limit, sessionHits.length, recentHits.length]
  );
  const lastUsed = useLastUsed(shownSessions);
  const total = sessionHits.length + recentHits.length + conversationHits.length;
  const hidden = total - shownSessions.length - shownRecents.length - shownConversations.length;
  const hits: (Hit & { key: string })[] = useMemo(
    () => [
      ...shownSessions.map((session) => ({ kind: "session" as const, session, key: sessionHitKey(session) })),
      ...shownRecents.map((recent, i) => ({ kind: "recent" as const, recent, key: recentHitKey(i) })),
      ...shownConversations.map((conversation) => ({
        kind: "conversation" as const,
        conversation,
        key: conversationHitKey(conversation),
      })),
    ],
    [shownSessions, shownRecents, shownConversations]
  );

  // The highlighted row: the first when nothing is, or when the one that was has left the list.
  const cursor = hits.length === 0 ? -1 : Math.max(0, hits.findIndex((h) => h.key === activeKey));
  const cursorKey = cursor >= 0 ? hits[cursor].key : null;

  // Keep the highlighted row visible while arrowing through a long list.
  useEffect(() => {
    if (cursorKey === null) return;
    listRef.current?.querySelector(`[data-hit="${CSS.escape(cursorKey)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursorKey]);

  // Render the next page once scrolling brings the end of the list near (the arrows extend it
  // themselves, in onKeyDown). Re-observed after each page, so a page that still leaves the end in view
  // is followed straight away by the next.
  useEffect(() => {
    if (!moreEl) return;
    const io = new IntersectionObserver(
      ([e]) => e.isIntersecting && setLimit((l) => l + PAGE),
      { root: listRef.current, rootMargin: "200px" }
    );
    io.observe(moreEl);
    return () => io.disconnect();
  }, [moreEl, limit]);

  // The rows take these as stable callbacks, so they stay memoized while the parent's props change.
  const propsRef = useRef({ onClose, onSelect, onReuse });
  propsRef.current = { onClose, onSelect, onReuse };
  const activate = useCallback((h: Hit) => {
    const { onClose, onSelect, onReuse } = propsRef.current;
    onClose();
    if (h.kind === "recent") onReuse(h.recent);
    else if (h.kind === "conversation") onReuse(presetFromConversation(h.conversation));
    else onSelect(h.session.id);
  }, []);

  function onQueryChange(q: string) {
    setQuery(q);
    setActiveKey(null);
    setLimit(PAGE);
    // Back to the top, where the cursor is — a list scrolled down a later page would otherwise leave it
    // off-screen, as scrolling into view only follows a cursor that moves.
    listRef.current?.scrollTo({ top: 0 });
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey)) {
      e.preventDefault();
      // Off the last shown row, on to the next one rather than back round to the first.
      if (cursor === hits.length - 1 && hidden > 0) {
        const next = cursor + 1;
        setLimit((l) => l + PAGE);
        setActiveKey(
          next < sessionHits.length
            ? sessionHitKey(sessionHits[next])
            : next < sessionHits.length + recentHits.length
              ? recentHitKey(next - sessionHits.length)
              : conversationHitKey(conversationHits[next - sessionHits.length - recentHits.length])
        );
      } else if (hits.length) setActiveKey(hits[(cursor + 1) % hits.length].key);
    } else if (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey)) {
      e.preventDefault();
      if (hits.length) setActiveKey(hits[(cursor + hits.length - 1) % hits.length].key);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (cursor >= 0) activate(hits[cursor]);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="top-[10%] max-w-xl translate-y-0 gap-0 p-0"
        onKeyDown={onKeyDown}
      >
        <DialogTitle className="sr-only">Search sessions</DialogTitle>
        <DialogDescription className="sr-only">
          Search live sessions, recent session presets and Claude Code conversations by name, project,
          folder or prompt.
        </DialogDescription>

        <div className="relative border-b p-2 pr-10">
          <Search className="absolute left-4 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            autoFocus
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Search sessions, recents and Claude Code conversations…"
            className="border-0 pl-8 shadow-none focus-visible:ring-0"
            spellCheck={false}
          />
        </div>

        <div ref={listRef} className="max-h-[55vh] overflow-auto px-1 pb-2">
          {total === 0 && conversations !== null && (
            <p className="px-2 py-8 text-center text-xs text-muted-foreground">
              {sessions.length === 0 && recents.length === 0 && conversations.length === 0
                ? "Nothing to search yet"
                : `Nothing matches “${query.trim()}”`}
            </p>
          )}

          {sessionHits.length > 0 && (
            <>
              <SectionLabel count={sessionHits.length}>Sessions</SectionLabel>
              {shownSessions.map((s, i) => (
                <SessionRow
                  key={s.id}
                  session={s}
                  hitKey={sessionHitKey(s)}
                  tokens={tokens}
                  active={i === cursor}
                  current={s.id === activeId}
                  nodeName={s.nodeId ? (nodeNames?.[s.nodeId] ?? "another machine") : null}
                  project={sessionProjects?.[s.id] ?? null}
                  lastUsed={lastUsed.get(s.id) ?? null}
                  said={saidFor(
                    sessionEntry.get(s.id)?.conversation,
                    sessionEntry.get(s.id)?.notes,
                    sessionEntry.get(s.id)?.own ?? "",
                    tokens
                  )}
                  onHover={setActiveKey}
                  onActivate={activate}
                />
              ))}
            </>
          )}

          {shownRecents.length > 0 && (
            <>
              <SectionLabel count={recentHits.length}>Recent</SectionLabel>
              {shownRecents.map((r, i) => {
                return (
                  <RecentRow
                    key={i}
                    recent={r}
                    hitKey={recentHitKey(i)}
                    tokens={tokens}
                    active={shownSessions.length + i === cursor}
                    project={recentProject.get(r) ?? null}
                    said={saidFor(undefined, recentEntry.get(r)?.notes, recentEntry.get(r)?.own ?? "", tokens)}
                    onHover={setActiveKey}
                    onActivate={activate}
                  />
                );
              })}
            </>
          )}

          {shownConversations.length > 0 && (
            <>
              <SectionLabel count={conversationHits.length}>Claude Code</SectionLabel>
              {shownConversations.map((c, i) => (
                <ConversationRow
                  key={c.id}
                  conversation={c}
                  hitKey={conversationHitKey(c)}
                  tokens={tokens}
                  active={shownSessions.length + shownRecents.length + i === cursor}
                  project={conversationProject.get(c.id) ?? null}
                  onHover={setActiveKey}
                  onActivate={activate}
                />
              ))}
            </>
          )}

          {conversations === null && hidden === 0 && (
            <p className="px-3 py-2 text-center text-[10px] text-muted-foreground">
              Reading Claude Code conversations…
            </p>
          )}

          {hidden > 0 && (
            <div ref={setMoreEl} className="px-3 py-2 text-center text-[10px] text-muted-foreground">
              {hidden} more — scroll, or type to narrow
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t px-3 py-1.5 text-[10px] text-muted-foreground">
          <span>↑↓ navigate · ↵ open · esc close</span>
          <span>
            {total} result{total === 1 ? "" : "s"}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
