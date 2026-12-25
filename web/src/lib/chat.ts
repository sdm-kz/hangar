import type { AskedCall, ChatChunk, ChatEntry } from "@/types";

/**
 * The chat view's copy of a session's transcript: every entry read so far, and where to read on from.
 * Entries are kept as Claude wrote them; what the chat shows is worked out from them on each render
 * (see {@link chatItems}), since a later line can change what an earlier one means — a tool's result
 * lands under its call, a rewind abandons a branch.
 */
export interface ChatTranscript {
  conversation: string | null;
  offset: number;
  /** The first read started near the end of a long transcript; what came before isn't here. */
  truncated: boolean;
  entries: ChatEntry[];
}

export const EMPTY_TRANSCRIPT: ChatTranscript = { conversation: null, offset: 0, truncated: false, entries: [] };

/** Fold one read into the copy. A reset (a new conversation, a rewritten file) replaces it. */
export function applyChunk(t: ChatTranscript, c: ChatChunk): ChatTranscript {
  if (c.reset || c.conversation !== t.conversation)
    return { conversation: c.conversation, offset: c.offset, truncated: c.truncated, entries: c.entries };
  if (!c.entries.length && c.offset === t.offset) return t;
  return { ...t, offset: c.offset, entries: c.entries.length ? [...t.entries, ...c.entries] : t.entries };
}

/**
 * The entries of the conversation as it stands. A transcript is a tree: each line names its parent.
 * Most of the side branches in it are not abandoned at all — parallel tool calls hang their calls and
 * results off the main line as short dead ends — so everything is kept in file order except what a rewind
 * (Esc Esc) or an edited prompt left behind: a prompt hanging off the live line beside another prompt
 * that is on it, and everything under that prompt. The live line is the walk back from the newest entry.
 */
export function liveBranch(entries: ChatEntry[]): ChatEntry[] {
  let leaf = -1;
  entries = entries.filter((e) => e.kind !== "queue");
  for (let i = entries.length - 1; i >= 0; i--) {
    // A system line counts: a local command (/usage, /model) is written as two of them, chained after
    // the last message.
    if (entries[i].kind !== "other") {
      leaf = i;
      break;
    }
  }
  if (leaf < 0) return entries;
  const index = new Map<string, number>();
  entries.forEach((e, i) => index.set(e.uuid, i));
  const parentOf = (i: number) => {
    const p = entries[i].parent;
    return p ? index.get(p) : undefined;
  };
  const live = new Set<number>();
  let root = leaf;
  for (let at: number | undefined = leaf; at !== undefined && !live.has(at); at = parentOf(at)) {
    live.add(at);
    root = at;
  }
  // A rewind to the very first prompt leaves two prompts with no parent at all, the old and the new:
  // the one the live line starts from is the conversation, the other was abandoned with all under it.
  const rootIsPrompt = entries[root].parent === null && isPrompt(entries[root]);
  // Live entries that a prompt on the live line answers to: the places a rewind can have branched from.
  const forks = new Set<number>();
  for (const i of live) {
    const p = parentOf(i);
    if (p !== undefined && live.has(p) && isPrompt(entries[i])) forks.add(p);
  }
  const abandoned = new Map<number, boolean>();
  const isAbandoned = (i: number): boolean => {
    const path: number[] = [];
    let verdict = false;
    for (let at: number | undefined = i; ; ) {
      if (at === undefined || live.has(at)) break;
      const known = abandoned.get(at);
      if (known !== undefined) {
        verdict = known;
        break;
      }
      if (path.includes(at)) break;
      path.push(at);
      if (rootIsPrompt && entries[at].parent === null) {
        verdict = isPrompt(entries[at]);
        break;
      }
      const p = parentOf(at);
      if (p !== undefined && live.has(p)) {
        verdict = isPrompt(entries[at]) && forks.has(p);
        break;
      }
      at = p;
    }
    for (const k of path) abandoned.set(k, verdict);
    return verdict;
  };
  return entries.filter((_, i) => !isAbandoned(i));
}

/**
 * Something typed: a user line that isn't Claude's bookkeeping or a tool's result. A message Claude read
 * mid-turn isn't one: it is a step of the turn, not a place the conversation was taken up from.
 */
