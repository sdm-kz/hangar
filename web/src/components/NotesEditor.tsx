import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { AlertTriangle, AtSign, Check, Eye, Loader2, Pencil } from "lucide-react";
import { CodeEditor } from "@/components/CodeEditor";
import { Markdown } from "@/components/Markdown";
import { Button } from "@/components/ui/button";
import { steppedZoom, usePersistentZoom, useWheelZoom, ZoomControls, zoomKey } from "@/components/ZoomControls";
import { writeToClipboard } from "@/lib/clipboard";
import { savedAgo, toggleTask, type NotesDocState } from "@/lib/sessionNotes";
import { cn } from "@/lib/utils";

// Edit or Preview, as this browser last left it: a preference, not a fact about any one session's notes.
const MODE_KEY = "hangar.notesMode";
type Mode = "edit" | "preview";

function loadMode(): Mode {
  try {
    return localStorage.getItem(MODE_KEY) === "preview" ? "preview" : "edit";
  } catch {
    return "edit";
  }
}

/** Re-render every so often, so "saved 2 min ago" moves on by itself. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * The session's notes, edited as Markdown or read rendered. Saving is the hook's (lib/sessionNotes.ts):
 * this draws what it holds, says how saving is going, and offers the two ways out of a conflict. In the
 * preview a task's box ticks it in the text, so the notes double as the session's to-do list.
 *
 * It zooms as the chat does — the box in its corner, Ctrl/⌘ with + − 0 while it has the keys, Ctrl/⌘-wheel
 * over it — at one size for every session's notes, kept apart from the chat's: Edit and Preview alike.
 */
