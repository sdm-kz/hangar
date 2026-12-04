import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  FolderOpen,
  History,
  Loader2,
  MessageSquare,
  Search,
  TerminalSquare,
  X,
} from "lucide-react";
import type { ApiError, NewSessionOptions, NewSessionTarget, ProjectChoice } from "@/lib/tauri";
import { projectIcon } from "@web/lib/groupIcons";
import { sessionColor } from "@web/lib/sessionColors";
import { MESSAGE_MIN, PICKER_MIN } from "./Splitter";
import { filterRecents, matchProjects, sortProjects } from "./projectSearch";

export type OptionsState =
  | { kind: "loading" }
  | { kind: "ready"; options: NewSessionOptions }
  | { kind: "error"; error: ApiError | string };

/** The last path segment, for a folder's chip. */
export const folderName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/** How many recent folders show while none is searched for; a search looks through all of them. */
const RECENTS_SHOWN = 8;

/**
 * Where a session started from this capture will run, in place of the session list: its name
 * (optional), whether Hangar opens it on its chat or its terminal, a project (optional), the folder, and
 * a group of that project (optional). The message box above becomes its first prompt, and the picture
 * goes with it.
 *
 * A project offers its folders as one-click picks; any other folder is fine too, and one that no
 * project has yet is linked into the chosen project when the session starts. A folder that is
 * already another project's is refused by the server, which says so.
 */