function isPrompt(e: ChatEntry): boolean {
  return e.kind === "user" && !e.meta && !e.queued && !(e.blocks ?? []).some((b) => b.type === "tool_result");
}

/** A message sent while Claude was working, still waiting for it. */
export interface QueuedMessage {
  key: string;
  text: string;
  time: string | null;
}

/**
 * The messages waiting for Claude, replayed from the queue's changes in the order Claude wrote them: a
 * message is added, then taken — as the next prompt, or read mid-turn — or all of them are pulled back
 * into the terminal's input to be edited. What Claude adds for itself (a background task's report, a
 * message from another session) waits there too; only what was typed is shown.
 *
 * What a dequeue took isn't written with it, and it isn't always the oldest: Claude takes by priority,
 * its own items are sometimes queued twice, and a scheduled prompt is taken with no dequeue at all. So
 * what was taken is told by the prompt it became — the first one after it that holds its text — and only
 * a dequeue whose prompt matches nothing takes the oldest.
 */
export function queuedMessages(entries: ChatEntry[]): QueuedMessage[] {
  let queue: QueuedMessage[] = [];
  entries.forEach((e, i) => {
    // One read mid-turn has already left the queue with its remove.
    if (e.kind === "user" && !e.queued) {
      const prompt = promptText(e);
      const at = prompt ? queue.findIndex((q) => promptHas(prompt, q.text)) : -1;
      if (at >= 0) queue.splice(at, 1);
      return;
    }
    if (e.kind !== "queue") return;
    const text = e.blocks?.find((b) => b.type === "text")?.text ?? null;
    switch (e.subtype) {
      case "enqueue":
        if (text !== null) queue.push({ key: e.uuid, text, time: e.time });
        break;
      case "dequeue": {
        // A prompt not written yet comes with the next read, and the dequeue is replayed against it then.
        const prompt = nextPromptText(entries, i);
        if (prompt !== null && !queue.some((q) => promptHas(prompt, q.text))) queue.shift();
        break;
      }
      case "remove": {
        const at = text === null ? 0 : queue.findIndex((q) => q.text === text);
        if (at >= 0) queue.splice(at, 1);
        break;
      }
      case "popAll":
        queue = [];
        break;
    }
  });
  // Claude's own items open with a tag of its own (<task-notification>, <cross-session-message>).
  return queue
    .filter((q) => q.text.trim() && !/^<[a-z]+-[a-z-]+[\s>]/.test(q.text.trimStart()))
    .map((q) => ({ ...q, text: unwrapPasted(q.text).trim() }));
}

/** The text of the first prompt after entry `from` — what a dequeue there was taken as — or null if none is read yet. */
function nextPromptText(entries: ChatEntry[], from: number): string | null {
  for (let i = from + 1; i < entries.length; i++) {
    const text = promptText(entries[i]);
    if (text) return text;
  }
  return null;
}

/**
 * A user line's text — what was said, not a tool's result — or "" for any other line. Claude's own lines
 * count: a scheduled prompt taken from the queue is written as one.
 */
function promptText(e: ChatEntry): string {
  if (e.kind !== "user") return "";
  return (e.blocks ?? []).filter((b) => b.type === "text" && b.text).map((b) => b.text!).join("\n");
}

/** A prompt was made from this queued message: it holds its text, or — a slash command — its name. */
function promptHas(prompt: string, queued: string): boolean {
  const q = queued.trim();
  if (prompt.includes(q)) return true;
  const command = q.match(/^\/(\S+)/);
  return !!command && prompt.includes(`<command-name>/${command[1]}</command-name>`);
}

/** What the chat draws, one item per bubble, card or note. */
export type ChatItem =
  | { kind: "user"; key: string; text: string; images: ChatImageRef[]; time: string | null; queued?: boolean }
  | { kind: "command"; key: string; text: string }
  | { kind: "output"; key: string; text: string }
  | { kind: "notice"; key: string; text: string; tone?: "error" }
  | { kind: "summary"; key: string; text: string }
  | { kind: "assistant"; key: string; text: string; time: string | null }
  | { kind: "thinking"; key: string; text: string }
  | { kind: "tool"; key: string; id: string | null; name: string; input: string | null; result?: ToolResult };

export interface ToolResult {
  text: string;
  isError: boolean;
  images: ChatImageRef[];
}

