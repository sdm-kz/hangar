// Finding and ranking the slash command being typed in a message. No React and no imports through "@": the
// tray app's message box uses it too (as "@web/lib/slash"), with its own list and its own way of reading
// the commands.
import type { SlashCommand } from "../types";

// Most slash commands the suggestions list at once; the rest are a few more letters away.
export const MAX_SUGGESTIONS = 50;

/** The slash command being typed at the caret: where its "/" is, and what follows it so far. */
export interface SlashToken {
  start: number;
  query: string;
}

/**
 * The command at the caret: a "/" at the start of the text or after a space, then the start of a name,
 * with the caret at the end of the word. Anywhere in the text, so a command can be asked for mid-sentence
 * ("then run /review"). A path (/usr/bin, C:/x) has another slash in it, or no space before it.
 */
export function slashToken(text: string, caret: number): SlashToken | null {
  if (caret < text.length && !/\s/.test(text[caret])) return null;
  const m = text.slice(0, caret).match(/(^|\s)\/([^\s/]*)$/);
  return m ? { start: caret - m[2].length - 1, query: m[2] } : null;
}

/** Something that could be a command: a "/" at the start or after a space, and a name. */
export const SLASH_WORD = /(^|\s)\/[^\s/]/;

/** Where a known command stands in the text, whole: "/review" in "then /review it", not "/rev" or "/usr/bin". */
export interface SlashRange {
  start: number;
  end: number;
}

export function commandRanges(text: string, commands: SlashCommand[]): SlashRange[] {
  if (!commands.length) return [];
  const names = new Set(commands.map((c) => c.name.toLowerCase()));
  const ranges: SlashRange[] = [];
  for (const m of text.matchAll(/(^|\s)\/([^\s/]+)(?=\s|$)/g)) {
    if (!names.has(m[2].toLowerCase())) continue;
    const start = (m.index ?? 0) + m[1].length;
    ranges.push({ start, end: start + 1 + m[2].length });
  }
  return ranges;
}

/** The command's name, or a plugin command's own part, starts with what was typed. */
export function startsWithQuery(c: SlashCommand, query: string): boolean {
  const name = c.name.toLowerCase();
  const q = query.toLowerCase();
  return name.startsWith(q) || name.slice(name.indexOf(":") + 1).startsWith(q);
}

/**
 * Commands that match what follows the slash, best first: the name starts with it, then a plugin
 * command's own part does (design:critique for "crit"), then the name contains it, then the description.
 */
export function rankCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const q = query.toLowerCase();
  const scored: [number, SlashCommand][] = [];
  for (const c of commands) {
    const name = c.name.toLowerCase();
    const own = name.includes(":") ? name.slice(name.indexOf(":") + 1) : name;
    const score = name.startsWith(q)
      ? 0
      : own.startsWith(q)
        ? 1
        : name.includes(q)
          ? 2
          : q.length > 1 && c.description?.toLowerCase().includes(q)
            ? 3
            : -1;
    if (score >= 0) scored.push([score, c]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length || a[1].name.localeCompare(b[1].name));
  return scored.slice(0, MAX_SUGGESTIONS).map(([, c]) => c);
}

/**
 * The text with `c` in place of the command being typed (`token`, the caret at `caret`), one space after
 * it: the one already there, or a new one. Returns the new text and where the caret goes.
 */
export function insertCommand(
  text: string,
  token: SlashToken,
  caret: number,
  c: SlashCommand
): { text: string; caret: number } {
  const at = Math.min(caret, text.length);
  const inserted = `/${c.name} `;
  return {
    text: text.slice(0, token.start) + inserted + text.slice(at).replace(/^ /, ""),
    caret: token.start + inserted.length,
  };
}

// Most commands offered from one reply: a reply that names more is describing them, not proposing them.
const MAX_SUGGESTED = 3;

/**
 * The slash commands a reply of Claude's proposes running — "to carry on, run `/impl NM-0008`" — to be
 * offered by the message box. Two forms count, and only for a command the session has:
 * - a code span, or a fenced block of one line, that is a command and nothing else: whole, with its
 *   arguments;
 * - a command named in the prose ("then /review it"): the name alone, since where its arguments end
 *   can't be told.
 * In the order the reply names them, each once, the last few when it names more.
 */
export function suggestedCommands(text: string, commands: SlashCommand[]): string[] {
  if (!commands.length || !text.includes("/")) return [];
  const names = new Set(commands.map((c) => c.name.toLowerCase()));
  const known = (line: string) => {
    const m = line.match(/^\/([^\s/]+)(?:\s|$)/);
    return !!m && names.has(m[1].toLowerCase());
  };
  const found: { at: number; command: string }[] = [];
  // Fenced blocks first, then spans in what is left; each is blanked out once read, so the prose scan
  // after them doesn't read a command (or half of one) a second time.
  let prose = text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n {0,3}\1[`~]*[ \t]*$/gm, (all, _f, body: string, at: number) => {
    const line = body.trim();
    if (!line.includes("\n") && known(line)) found.push({ at, command: line.replace(/\s+/g, " ") });
    return " ".repeat(all.length);
  });
  prose = prose.replace(/(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)/g, (all, _t, body: string, at: number) => {
    const line = body.trim();
    if (!line.includes("\n") && known(line)) found.push({ at, command: line.replace(/\s+/g, " ") });
    return " ".repeat(all.length);
  });
  // Bold or a quote around a name in the prose is not part of it, nor the full stop after it — but a
  // plugin command's own colon is (/design:critique).
  for (const m of prose.matchAll(/(^|[\s(*_"'«“])\/([^\s/]+)(?=\s|$)/g)) {
    const name = m[2].replace(/[)*_"'»”.,;:!?]+$/, "");
    if (names.has(name.toLowerCase())) found.push({ at: (m.index ?? 0) + m[1].length, command: `/${name}` });
  }
  found.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { command } of found) {
    const k = command.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(command);
  }
  return out.slice(-MAX_SUGGESTED);
}