export function NotesEditor({
  doc,
  folder,
  autoFocus,
  className,
}: {
  doc: NotesDocState;
  /** The session's folder, which images in the notes are found from. */
  folder?: string;
  autoFocus?: boolean;
  className?: string;
}) {
  const [mode, setModeState] = useState<Mode>(loadMode);
  const setMode = (m: Mode) => {
    setModeState(m);
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {
      /* a preference: fine to lose */
    }
  };
  const now = useNow(30_000);
  const [copied, setCopied] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = usePersistentZoom("notes");
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  // Ahead of the render, so steps that come faster than it (a fast wheel, a held key) each count.
  const stepZoom = useCallback(
    (delta: number) => {
      zoomRef.current = steppedZoom(zoomRef.current, delta);
      setZoom(zoomRef.current);
    },
    [setZoom]
  );
  useWheelZoom(bodyRef, stepZoom);
  const onZoomKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const delta = zoomKey(e);
    if (delta === null) return;
    e.preventDefault();
    if (delta === 0) setZoom(1);
    else stepZoom(delta);
  };
  const loading = doc.status === "loading";
  // Nothing written yet: the preview would be an empty page, so the editor is what shows.
  const shown: Mode = !loading && doc.text.trim() === "" && doc.status !== "conflict" ? "edit" : mode;

  // The boxes GFM draws for tasks are disabled; here a click on one ticks it in the text.
  useEffect(() => {
    if (shown !== "preview") return;
    previewRef.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((box) => {
      box.disabled = false;
      box.classList.add("cursor-pointer");
    });
  });

  const onPreviewClick = (e: MouseEvent<HTMLDivElement>) => {
    const box = e.target as HTMLElement;
    if (!(box instanceof HTMLInputElement) || box.type !== "checkbox") return;
    const item = box.closest<HTMLElement>("li[data-source-start]");
    const line = Number(item?.dataset.sourceStart);
    if (!line) return;
    const next = toggleTask(doc.text, line);
    if (next !== doc.text) doc.setText(next);
  };

  const mention = doc.path ? `@${doc.path}` : null;
  const copyMention = async () => {
    if (!mention || !(await writeToClipboard(mention))) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const status = (() => {
    switch (doc.status) {
      case "loading":
        return <span className="text-muted-foreground">Loading…</span>;
      case "saving":
        return (
          <span className="flex items-center gap-1 text-muted-foreground">
            <Loader2 className="size-3 animate-spin" /> Saving…
          </span>
        );
      case "unsaved":
        return <span className="text-muted-foreground">Unsaved</span>;
      case "error":
        return (
          <button
            type="button"
            className="flex items-center gap-1 text-destructive hover:underline"
            title={doc.error ?? undefined}
            onClick={() => void doc.flush()}
          >
            <AlertTriangle className="size-3" /> Not saved — retry
          </button>
        );
      case "failed":
        return (
          <span className="flex items-center gap-1 text-destructive" title={doc.error ?? undefined}>
            <AlertTriangle className="size-3" /> Could not read the notes
          </span>
        );
      case "conflict":
        return <span className="text-amber-600 dark:text-amber-500">Not saved</span>;
      case "saved":
        return doc.savedAt ? (
          <span className="text-muted-foreground" title={new Date(doc.savedAt).toLocaleString()}>
            Saved · {savedAgo(doc.savedAt, now)}
          </span>
        ) : null;
    }
  })();

  const modeButton = (m: Mode, Icon: typeof Eye, label: string) => (
    <button
      type="button"
      aria-pressed={shown === m}
      onClick={() => setMode(m)}
      disabled={loading}
      className={cn(
        "flex h-6 items-center gap-1 rounded-[3px] px-2 transition-colors",
        shown === m ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"
      )}
    >
      <Icon className="size-3.5" />
      {label}
    </button>
  );

  return (
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", className)}>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b px-2 text-xs">
        <span className="inline-flex items-center gap-px rounded border p-px">
          {modeButton("edit", Pencil, "Edit")}
          {modeButton("preview", Eye, "Preview")}
        </span>
        {mention && (
          <button
            type="button"
            onClick={() => void copyMention()}
            title={`Copy ${mention} — paste it in a message to have Claude read the notes`}
            className="flex min-w-0 items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {copied ? <Check className="size-3.5 shrink-0 text-emerald-500" /> : <AtSign className="size-3.5 shrink-0" />}
            <span className="hidden truncate font-mono text-[11px] sm:inline">{doc.path}</span>
          </button>
        )}
        <span className="ml-auto shrink-0">{status}</span>
      </div>

      {doc.status === "conflict" && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-amber-500/10 px-3 py-1.5 text-xs">
          <AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-500" />
          <span className="min-w-0 flex-1">
            Changed on another device (or by Claude) since you started typing. Your edits are not saved yet.
          </span>
          <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={doc.takeTheirs}>
            Load theirs
          </Button>
          <Button size="sm" className="h-6 px-2 text-xs" onClick={doc.keepMine}>
            Keep mine
          </Button>
        </div>
      )}

      {/* relative: the zoom box sits in its corner. */}
      <div ref={bodyRef} onKeyDown={onZoomKey} className="relative min-h-0 flex-1">
        {loading ? (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
          </div>
        ) : doc.status === "failed" ? (
          <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
            {doc.error ?? "Could not read the notes."}
          </div>
        ) : shown === "edit" ? (
          <CodeEditor
            name="notes.md"
            value={doc.text}
            onChange={doc.setText}
            wrap
            zoom={zoom}
            autoFocus={autoFocus}
            placeholder={
              "Notes on this session: what is left to do, what to ask about, where you left off.\n\n" +
              "Markdown. - [ ] makes a task you can tick in the preview. Saved as you type, " +
              "and still here once the session is stopped."
            }
          />
        ) : (
          // Focusable, so the zoom keys reach it once it is clicked: a rendered page has no caret to hold them.
          <div tabIndex={-1} className="h-full overflow-auto outline-none">
            <div
              ref={previewRef}
              onClick={onPreviewClick}
              style={{ zoom }}
              className="prose prose-sm max-w-none break-words p-4 dark:prose-invert prose-pre:bg-muted prose-pre:text-foreground"
            >
              <Markdown text={doc.text} dir={folder ? `${folder.replace(/[\\/]+$/, "")}/.hangar/notes` : undefined} sourceLines />
            </div>
          </div>
        )}
        {!loading && doc.status !== "failed" && <ZoomControls zoom={zoom} onChange={setZoom} className="bottom-3 right-3" />}
      </div>
    </div>
  );
}