/**
 * Where one image of the transcript is: its line (start and uuid) and its place among the line's images.
 * `at` and `n` are missing from a node too old to say — the chat then just counts the image.
 */
export interface ChatImageRef {
  uuid: string;
  at?: number;
  n?: number;
}

const imageRef = (e: ChatEntry, n: number | null | undefined): ChatImageRef => ({
  uuid: e.uuid,
  at: e.at ?? undefined,
  n: n ?? undefined,
});

// Colors and styles from a terminal command's output (a /compact's dimmed "Compacted").
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

// Text pasted into Claude's prompt, which it writes wrapped (`<pasted_content id="d2ba">` … `</pasted_content
// id="d2ba">`) and the terminal shows plain.
const PASTED = /\n*<pasted_content(?: id="[^"]*")?>\n?([\s\S]*?)\n?<\/pasted_content(?: id="[^"]*")?>\n*/g;

/** The text as it was sent: what was pasted set off from what was typed around it by a blank line. */
const unwrapPasted = (text: string) => text.replace(PASTED, "\n\n$1\n\n");

const tag = (text: string, name: string) => {
  const m = text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? m[1] : null;
};

/** Two items' plain data — strings, numbers, arrays and objects of them — is the same. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/**
 * The items of a new read, with each one that didn't change kept as the object it was before — and the
 * whole list kept when none did. {@link chatItems} builds every item anew on each read, and a row that is
 * handed a new object draws its Markdown again: a long chat did that for every message, every second
 * Claude worked.
 */
export function keepSameItems(prev: ChatItem[], next: ChatItem[]): ChatItem[] {
  const old = new Map(prev.map((item) => [item.key, item]));
  let changed = prev.length !== next.length;
  const kept = next.map((item, i) => {
    const before = old.get(item.key);
    const keep = before && same(before, item) ? before : item;
    if (keep !== prev[i]) changed = true;
    return keep;
  });
  return changed ? kept : prev;
}

/**
 * The items to draw for a transcript. Claude writes a slash command, its output, a shell escape and a
 * background task's report as user messages wrapped in tags of its own; those become their own kinds of
 * item rather than bubbles that read as something you typed. Bookkeeping Claude adds for itself (meta
 * lines, system reminders, hook summaries) is left out.
 */
export function chatItems(entries: ChatEntry[]): ChatItem[] {
  const items: ChatItem[] = [];
  const tools = new Map<string, Extract<ChatItem, { kind: "tool" }>>();
  for (const e of liveBranch(entries)) {
    const blocks = e.blocks ?? [];
    if (e.kind === "system") {
      const text = blocks.find((b) => b.type === "text")?.text ?? "";
      if (e.subtype === "compact_boundary") items.push({ kind: "notice", key: e.uuid, text: "Conversation compacted" });
      else if (e.subtype === "api_error")
        items.push({ kind: "notice", key: e.uuid, text: text || "API error", tone: "error" });
      else if (e.subtype === "local_command" && text) {
        // The command and its output, in the same tags a command typed into a turn is written with.
        const item = taggedItem(e.uuid, text);
        if (item) items.push(item);
        else if (item === undefined) items.push({ kind: "output", key: e.uuid, text: clean(text) });
      }
      continue;
    }
    if (e.kind === "assistant") {
      blocks.forEach((b, i) => {
        const key = `${e.uuid}:${i}`;
        if (b.type === "text" && b.text?.trim()) items.push({ kind: "assistant", key, text: b.text, time: e.time });
        else if (b.type === "thinking" && b.text?.trim()) items.push({ kind: "thinking", key, text: b.text });
        else if (b.type === "tool_use") {
          const item = { kind: "tool" as const, key, id: b.id ?? null, name: b.name ?? "tool", input: b.input ?? null };
          if (b.id) tools.set(b.id, item);
          items.push(item);
        }
      });
      continue;
    }
    if (e.kind !== "user") continue;
    // Tool results answer a call drawn earlier: they go into its card, not a message of their own.
    for (const b of blocks) {
      if (b.type !== "tool_result" || !b.id) continue;
      const call = tools.get(b.id);
      if (call)
        call.result = {
          text: clean(b.text ?? ""),
          isError: !!b.isError,
          images: (b.images ?? []).map((n) => imageRef(e, n)),
        };
    }
    if (e.meta) continue;
    const text = blocks
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text!)
      .filter((t) => !t.trimStart().startsWith("<system-reminder>"))
      .map(unwrapPasted)
      .join("\n\n");
    const images = blocks.filter((b) => b.type === "image").map((b) => imageRef(e, b.n));
    if (e.compactSummary) {
      items.push({ kind: "summary", key: e.uuid, text });
      continue;
    }
    if (!text.trim() && !images.length) continue;
    const special = taggedItem(e.uuid, text);
    if (special !== undefined) {
      if (special) items.push(special);
      continue;
    }
    items.push({ kind: "user", key: e.uuid, text: text.trim(), images, time: e.time, queued: e.queued });
  }
  return items;
}

