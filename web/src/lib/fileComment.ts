// A comment on text selected in an open file, for the session's Claude: which file, which of its lines,
// the text itself, and what was said about it. It goes to Claude as a message of its own, or into the
// chat's message box to go with whatever else is written there (see FilePreview in FileBrowser).
import { fence, lang } from "./prReview";

/** What a selection in a file's preview covers. */
export interface FileCommentTarget {
  /** As Claude can find it: relative to the session's folder, or absolute when the file is outside it. */
  path: string;
  /** The lines, counted from 1; absent when the preview could not tell. */
  start?: number;
  end?: number;
  /** The selected text, as it reads. */
  text: string;
  /** Picked out of a rendered document, so the text is the document's words, not its source. */
  rendered: boolean;
}

/** The element a selection endpoint is in — a text node's parent, or the node itself. */
function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

/** Which line of `el`'s text a point in it falls on, counted from 1. */
function lineIn(el: Element, node: Node, offset: number): number {
  const before = document.createRange();
  before.selectNodeContents(el);
  before.setEnd(node, offset);
  return (before.toString().match(/\n/g)?.length ?? 0) + 1;
}

/**
 * The source line a point in a rendered Markdown document stands on (see Markdown's `sourceLines`): the
 * first line of the block it is in for the start of a selection, the last for its end. In a fenced code
 * block, whose lines are the source's own, the very line.
 */
function sourceLine(node: Node, offset: number, edge: "start" | "end"): number | undefined {
  const el = elementOf(node)?.closest<HTMLElement>("[data-source-start]");
  if (!el) return undefined;
  const code = el.tagName === "CODE" && el.parentElement?.tagName === "PRE" ? el : null;
  // The fence itself is the block's first line; its code starts on the next.
  if (code && code.contains(node)) return Number(el.dataset.sourceStart) + lineIn(code, node, offset);
  return Number(edge === "start" ? el.dataset.sourceStart : el.dataset.sourceEnd) || undefined;
}

/**
 * What a selection in a file's preview is a comment on, or null when it is nothing to comment on: empty,
 * or outside `box`. `rendered` is a rendered Markdown document, which marks its blocks with the lines they
 * came from; otherwise the text is the file's to the character (see CodeLines), so its lines are counted.
 */
export function pickFileText(
  range: Range,
  box: HTMLElement,
  path: string,
  rendered: boolean
): FileCommentTarget | null {
  if (range.collapsed || !box.contains(range.commonAncestorContainer)) return null;
  const raw = range.toString();
  if (!raw.trim()) return null;
  const text = raw.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
  let start: number | undefined;
  let end: number | undefined;
  if (rendered) {
    start = sourceLine(range.startContainer, range.startOffset, "start");
    end = sourceLine(range.endContainer, range.endOffset, "end");
  } else {
    const pre = elementOf(range.commonAncestorContainer)?.closest("pre") ?? box.querySelector("pre");
    if (pre) {
      // A drag from above or below the text starts (or ends) it at the file's first (or last) line.
      start = pre.contains(range.startContainer) ? lineIn(pre, range.startContainer, range.startOffset) : 1;
      end = pre.contains(range.endContainer)
        ? lineIn(pre, range.endContainer, range.endOffset)
        : (pre.textContent?.match(/\n/g)?.length ?? 0) + 1;
      // A selection that takes in a line's end ("\n") starts on the next line; one that runs on to the
      // start of the next line (a triple-click) ends on the line before it.
      if (raw.startsWith("\n")) start += raw.match(/^\n+/)![0].length;
      if (raw.endsWith("\n")) end -= raw.match(/\n+$/)![0].length;
    }
  }
  if (start !== undefined && end !== undefined && end < start) end = start;
  return { path, start, end, text, rendered };
}

/** "`docs/a.md` lines 10–14", or the file alone when its lines are not known. */
export function fileCommentWhere(t: FileCommentTarget): string {
  if (t.start === undefined) return `\`${t.path}\``;
  const end = t.end ?? t.start;
  return `\`${t.path}\` ${end === t.start ? `line ${t.start}` : `lines ${t.start}–${end}`}`;
}

/** "docs/a.md:10–14", for the comment card's header. */
export function fileCommentLabel(t: FileCommentTarget): string {
  if (t.start === undefined) return t.path;
  const end = t.end ?? t.start;
  return `${t.path}:${end === t.start ? t.start : `${t.start}–${end}`}`;
}

/**
 * The comment as Claude is sent it: where, the text, and what was said. A rendered document's words are
 * quoted; a file's own text is fenced, in its language, so it reads as the code it is.
 */
export function fileCommentMessage(t: FileCommentTarget, body: string): string {
  const f = fence(t.text);
  const quoted = t.rendered
    ? t.text
        .split("\n")
        .map((l) => (l.trim() ? `> ${l.trimEnd()}` : ">"))
        .join("\n")
    : `${f}${lang(t.path)}\n${t.text}\n${f}`;
  return `Comment on ${fileCommentWhere(t)}:\n\n${quoted}\n\n${body.trim()}`;
}
