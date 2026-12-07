import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  CornerDownRight,
  FileText,
  Folder,
  House,
  Loader2,
  MessageSquare,
  Paperclip,
  Send,
  SlidersHorizontal,
  Sparkles,
  SquareTerminal,
  X,
} from "lucide-react";
import type { DefaultFolderState, Project, SessionInfo } from "@/types";
import type { RecentSession } from "@/lib/recentSessions";
import { useApi } from "@/lib/node";
import { projectForDir, sameFolder, sortedByName } from "@/lib/projects";
import { useFileDrop } from "@/lib/attach";
import { useDismissable } from "@/lib/useDismissable";
import { groupIcon } from "@/lib/groupIcons";
import { sessionColor } from "@/lib/sessionColors";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import logo from "@/assets/hangar-logo.png";
import { DropCue } from "./DropCue";
import { NodePicker, type LaunchNode } from "./NodePicker";
import { FolderPicker } from "./FolderPicker";
import { MODELS } from "./LaunchOptions";
import { ProjectGlyph } from "./ProjectGlyph";
import { SlashSuggestions, SlashTextarea, useSlashInput } from "./SlashCommands";
import { steppedZoom, usePersistentZoom, useWheelZoom, ZoomControls, zoomKey } from "./ZoomControls";

/**
 * Where a session started from here runs: a project (and, optionally, one of its groups), or the default
 * folder. `projectId` null is the default folder, whichever project it is linked to (DefaultFolderStore).
 */
interface Place {
  projectId: string | null;
  groupId: string | null;
}

const DEFAULT_PLACE: Place = { projectId: null, groupId: null };
const DRAFT_KEY = "hangar.start.draft";
const placeKey = (node: string | null) => `hangar.start.place.${node ?? ""}`;
const recentKey = (node: string | null) => `hangar.start.recent.${node ?? ""}`;
const CHAT_KEY = "hangar.start.chat";
const MODEL_KEY = "hangar.start.model";

function read<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  try {
    if (value === null || value === "") localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: it just isn't remembered */
  }
}

const samePlace = (a: Place, b: Place) => a.projectId === b.projectId && a.groupId === b.groupId;

/** `name` in `dir`, with the separator `dir` already uses. */
function join(dir: string, ...names: string[]): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  return [dir.replace(/[\\/]+$/, ""), ...names].join(sep);
}

const quoted = (p: string) => (/\s/.test(p) ? `"${p}"` : p);

/**
 * The empty main area, when no session is selected: a message box like a session's chat, which starts a
 * new session with what is typed as its first message. Under it, where the session runs — a project or
 * one of its groups, or the default folder — and whether it opens on the chat or the terminal.
 *
 * Sending makes the folder (the default folder's own subfolder, when so set), uploads the attached files
 * into it, starts the session there with the message as its initial prompt and has it named from that
 * message, then hands it to `onCreated`, which selects it. From there it is an ordinary session.
 */