/**
 * The card for what Claude is asking when the transcript doesn't have the call yet, or null once it does:
 * Claude Code can hold back a message's lines while the question in it is still open.
 */
export function askedItem(asked: AskedCall | null, entries: ChatEntry[]): Extract<ChatItem, { kind: "tool" }> | null {
  if (!asked) return null;
  // From the end: it is the newest call there is.
  for (let i = entries.length - 1; i >= 0; i--)
    if (entries[i].blocks?.some((b) => b.type === "tool_use" && b.id === asked.id)) return null;
  return { kind: "tool", key: `asked:${asked.id}`, id: asked.id, name: asked.name, input: asked.input };
}

/** A user line Claude wrote itself, in one of its tag formats: the item for it, null to drop it, undefined if it isn't one. */
function taggedItem(key: string, text: string): ChatItem | null | undefined {
  const t = text.trimStart();
  const command = tag(t, "command-name");
  if (command !== null) {
    const args = tag(t, "command-args")?.trim();
    return { kind: "command", key, text: args ? `${command} ${args}` : command };
  }
  for (const name of ["local-command-stdout", "local-command-stderr", "bash-stdout", "bash-stderr"]) {
    if (t.startsWith(`<${name}>`)) {
      const out = clean(tag(t, name) ?? "");
      return out.trim() ? { kind: "output", key, text: out } : null;
    }
  }
  if (t.startsWith("<bash-input>")) return { kind: "command", key, text: `! ${tag(t, "bash-input") ?? ""}` };
  if (t.startsWith("<local-command-caveat>")) return null;
  if (t.startsWith("<task-notification>")) {
    const summary = tag(t, "summary")?.trim();
    return { kind: "notice", key, text: summary ? `Background task: ${summary}` : "A background task finished" };
  }
  if (t.startsWith("[Request interrupted")) return { kind: "notice", key, text: "Interrupted" };
  return undefined;
}

const clean = (text: string) => text.replace(ANSI, "");

/** The part of a tool call worth putting in its card's heading: the command, the file, the pattern. */
export function toolSummary(input: string | null): string {
  if (!input) return "";
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(input);
  } catch {
    return "";
  }
  if (!o || typeof o !== "object") return "";
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof o[k] === "string" && o[k]) return o[k] as string;
    return null;
  };
  const s =
    pick("command", "file_path", "notebook_path", "pattern", "url", "query", "description", "prompt", "skill") ??
    Object.values(o).find((v): v is string => typeof v === "string") ??
    "";
  return s.split("\n")[0];
}

/** What Claude handed the user with a SendUserFile call: the files' paths and the words it sent them with. */
export interface SentFiles {
  /** As Claude wrote them: absolute, or relative to the session's folder. */
  files: string[];
  caption: string;
}

/** A SendUserFile call's files and caption, or null when its input can't be read (cut short, or not that tool's). */
export function sentFiles(input: string | null): SentFiles | null {
  if (!input) return null;
  let o: unknown;
  try {
    o = JSON.parse(input);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object") return null;
  const { files, caption } = o as { files?: unknown; caption?: unknown };
  if (!Array.isArray(files)) return null;
  const paths = files.filter((f): f is string => typeof f === "string" && !!f.trim());
  if (!paths.length) return null;
  return { files: paths, caption: typeof caption === "string" ? caption.trim() : "" };
}

/** A tool call's input as something to read: the JSON pretty-printed, or as it came when it was cut short. */
export function prettyInput(input: string | null): string {
  if (!input) return "";
  try {
    return JSON.stringify(JSON.parse(input), null, 2);
  } catch {
    return input;
  }
}