export function NewSessionPanel(props: {
  state: OptionsState;
  value: NewSessionTarget;
  onChange(v: NewSessionTarget): void;
  onBack(): void;
  onRetry(): void;
  onBrowse(): void;
  folderRef: React.RefObject<HTMLInputElement | null>;
  width: number;
  pickerRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { state, value, onChange } = props;
  const options = state.kind === "ready" ? state.options : null;
  const project = options?.projects.find((p) => p.id === value.projectId) ?? null;
  const set = (patch: Partial<NewSessionTarget>) => onChange({ ...value, ...patch });
  const [recentQuery, setRecentQuery] = useState("");

  // A project's own folders first, then the recent ones it doesn't already list: the latest few, or
  // every one that has what was typed in its path.
  const projectFolders = project?.folders ?? [];
  const otherRecents = (options?.recentFolders ?? []).filter((f) => !projectFolders.some((p) => samePath(p, f)));
  const recents = recentQuery.trim() ? filterRecents(otherRecents, recentQuery) : otherRecents.slice(0, RECENTS_SHOWN);

  return (
    <div
      ref={props.pickerRef}
      style={{ width: props.width, maxWidth: `calc(100% - ${MESSAGE_MIN + 12}px)`, minWidth: PICKER_MIN }}
      className="flex h-full min-h-0 shrink-0 flex-col overflow-hidden rounded-lg border border-border bg-background"
    >
      <div className="flex h-8 items-center gap-1.5 border-b border-border px-1.5">
        <button
          className="flex items-center gap-1 rounded px-1 py-0.5 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={props.onBack}
          title="Back to the running sessions"
        >
          <ArrowLeft size={13} /> Sessions
        </button>
        <span className="truncate text-[12.5px] font-medium">New session</span>
      </div>

      {state.kind === "loading" && (
        <div className="flex flex-1 items-center justify-center gap-2 text-muted-foreground">
          <Loader2 size={14} className="animate-spin" /> Loading projects…
        </div>
      )}
      {state.kind === "error" && (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-muted-foreground">
          {typeof state.error === "string" ? state.error : state.error.message ?? "Could not load the projects."}
          <button className="text-accent hover:underline" onClick={props.onRetry}>
            Try again
          </button>
        </div>
      )}

      {options && (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-2.5 text-[12.5px]">
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">
              Name <span className="text-muted-foreground/70">(optional)</span>
            </span>
            <input
              value={value.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder={value.folder.trim() ? folderName(value.folder.trim()) : "Named after its folder"}
              spellCheck={false}
              className="h-7 min-w-0 rounded-md border border-border bg-background px-2 outline-none placeholder:text-muted-foreground/70 focus:border-accent/70"
            />
          </label>

          <ViewSwitch chat={value.chat} onChange={(chat) => set({ chat })} />

          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground">Project</span>
            <ProjectPicker
              projects={options.projects}
              value={value.projectId}
              onChange={(next) =>
                // A project with one folder has an unambiguous answer; and a group only means
                // something inside its own project.
                set({
                  projectId: next?.id ?? null,
                  groupId: null,
                  folder: next && next.folders.length === 1 ? next.folders[0] : value.folder,
                })
              }
            />
          </div>

          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">Folder</span>
            <div className="flex gap-1">
              <input
                ref={props.folderRef}
                value={value.folder}
                onChange={(e) => set({ folder: e.target.value })}
                placeholder={options.local ? "C:\\path\\to\\project" : "A folder on the server"}
                spellCheck={false}
                className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 font-mono text-[12px] outline-none focus:border-accent/70"
              />
              {options.local && (
                <button
                  className="flex h-7 shrink-0 items-center rounded-md border border-border px-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  onClick={(e) => {
                    e.preventDefault();
                    props.onBrowse();
                  }}
                  title="Browse for a folder"
                >
                  <FolderOpen size={14} />
                </button>
              )}
            </div>
          </label>
          {project && projectFolders.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {projectFolders.map((f) => (
                <Chip key={f} path={f} selected={samePath(f, value.folder)} onPick={() => set({ folder: f })} project={project} />
              ))}
            </div>
          )}

          {otherRecents.length > 0 && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-muted-foreground">Recent</span>
                <div className="flex h-6 min-w-0 flex-1 items-center gap-1 rounded-md border border-border px-1.5 focus-within:border-accent/70">
                  <Search size={12} className="shrink-0 text-muted-foreground" />
                  <input
                    value={recentQuery}
                    onChange={(e) => setRecentQuery(e.target.value)}
                    onKeyDown={(e) => {
                      // Esc clears a search before it leaves the box; Enter takes the one match.
                      if (e.key === "Escape" && recentQuery) {
                        e.preventDefault();
                        e.stopPropagation();
                        setRecentQuery("");
                      } else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && recentQuery.trim() && recents.length === 1) {
                        e.preventDefault();
                        set({ folder: recents[0] });
                      }
                    }}
                    placeholder={`Search ${otherRecents.length} recent folder${otherRecents.length === 1 ? "" : "s"}`}
                    spellCheck={false}
                    aria-label="Search the recent folders"
                    className="h-full min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-muted-foreground/70"
                  />
                  {recentQuery && (
                    <button
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                      onClick={() => setRecentQuery("")}
                      title="Clear the search"
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              </div>
              {recents.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {recents.map((f) => (
                    <Chip key={f} path={f} selected={samePath(f, value.folder)} onPick={() => set({ folder: f })} />
                  ))}
                </div>
              ) : (
                <span className="text-[11.5px] text-muted-foreground">No recent folder matches “{recentQuery.trim()}”.</span>
              )}
            </div>
          )}

          {project && project.groups.length > 0 && (
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">Group</span>
              <select
                value={value.groupId ?? ""}
                onChange={(e) => set({ groupId: e.target.value || null })}
                className="h-7 rounded-md border border-border bg-background px-1.5 outline-none focus:border-accent/70"
              >
                <option value="">None</option>
                {project.groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <p className="mt-auto text-[11.5px] leading-snug text-muted-foreground">
            The message becomes the session's first prompt, with the picture.
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * Open the session in Hangar on its chat or on its terminal, as the web UI's New session dialog offers.
 * Either way the other is a click away there. Remembered for the next capture, like the folder.
 */
function ViewSwitch({ chat, onChange }: { chat: boolean; onChange(chat: boolean): void }) {
  const option = (on: boolean, Icon: typeof TerminalSquare, label: string, title: string) => (
    <button
      type="button"
      title={title}
      aria-pressed={chat === on}
      onClick={() => onChange(on)}
      className={clsx(
        "flex flex-1 items-center justify-center gap-1.5 rounded px-2 py-0.5",
        chat === on ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
      )}
    >
      <Icon size={13} className="shrink-0" /> {label}
    </button>
  );
  return (
    <div role="group" aria-label="Open in" className="flex items-center gap-2">
      <span className="shrink-0 text-muted-foreground">Open in</span>
      <div className="flex flex-1 items-center gap-0.5 rounded-md bg-muted p-0.5">
        {option(true, MessageSquare, "Chat", "Open the session on its chat in Hangar")}
        {option(false, TerminalSquare, "Terminal", "Open the session on its terminal in Hangar")}
      </div>
    </div>
  );
}

function samePath(a: string, b: string) {
  const norm = (p: string) => p.trim().replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
  return norm(a) === norm(b);
}

/** A project as the web UI draws it: its icon, in its colour. No project draws the default, greyed. */
function ProjectGlyph({ project, size = 13 }: { project: Pick<ProjectChoice, "color" | "icon"> | null; size?: number }) {
  const Icon = projectIcon(project?.icon);
  const accent = sessionColor(project?.color ?? null);
  return <Icon size={size} className="shrink-0" style={{ color: accent ?? "var(--muted-foreground)" }} aria-hidden />;
}

/**
 * The project, or none, picked by typing part of its name (or of one of its folders): a button showing
 * the pick, which opens a search box over every project, A–Z, each with its icon and colour. A native
 * <select> could only be scrolled, and its rows can't carry an icon.
 *
 * The list floats over the window rather than inside the panel, which is often too short to show more
 * than a row or two: below the button when there's room, above it otherwise. Keyboard: ↓/↑ move the
 * highlight, Enter picks, Esc closes the list and only the list.
 */
function ProjectPicker(props: {
  projects: ProjectChoice[];
  value: string | null;
  onChange(p: ProjectChoice | null): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<{ left: number; width: number; top?: number; bottom?: number; maxHeight: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const sorted = useMemo(() => sortProjects(props.projects), [props.projects]);
  const current = props.projects.find((p) => p.id === props.value) ?? null;
  // "No project" leads the list until something is typed, which is a search for a project.
  const rows: (ProjectChoice | null)[] = query.trim() ? matchProjects(sorted, query) : [null, ...sorted];

  const close = (refocus = true) => {
    setOpen(false);
    setQuery("");
    if (refocus) buttonRef.current?.focus();
  };
  const show = () => {
    const i = [null, ...sorted].findIndex((p) => (p?.id ?? null) === props.value);
    setActive(i < 0 ? 0 : i); // on the current one, so Enter straight away keeps it
    setOpen(true);
  };
  const pick = (p: ProjectChoice | null) => {
    close();
    if ((p?.id ?? null) !== props.value) props.onChange(p);
  };

  // Where the list goes: measured from the button each time it opens.
  useLayoutEffect(() => {
    if (!open || !buttonRef.current) return;
    const r = buttonRef.current.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 8;
    const above = r.top - 8;
    const want = 300;
    setPlace(
      below >= Math.min(want, above)
        ? { left: r.left, width: r.width, top: r.bottom + 4, maxHeight: Math.min(want, below) }
        : { left: r.left, width: r.width, bottom: window.innerHeight - r.top + 4, maxHeight: Math.min(want, above) },
    );
  }, [open]);
  // Typing goes straight into the search once the list is placed and drawn.
  useEffect(() => {
    if (open && place) inputRef.current?.focus();
  }, [open, place]);

  // Close on a click outside, on a resize, and on the panel scrolling out from under it. Esc is caught
  // on the window ahead of the editor's own keys, so it folds the list away and nothing else.
  useEffect(() => {
    if (!open) return;
    const inside = (t: EventTarget | null) =>
      t instanceof Node && (listRef.current?.contains(t) || buttonRef.current?.contains(t));
    const onDown = (e: MouseEvent) => !inside(e.target) && close(false);
    const onScroll = (e: Event) => !inside(e.target) && close(false);
    const onResize = () => close(false);
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      e.preventDefault();
      close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onEsc, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onEsc, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Keep the highlighted row in view while the arrows walk a list longer than the box.
  useEffect(() => {
    if (open) listRef.current?.querySelector(`[data-row="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (rows.length === 0) return;
      const n = rows.length;
      setActive((i) => (i + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter") {
      if (e.ctrlKey || e.metaKey) return; // the editor's: start the session
      e.preventDefault();
      if (rows[active] !== undefined) pick(rows[active]);
    } else if (e.key === "Tab") {
      close(false);
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Project: ${current ? current.name : "none"}`}
        onClick={() => (open ? close() : show())}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            show();
          }
        }}
        className={clsx(
          "flex h-7 min-w-0 items-center gap-1.5 rounded-md border bg-background px-2 text-left outline-none focus:border-accent/70",
          open ? "border-accent/70" : "border-border",
        )}
      >
        <ProjectGlyph project={current} />
        <span className={clsx("min-w-0 flex-1 truncate", !current && "text-muted-foreground")}>
          {current ? current.name : "None — wherever the folder is"}
        </span>
        <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
      </button>

      {open && place && (
        <div
          ref={listRef}
          style={{ position: "fixed", left: place.left, width: place.width, top: place.top, bottom: place.bottom, maxHeight: place.maxHeight }}
          className={clsx(
            "z-50 flex min-h-0 flex-col overflow-hidden rounded-md border border-border bg-panel text-[12.5px] shadow-lg",
            // Above the button, the search box sits nearest it, at the bottom.
            place.bottom !== undefined && "flex-col-reverse",
          )}
        >
          <div
            className={clsx(
              "flex h-8 shrink-0 items-center gap-1.5 border-border px-2",
              place.bottom !== undefined ? "border-t" : "border-b",
            )}
          >
            <Search size={13} className="shrink-0 text-muted-foreground" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
              placeholder={`Search ${props.projects.length} project${props.projects.length === 1 ? "" : "s"}`}
              spellCheck={false}
              aria-label="Search the projects"
              className="h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground/70"
            />
          </div>
          <div role="listbox" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
            {rows.length === 0 && (
              <div className="px-2 py-1.5 text-muted-foreground">No project matches “{query.trim()}”.</div>
            )}
            {rows.map((p, i) => {
              const selected = (p?.id ?? null) === props.value;
              return (
                <div
                  key={p?.id ?? ""}
                  data-row={i}
                  role="option"
                  aria-selected={selected}
                  onMouseMove={() => i !== active && setActive(i)}
                  // mousedown, not click: the focus stays in the search box rather than moving to a
                  // row that is about to go.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(p);
                  }}
                  className={clsx(
                    "flex cursor-pointer items-center gap-2 rounded px-1.5 py-1",
                    i === active && "bg-muted",
                  )}
                >
                  <Check size={12} className={clsx("shrink-0 text-accent", !selected && "opacity-0")} />
                  <ProjectGlyph project={p} />
                  <span className={clsx("truncate", !p && "text-muted-foreground")}>
                    {p ? p.name : "None — wherever the folder is"}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}

function Chip(props: { path: string; selected: boolean; onPick(): void; project?: ProjectChoice }) {
  return (
    <button
      onClick={(e) => {
        e.preventDefault();
        props.onPick();
      }}
      title={props.path}
      className={clsx(
        "flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11.5px]",
        props.selected ? "border-accent/60 bg-accent/15" : "border-border hover:bg-muted",
      )}
    >
      {props.project ? (
        <ProjectGlyph project={props.project} size={11} />
      ) : (
        <History size={11} className="shrink-0 text-muted-foreground" />
      )}
      <span className="truncate">{folderName(props.path)}</span>
    </button>
  );
}