export function StartComposer({
  node,
  nodes,
  onNodeChange,
  projects,
  onCreated,
  onMoreOptions,
}: {
  /** The machine the session is started on, picked here; this one until another is. */
  node: string | null;
  /** The machines to pick from, this one first: the picker shows only when there is more than one. */
  nodes: LaunchNode[];
  onNodeChange: (node: string | null) => void;
  /** The picked machine's projects. */
  projects: Project[];
  onCreated: (s: SessionInfo, chat: boolean) => void;
  /** Open the full New session dialog with this filled in. */
  onMoreOptions: (preset: RecentSession) => void;
}) {
  const api = useApi();
  // A touch screen: no keyboard focus on arrival (it would pop the keyboard up), and Enter is a new line.
  const coarse = useMemo(() => window.matchMedia?.("(pointer: coarse)").matches ?? false, []);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(() => read(DRAFT_KEY, ""));
  const [files, setFiles] = useState<File[]>([]);
  const [place, setPlace] = useState<Place>(() => read(placeKey(node), DEFAULT_PLACE));
  const [recent, setRecent] = useState<Place[]>(() => read(recentKey(node), []));
  // The folder picked by hand ("Other folder…"), else null for the place's own.
  const [folderIdx, setFolderIdx] = useState(0);
  const [customDir, setCustomDir] = useState<string | null>(null);
  const [chat, setChat] = useState(() => read(CHAT_KEY, true));
  // "" is Claude's own default. A remembered one no longer offered falls back to it.
  const [model, setModel] = useState(() => {
    const m = read(MODEL_KEY, "");
    return MODELS.some((x) => x.value === m) ? m : "";
  });
  const [defaults, setDefaults] = useState<DefaultFolderState | null>(null);
  // The node has no default folder to offer: one from before it existed answers 404.
  const [noDefaults, setNoDefaults] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  // The chats' own zoom, shared with them: what is written here is the size the session's chat shows it.
  // The buttons, Ctrl/⌘ with + - 0 while something here has focus, and Ctrl/⌘-wheel, as in a chat.
  const [zoom, setZoom] = usePersistentZoom("chat");
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const stepZoom = useCallback((delta: number) => setZoom(steppedZoom(zoomRef.current, delta)), [setZoom]);
  const rootRef = useRef<HTMLDivElement>(null);
  useWheelZoom(rootRef, stepZoom);

  // Grow with what is written, from its three rows up to two fifths of the window, past which it scrolls.
  // The cap is divided by the zoom, since the box's own pixels are the zoomed column's.
  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = "auto"; // back to its three rows, so a shorter text shrinks it again
    // scrollHeight leaves out the border, which a border-box height includes (see GrowingTextarea).
    const full = el.scrollHeight + el.offsetHeight - el.clientHeight;
    el.style.height = `${Math.min(full, Math.round((window.innerHeight * 0.4) / zoom))}px`;
  }, [text, zoom]);

  // Another node is another set of projects, and its own remembered place.
  useEffect(() => {
    setPlace(read(placeKey(node), DEFAULT_PLACE));
    setRecent(read(recentKey(node), []));
    setFolderIdx(0);
    setCustomDir(null);
  }, [node]);

  useEffect(() => {
    let live = true;
    setDefaults(null);
    setNoDefaults(false);
    api.getDefaultFolder().then(
      (d) => live && setDefaults(d),
      () => live && setNoDefaults(true)
    );
    return () => {
      live = false;
    };
  }, [api]);

  useEffect(() => write(DRAFT_KEY, text), [text]);

  const defaultProject = defaults?.projectId ? projects.find((p) => p.id === defaults.projectId) ?? null : null;
  const others = useMemo(
    () => sortedByName(projects.filter((p) => p.id !== defaultProject?.id)),
    [projects, defaultProject?.id]
  );

  // A remembered place whose project or group has gone since falls back to what is left of it.
  const project = place.projectId ? others.find((p) => p.id === place.projectId) ?? null : null;
  const effective: Place = place.projectId && !project ? DEFAULT_PLACE : place;
  const groupsOf = (p: Project | null) => p?.groups ?? [];
  const group =
    groupsOf(effective.projectId ? project : defaultProject).find((g) => g.id === effective.groupId) ?? null;

  const pick = (next: Place) => {
    setPlace(next);
    write(placeKey(node), next);
    setFolderIdx(0);
    setCustomDir(null);
    setPickerOpen(false);
    setError(null);
    areaRef.current?.focus();
  };

  const isDefault = effective.projectId === null;
  const folders = project?.folders ?? [];
  const folder = customDir ?? (isDefault ? null : folders[Math.min(folderIdx, folders.length - 1)] ?? null);
  // What "/", "@" and "#" suggest from, as a session's message box does: the commands Claude takes in the
  // folder the session will run in, and its files. The default folder's own, unless each session gets a
  // new subfolder there, which isn't made yet: then no files, and the commands that apply anywhere.
  const slash = useSlashInput(
    { folder: customDir ?? (isDefault ? (defaults && !defaults.subfolders ? defaults.effective : null) : folder) },
    text,
    setText,
    areaRef
  );
  const placeLabel = (isDefault ? "Default folder" : project!.name) + (group ? ` › ${group.name}` : "");

  const addFiles = useCallback((list: File[]) => {
    if (list.length) setFiles((cur) => [...cur, ...list]);
  }, []);
  const drop = useFileDrop(addFiles);

  // The picked machine has gone away (or has no claude) since it was picked: nothing to start there.
  const machine = nodes.find((n) => n.id === node);
  const away = machine?.unavailable ?? null;
  const hasContent = !!text.trim() || files.length > 0;
  const canSend = hasContent && !sending && !away && (isDefault ? !!defaults || !!customDir : !!folder);

  async function send() {
    if (!canSend) {
      if (hasContent && !isDefault && !folder) setError(`${project?.name} has no folder yet. Pick one under “Other folder…”.`);
      return;
    }
    const prompt = text.trim();
    setSending(true);
    setError(null);
    try {
      // Where it runs, made ready. The default folder is made, linked to its project and given a subfolder
      // by the server; a project's folder is already there. A folder picked by hand that no project has is
      // linked into the picked project as the session starts, as the New session dialog does.
      let dir: string;
      let projectId: string | null = null;
      let groupId: string | null = group?.id ?? null;
      if (isDefault && !customDir) {
        const prep = await api.prepareDefaultFolder(prompt);
        dir = prep.path;
        // A group of the "Default folder" project only applies while the folder is still that project's.
        if (groupId && prep.projectId !== defaultProject?.id) groupId = null;
      } else {
        dir = folder!;
        // Asked for whenever the folder isn't already the picked project's: one no project has is linked
        // into it, and one another project has is refused by the server, with a message saying whose it
        // is, as the New session dialog does, rather than the session quietly landing over there.
        const owner = projectForDir(dir, projects);
        const want = isDefault ? defaultProject : project;
        if (want && owner?.id !== want.id) projectId = want.id;
        if (!want) groupId = null;
      }

      // Attached files go into the folder's .hangar/uploads, and their paths into the message, for Claude
      // to read: the session doesn't exist yet, so there is no chat to send an image through.
      let message = prompt;
      if (files.length) {
        const uploads = join(dir, ".hangar", "uploads");
        await api.fsMkdir(uploads);
        const { paths } = await api.fsUpload(uploads, files);
        message = [prompt, ...paths.map(quoted)].filter(Boolean).join(prompt ? "\n\n" : " ");
      }

      const s = await api.createSession({
        workingDirectory: dir,
        remoteControl: true,
        model: model || null,
        initialPrompt: message,
        permissionMode: "auto",
        projectId,
        groupId,
        autoName: true,
      });
      await api.addRecentFolder(dir).catch(() => {});
      const nextRecent = [effective, ...recent.filter((r) => !samePlace(r, effective))].slice(0, 4);
      setRecent(nextRecent);
      write(recentKey(node), nextRecent);
      // Written here, not left to the effect: selecting the new session unmounts this before it would run.
      write(DRAFT_KEY, "");
      setText("");
      setFiles([]);
      onCreated(s, chat);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the session.");
    } finally {
      setSending(false);
    }
  }

  const moreOptions = () =>
    onMoreOptions({
      workingDirectory: folder ?? defaults?.effective ?? "",
      name: "",
      command: text.trim(),
      model,
      remoteControl: true,
      permissionMode: "auto",
    });

  // Recent places other than the current one, that are still there.
  const recentChips = recent
    .filter((r) => !samePlace(r, effective))
    .map((r) => {
      const p = r.projectId ? others.find((x) => x.id === r.projectId) ?? null : null;
      if (r.projectId && !p) return null;
      const g = groupsOf(r.projectId ? p : defaultProject).find((x) => x.id === r.groupId) ?? null;
      if (r.groupId && !g) return null;
      return { place: r, project: p, label: (p ? p.name : "Default folder") + (g ? ` › ${g.name}` : "") };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .slice(0, 3);

  const pickerRef = useDismissable(pickerOpen, () => setPickerOpen(false));
  const folderRef = useDismissable(folderOpen, () => setFolderOpen(false));
  const modelRef = useDismissable(modelOpen, () => setModelOpen(false));
  const modelLabel = MODELS.find((m) => m.value === model)?.label ?? "Default";

  return (
    <div
      ref={rootRef}
      className="group relative flex flex-1 flex-col items-center overflow-y-auto px-4 py-8"
      onKeyDown={(e) => {
        const delta = zoomKey(e);
        if (delta === null) return;
        e.preventDefault();
        if (delta === 0) setZoom(1);
        else stepZoom(delta);
      }}
    >
      {/* In the corner, as a chat's: shown on hover, and pinned open once zoomed, since a size that isn't
          the default should say so and offer the way back. */}
      <ZoomControls
        zoom={zoom}
        onChange={setZoom}
        className={cn(
          "right-3 top-3 transition-opacity",
          zoom === 1 && "opacity-0 focus-within:opacity-100 group-hover:opacity-100 [@media(pointer:coarse)]:opacity-100"
        )}
      />
      {/* CSS zoom, as the chat's conversation: the text, the box and its chips grow together. Centred by its
          margins rather than the column's justify-center, which, once it is taller than the window (zoomed in
          on a short screen), would push its top out of reach above the scroll. */}
      <div className="my-auto flex w-full max-w-3xl flex-col gap-4" style={{ zoom }}>
        <div className="flex flex-col items-center gap-2 text-center">
          <img src={logo} alt="" className="size-12 object-contain" />
          <h2 className="text-lg font-semibold">What should Claude work on?</h2>
          <p className="text-sm text-muted-foreground">
            Sending starts a new session. Pick a project or group, or leave it in the default folder.
          </p>
        </div>

        <div className="relative flex flex-col gap-1.5" {...drop.dropProps}>
          {drop.over && <DropCue className="-inset-1 rounded-xl" />}
          <SlashSuggestions slash={slash} />
          {error && <p className="text-xs text-destructive">{error}</p>}
          {!error && away && (
            <p className="text-xs text-muted-foreground">
              {machine?.name}: {away}. Pick another machine.
            </p>
          )}
          {!error && !away && noDefaults && isDefault && !customDir && (
            <p className="text-xs text-muted-foreground">
              {node === null ? "This machine" : machine?.name ?? "That machine"}’s Hangar has no default folder yet (it needs an update). Pick a project, another
              folder, or More options.
            </p>
          )}
          {files.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {files.map((f, i) => (
                <span key={`${f.name}-${i}`} className="flex items-center gap-1 rounded-md border bg-muted px-2 py-0.5 text-xs">
                  <FileText className="size-3.5 text-muted-foreground" />
                  <span className="max-w-[12rem] truncate">{f.name}</span>
                  <button
                    type="button"
                    title="Remove"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))}
                  >
                    <X className="size-3.5" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="flex items-end gap-2 rounded-xl border bg-background px-1.5 py-1 shadow-sm focus-within:ring-1 focus-within:ring-ring">
            <Button
              variant="ghost"
              size="icon"
              className="size-7 shrink-0"
              title="Attach images or files (or drop them here)"
              onClick={() => fileRef.current?.click()}
            >
              <Paperclip className="size-4" />
            </Button>
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                addFiles(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            <SlashTextarea
              slash={slash}
              wrapperClassName="min-w-0 flex-1"
              ref={areaRef}
              rows={3}
              autoFocus={!coarse}
              value={text}
              placeholder={`Message Claude to start a session in ${placeLabel}`}
              aria-label="First message for a new session"
              data-start-composer
              {...slash.inputProps}
              className="min-h-16 resize-none border-0 bg-transparent px-1 py-1 text-sm leading-5 shadow-none focus-visible:ring-0"
              onChange={(e) => {
                setText(e.target.value);
                slash.track(e.target);
                if (error) setError(null);
              }}
              onPaste={(e) => {
                const pasted = Array.from(e.clipboardData.files ?? []);
                if (!pasted.length) return;
                e.preventDefault();
                addFiles(pasted);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (slash.onKeyDown(e)) return;
                // On a phone Enter is a new line and the button sends, as in a session's chat.
                if (e.key === "Enter" && !e.shiftKey && !coarse) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <Button
              size="icon"
              className="size-7 shrink-0"
              title="Start the session (Enter)"
              aria-label="Start the session"
              disabled={!canSend}
              onClick={() => void send()}
            >
              {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <NodePicker
              nodes={nodes}
              value={node}
              onChange={(id) => {
                onNodeChange(id);
                setError(null);
                setPickerOpen(false);
                setFolderOpen(false);
                setModelOpen(false);
              }}
              disabled={sending}
              compact
            />
            <div ref={pickerRef} className="relative">
              <button
                type="button"
                className="flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs hover:bg-accent"
                aria-haspopup="listbox"
                aria-expanded={pickerOpen}
                title="Where the session runs"
                onClick={() => {
                  setPickerOpen((o) => !o);
                  setFolderOpen(false);
                  setModelOpen(false);
                }}
              >
                {isDefault ? (
                  <House className="size-3.5 text-muted-foreground" />
                ) : (
                  <ProjectGlyph project={project} className="size-3.5" />
                )}
                <span className="max-w-[16rem] truncate">{placeLabel}</span>
                <ChevronDown className="size-3.5 text-muted-foreground" />
              </button>
              {pickerOpen && (
                <PlaceList
                  defaults={defaults}
                  defaultProject={defaultProject}
                  projects={others}
                  value={effective}
                  onPick={pick}
                />
              )}
            </div>

            <div ref={folderRef} className="relative min-w-0">
              <button
                type="button"
                className="flex h-7 min-w-0 max-w-[18rem] items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                title={folder ?? defaults?.effective ?? "Where the session runs"}
                onClick={() => {
                  setFolderOpen((o) => !o);
                  setPickerOpen(false);
                  setModelOpen(false);
                }}
              >
                <Folder className="size-3.5 shrink-0" />
                <span className="truncate">
                  {folder ?? (isDefault ? defaults?.effective ?? "…" : `${project?.name} has no folder`)}
                </span>
                {!customDir && isDefault && defaults?.subfolders && (
                  <span className="shrink-0 rounded-full bg-muted px-1.5 text-[11px] text-foreground">new subfolder</span>
                )}
                {!customDir && !isDefault && folders.length > 1 && (
                  <span className="shrink-0 rounded-full bg-muted px-1.5 text-[11px] text-foreground">
                    {Math.min(folderIdx, folders.length - 1) + 1} of {folders.length}
                  </span>
                )}
              </button>
              {folderOpen && (
                <FolderMenu
                  folders={isDefault ? [] : folders}
                  current={folder}
                  selected={folder ?? (isDefault ? defaults?.effective ?? null : null)}
                  custom={customDir}
                  onPick={(i) => {
                    setFolderIdx(i);
                    setCustomDir(null);
                    setFolderOpen(false);
                  }}
                  onCustom={(dir) => {
                    // A folder of the place's own, typed in, is that folder rather than a custom one.
                    const i = folders.findIndex((f) => sameFolder(f, dir));
                    if (i >= 0) {
                      setFolderIdx(i);
                      setCustomDir(null);
                    } else setCustomDir(dir);
                    setFolderOpen(false);
                    setError(null);
                  }}
                  onReset={
                    customDir
                      ? () => {
                          setCustomDir(null);
                          setFolderOpen(false);
                        }
                      : undefined
                  }
                />
              )}
            </div>

            <span className="flex-1" />

            <div ref={modelRef} className="relative">
              <button
                type="button"
                className={cn(
                  "flex h-7 items-center gap-1.5 rounded-md px-2 text-xs hover:bg-accent hover:text-foreground",
                  model ? "border text-foreground" : "text-muted-foreground"
                )}
                aria-haspopup="listbox"
                aria-expanded={modelOpen}
                title={model ? `Model: ${modelLabel}` : "Model: Claude's default"}
                onClick={() => {
                  setModelOpen((o) => !o);
                  setPickerOpen(false);
                  setFolderOpen(false);
                }}
              >
                <Sparkles className="size-3.5 shrink-0" />
                {model ? modelLabel : "Default model"}
                <ChevronDown className="size-3.5 text-muted-foreground" />
              </button>
              {modelOpen && (
                <div
                  role="listbox"
                  aria-label="Model"
                  className="absolute left-0 top-full z-50 mt-1 flex w-40 flex-col rounded-md popover-edge bg-popover p-1 text-popover-foreground shadow-md"
                >
                  {MODELS.map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      role="option"
                      aria-selected={m.value === model}
                      className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
                      onClick={() => {
                        setModel(m.value);
                        write(MODEL_KEY, m.value);
                        setModelOpen(false);
                        areaRef.current?.focus();
                      }}
                    >
                      <span className="flex-1">{m.label}</span>
                      <Check className={cn("size-3.5 shrink-0", m.value === model ? "opacity-100" : "opacity-0")} />
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div role="group" aria-label="Open the new session in" className="flex rounded-md border p-0.5">
              {[
                { on: true, label: "Chat", Icon: MessageSquare },
                { on: false, label: "Terminal", Icon: SquareTerminal },
              ].map(({ on, label, Icon }) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={chat === on}
                  className={cn(
                    "flex h-6 items-center gap-1 rounded px-2 text-xs",
                    chat === on ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
                  )}
                  onClick={() => {
                    setChat(on);
                    write(CHAT_KEY, on);
                  }}
                >
                  <Icon className="size-3.5" />
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              title="Permission mode, name, remote control: the New session dialog, with this filled in"
              onClick={moreOptions}
            >
              <SlidersHorizontal className="size-3.5" />
              More options
            </button>
          </div>
        </div>

        {recentChips.length > 0 && (
          <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs text-muted-foreground">
            <span>Recent:</span>
            {recentChips.map((r) => (
              <button
                key={`${r.place.projectId}:${r.place.groupId}`}
                type="button"
                className="flex h-6 items-center gap-1.5 rounded-full border px-2 text-foreground hover:bg-accent"
                onClick={() => pick(r.place)}
              >
                {r.project ? (
                  <ProjectGlyph project={r.project} className="size-3" />
                ) : (
                  <House className="size-3 text-muted-foreground" />
                )}
                {r.label}
              </button>
            ))}
          </div>
        )}
        {!coarse && (
          <p className="text-center text-xs text-muted-foreground">
            Enter starts the session · Shift+Enter for a new line · / for commands, @ for files, # for sessions
          </p>
        )}
      </div>
    </div>
  );
}

/** One row of the place list: what it is, and the place it picks. */
interface Row {
  place: Place;
  label: string;
  sub?: string;
  kind: "default" | "project" | "group";
  project: Project | null;
  icon?: string | null;
  color?: string | null;
}

/**
 * The places to start in, narrowed by what is typed: the default folder and its groups first, then each
 * project with its groups under it. Typing matches a project's name (and keeps all its groups) or a
 * group's (and keeps the project above it, so the row says whose group it is).
 */
function PlaceList({
  defaults,
  defaultProject,
  projects,
  value,
  onPick,
}: {
  defaults: DefaultFolderState | null;
  defaultProject: Project | null;
  projects: Project[];
  value: Place;
  onPick: (p: Place) => void;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  /** The rows for a query: the default folder's, then a "Projects" heading over each project's that match. */
  const rowsFor = (q: string): (Row | { heading: string })[] => {
    const has = (s: string) => !q || s.toLowerCase().includes(q);
    // A project's row and its groups', or nothing when neither matches; `p` null (or the default project) is the default folder.
    const rowsOf = (p: Project | null, name: string, sub: string | undefined): Row[] => {
      const isDefault = !p || p === defaultProject;
      const projectId = isDefault ? null : p.id;
      const matched = has(name);
      const groups = (p?.groups ?? []).filter((g) => matched || has(g.name));
      if (!matched && groups.length === 0) return [];
      return [
        { place: { projectId, groupId: null }, label: name, sub, kind: isDefault ? "default" : "project", project: p },
        ...groups.map((g): Row => ({
          place: { projectId, groupId: g.id },
          label: g.name,
          kind: "group",
          project: p,
          icon: g.icon,
          color: g.color,
        })),
      ];
    };
    const projectRows = projects.flatMap((p) =>
      rowsOf(p, p.name, p.folders.length === 1 ? p.folders[0] : p.folders.length === 0 ? "No folder yet" : `${p.folders.length} folders`)
    );
    return [
      ...rowsOf(
        defaultProject,
        "Default folder",
        defaults ? `${defaults.effective}${defaults.subfolders ? ", a new subfolder each time" : ""}` : undefined
      ),
      ...(projectRows.length ? [{ heading: "Projects" }, ...projectRows] : []),
    ];
  };
  const rows = rowsFor(query.trim().toLowerCase());
  const options = rows.filter((r): r is Row => "place" in r);
  const [active, setActive] = useState(() => Math.max(0, options.findIndex((o) => samePlace(o.place, value))));
  const at = Math.min(active, Math.max(0, options.length - 1));

  useEffect(() => {
    document.getElementById(`${id}-${at}`)?.scrollIntoView({ block: "nearest" });
  }, [at, id]);

  return (
    <div className="absolute left-0 top-full z-50 mt-1 flex w-80 flex-col gap-1 rounded-md popover-edge bg-popover p-1 text-popover-foreground shadow-md">
      <input
        autoFocus
        value={query}
        placeholder="Find a project or group"
        aria-label="Find a project or group"
        role="combobox"
        aria-controls={`${id}-list`}
        aria-expanded
        aria-activedescendant={options.length ? `${id}-${at}` : undefined}
        className="h-8 rounded-md field-edge bg-transparent px-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
        onChange={(e) => {
          setQuery(e.target.value);
          // On the first row that matches by its own name: typing a group's name means that group, not
          // the project drawn above it to say whose it is. Worked out from the new query, as the
          // options shown are still the old one's until the next render.
          const nq = e.target.value.trim().toLowerCase();
          const next = rowsFor(nq).filter((r): r is Row => "place" in r);
          setActive(Math.max(0, next.findIndex((r) => r.label.toLowerCase().includes(nq))));
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const n = options.length;
            if (n) setActive((at + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (options[at]) onPick(options[at].place);
          }
        }}
      />
      <div id={`${id}-list`} role="listbox" className="max-h-72 overflow-y-auto overscroll-contain">
        {options.length === 0 && <div className="px-2 py-1.5 text-xs text-muted-foreground">No project or group matches.</div>}
        {rows.map((r, i) => {
          if (!("place" in r))
            return (
              <div key={`h${i}`} className="px-2 pb-0.5 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {r.heading}
              </div>
            );
          const n = options.indexOf(r);
          const selected = samePlace(r.place, value);
          const GroupIcon = groupIcon(r.icon);
          const tint = sessionColor(r.color ?? null);
          return (
            <div
              key={`${r.place.projectId}:${r.place.groupId}`}
              id={`${id}-${n}`}
              role="option"
              aria-selected={selected}
              onMouseEnter={() => setActive(n)}
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(r.place);
              }}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm",
                r.kind === "group" && "pl-6",
                n === at && "bg-accent"
              )}
            >
              {r.kind === "default" && <House className="size-3.5 shrink-0 text-muted-foreground" />}
              {r.kind === "project" && <ProjectGlyph project={r.project} className="size-3.5 shrink-0" />}
              {r.kind === "group" && (
                <>
                  <CornerDownRight className="size-3 shrink-0 text-muted-foreground" />
                  <GroupIcon className="size-3.5 shrink-0" style={tint ? { color: tint } : undefined} />
                </>
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{r.label}</span>
                {r.sub && <span className="truncate text-[11px] text-muted-foreground">{r.sub}</span>}
              </span>
              <Check className={cn("size-3.5 shrink-0", selected ? "opacity-100" : "opacity-0")} />
            </div>
          );
        })}
      </div>
      <div className="border-t px-2 pb-0.5 pt-1.5 text-[11px] text-muted-foreground">↑↓ to move · Enter to pick · Esc to close</div>
    </div>
  );
}

/**
 * The place's folders to choose between, and any other folder, browsed or typed. The box starts on the
 * folder in use, so it can be edited (a subfolder of it, say) rather than typed out again, and browsing
 * starts there too.
 */
function FolderMenu({
  folders,
  current,
  selected,
  custom,
  onPick,
  onCustom,
  onReset,
}: {
  folders: string[];
  current: string | null;
  /** The folder the session would run in now, as the chip shows it: what the box starts on. */
  selected: string | null;
  custom: string | null;
  onPick: (index: number) => void;
  onCustom: (dir: string) => void;
  /** Go back from a folder picked by hand to the place's own; absent when none was. */
  onReset?: () => void;
}) {
  const [other, setOther] = useState(selected ?? "");
  // Using the folder already in use would change nothing, or, for the default folder, would trade its
  // new subfolder per session for the folder itself.
  const unchanged = !!selected && sameFolder(other.trim(), selected);
  return (
    <div className="absolute left-0 top-full z-50 mt-1 flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-1 rounded-md popover-edge bg-popover p-1 text-popover-foreground shadow-md">
      {folders.map((f, i) => (
        <button
          key={f}
          type="button"
          className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
          onClick={() => onPick(i)}
        >
          <Folder className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{f}</span>
          <Check className={cn("size-3.5 shrink-0", !custom && current && sameFolder(current, f) ? "opacity-100" : "opacity-0")} />
        </button>
      ))}
      {onReset && (
        <button type="button" className="rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent" onClick={onReset}>
          Back to the {folders.length ? "project's folder" : "default folder"}
        </button>
      )}
      {(folders.length > 0 || onReset) && <div className="my-0.5 h-px bg-border" />}
      <div className="flex flex-col gap-1 px-1 pb-1">
        <span className="px-1 text-[11px] text-muted-foreground">Other folder…</span>
        <form
          className="flex gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (other.trim() && !unchanged) onCustom(other.trim());
          }}
        >
          <div className="min-w-0 flex-1">
            <FolderPicker value={other} onChange={setOther} />
          </div>
          <Button type="submit" size="sm" variant="outline" className="h-9" disabled={!other.trim() || unchanged}>
            Use
          </Button>
        </form>
      </div>
    </div>
  );
}
