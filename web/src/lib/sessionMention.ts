// Finding and ranking the session mention being typed in a message: "#" and the name of another Claude
// session running in Hangar on the same machine. Claude reaches it by that name with its SendMessage tool
// — every session is launched with --name, and a rename is mirrored with /rename — and the system prompt
// Hangar appends tells it what a "#name" is (SessionMentionPrompt on the server). No React.
import type { SessionInfo } from "../types";

// Most sessions the suggestions list at once; the rest are a few more letters away.
export const MAX_SESSION_MENTIONS = 50;

/** The session mention being typed at the caret: where its "#" is, and the name typed so far. */
export interface SessionToken {
  start: number;
  query: string;
}

/**
 * The mention at the caret: a "#" at the start of the text or after a space, then the start of a name —
 * bare (#auth) or opened with a quote, which lets it run on past a space (#"auth ref). The caret is at
 * the end of the word. A heading ("# Title") has a space right after its "#", and a fragment (page#top)
 * has no space before it. Nor is it a caret inside a quoted name already closed further on the line
 * (#"auth| refactor"): that name is whole, and a pick there would put in a second one.
 */
export function sessionToken(text: string, caret: number): SessionToken | null {
  if (caret < text.length && !/\s/.test(text[caret])) return null;
  const m = text.slice(0, caret).match(/(^|\s)#(?:"([^"\n]*)|([^\s#"]*))$/);
  if (!m) return null;
  if (m[2] !== undefined && /^[^\n]*"/.test(text.slice(caret))) return null;
  const typed = m[0].length - m[1].length;
  return { start: caret - typed, query: m[2] ?? m[3] ?? "" };
}

/** Something that could be a session mention, for marking the ones already in the text. */
export const SESSION_WORD = /(^|\s)#[^\s#]/;

/** How a session is written after its "#": a name with a space in it is quoted. */
export function sessionMentionText(name: string): string {
  return /\s/.test(name) ? `"${name}"` : name;
}

/**
 * The sessions a mention can name, from the node's list: the running ones other than the one being
 * written to. One that has ended has nobody to answer.
 */
export function mentionableSessions(sessions: SessionInfo[], selfId: string): SessionInfo[] {
  return sessions.filter((s) => s.id !== selfId && s.state === "Running" && s.name.trim() !== "");
}

/**
 * Sessions that match what follows the "#", best first: the name starts with it, then a word in it does,
 * then the name contains it, then the folder does. Shorter names first, then by name.
 */
export function rankSessions(sessions: SessionInfo[], query: string): SessionInfo[] {
  const q = query.toLowerCase();
  const scored: [number, SessionInfo][] = [];
  for (const s of sessions) {
    const name = s.name.toLowerCase();
    const score = !q || name.startsWith(q)
      ? 0
      : name.split(/[\s\-_./:]+/).some((w) => w.startsWith(q))
        ? 1
        : name.includes(q)
          ? 2
          : q.length > 1 && s.workingDirectory.toLowerCase().includes(q)
            ? 3
            : -1;
    if (score >= 0) scored.push([score, s]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length || a[1].name.localeCompare(b[1].name));
  return scored.slice(0, MAX_SESSION_MENTIONS).map(([, s]) => s);
}

/**
 * The text with `s` in place of the mention being typed (`token`, the caret at `caret`), one space after
 * it: the one already there, or a new one. Returns the new text and where the caret goes.
 */
export function insertSessionMention(
  text: string,
  token: SessionToken,
  caret: number,
  s: SessionInfo
): { text: string; caret: number } {
  const at = Math.min(caret, text.length);
  // A quote typed to open the name is part of what is replaced: the token starts at the "#".
  const inserted = `#${sessionMentionText(s.name)} `;
  return {
    text: text.slice(0, token.start) + inserted + text.slice(at).replace(/^ /, ""),
    caret: token.start + inserted.length,
  };
}

/** Where a running session is mentioned in the text, whole: "#auth" or '#"auth refactor"'. */
export function sessionRanges(text: string, sessions: SessionInfo[]): { start: number; end: number }[] {
  if (!sessions.length) return [];
  const names = new Set(sessions.map((s) => s.name.toLowerCase()));
  const ranges: { start: number; end: number }[] = [];
  for (const m of text.matchAll(/(^|\s)#(?:"([^"\n]+)"|([^\s#"]+))(?=\s|$)/g)) {
    const name = m[2] ?? m[3];
    if (!names.has(name.toLowerCase())) continue;
    const start = (m.index ?? 0) + m[1].length;
    ranges.push({ start, end: start + m[0].length - m[1].length });
  }
  return ranges;
}
