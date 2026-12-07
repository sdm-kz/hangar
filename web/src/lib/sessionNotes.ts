// A session's notes: what is left to do, what to ask about, where the work was left. One Markdown file
// per conversation on the session's node (.hangar/notes/<conversation>.md, see SessionNoteStore), so
// they outlive the process — a closed session's notes are as editable as a running one's — and a
// reopen, which resumes the same conversation, finds them where they were.
//
// The file is read and written whole. Every write names the revision it was made against, and the
// server refuses one that something else has written past since (another device, or Claude through
// POST /api/self/notes), answering with what is there now: that is the conflict the editor offers to
// settle, rather than either side silently losing what it wrote. A change made elsewhere moves
// SessionInfo.notesRev on the session list, which is how an editor with nothing unsaved of its own
// learns to read the notes again.
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type Api } from "./api";
import type { NotesDoc } from "@/types";

/** Where one set of notes is read from and written to. */
export interface NotesSource {
  /** Which notes these are: a new key reads them afresh. */
  key: string;
  load(): Promise<NotesDoc>;
  save(text: string, baseRev: number | null): Promise<{ rev: number }>;
}

/** A session's notes, by its id on the node `api` talks to. */
export function sessionNotesSource(api: Api, sessionId: string, key: string): NotesSource {
  return {
    key,
    load: () => api.getNotes(sessionId),
    save: (text, baseRev) => api.putNotes(sessionId, text, baseRev),
  };
}

/** A conversation's notes by its folder: a Recent entry's, whose session is no longer listed. */
export function conversationNotesSource(api: Api, folder: string, conversation: string): NotesSource {
  return {
    key: `${folder}\n${conversation}`,
    load: () => api.getConversationNotes(folder, conversation),
    save: (text, baseRev) => api.putConversationNotes(folder, conversation, text, baseRev),
  };
}

export type NotesStatus = "loading" | "saved" | "unsaved" | "saving" | "error" | "conflict" | "failed";

export interface NotesDocState {
  text: string;
  status: NotesStatus;
  /** When the notes on the server were last written, by anyone (ms); null when there are none. */
  savedAt: number | null;
  /** Where the file is, relative to the session's folder: what to point Claude at. */
  path: string | null;
  /** What is on the server now, when it was written past this editor's last save. */
  theirs: string | null;
  error: string | null;
  setText: (text: string) => void;
  /** Settle a conflict by taking what is on the server, dropping the edits made here. */
  takeTheirs: () => void;
  /** Settle a conflict by writing the edits made here over what is on the server. */
  keepMine: () => void;
  /** Save now whatever is waiting for the debounce; resolves once it has been tried. */
  flush: () => Promise<void>;
}

const SAVE_DELAY_MS = 700;

/**
 * Own one set of notes: read them, save edits a moment after typing stops (and at once on the way
 * out), and follow the revision the session list reports for them.
 */
export function useNotesDoc(source: NotesSource, remoteRev?: number): NotesDocState {
  const [text, setTextState] = useState("");
  const [status, setStatus] = useState<NotesStatus>("loading");
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [path, setPath] = useState<string | null>(null);
  const [theirs, setTheirs] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // What the callbacks read: the latest of each, not the render they were made in.
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const remoteRevRef = useRef(remoteRev);
  remoteRevRef.current = remoteRev;
  const textRef = useRef("");
  // The text the server holds at `revRef`, as far as this editor knows: "unsaved" is text !== saved.
  const savedRef = useRef("");
  const revRef = useRef(0);
  const theirsRef = useRef<string | null>(null);
  theirsRef.current = theirs;
  const loadedRef = useRef(false);
  const savingRef = useRef(false);
  const conflictRef = useRef(false);
  const timer = useRef<number | null>(null);
  // The save that is out, resolving to the revision it landed at (null if it did not).
  const inflight = useRef<Promise<number | null> | null>(null);

  const clearTimer = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };

  const apply = useCallback((doc: NotesDoc) => {
    textRef.current = doc.text;
    savedRef.current = doc.text;
    revRef.current = doc.rev;
    setTextState(doc.text);
    setSavedAt(doc.rev || null);
    setPath(doc.path ?? null);
    setStatus("saved");
  }, []);

  /**
   * Read the notes again if the session list says they were written past what this editor holds, and
   * nothing here is waiting to be saved. Asked when the list's revision moves, and again whenever this
   * editor settles (a save landed, a conflict was settled), since a move seen while it was busy was skipped.
   */
  const reloadIfBehind = useCallback(() => {
    const remote = remoteRevRef.current;
    if (remote === undefined || !loadedRef.current) return;
    const known = revRef.current;
    if (remote === known || (remote !== 0 && remote < known)) return;
    if (savingRef.current || conflictRef.current || textRef.current !== savedRef.current) return;
    const key = sourceRef.current.key;
    sourceRef.current
      .load()
      .then((doc) => {
        // Typed into in the meantime: the edits win the race, and their save meets whatever this was.
        if (sourceRef.current.key !== key || textRef.current !== savedRef.current || savingRef.current) return;
        apply(doc);
      })
      .catch(() => {});
  }, [apply]);

  const save = useCallback(async (): Promise<void> => {
    clearTimer();
    if (!loadedRef.current || savingRef.current || conflictRef.current) return;
    const sent = textRef.current;
    if (sent === savedRef.current) return;
    savingRef.current = true;
    setStatus("saving");
    const key = sourceRef.current.key;
    const request = sourceRef.current.save(sent, revRef.current);
    const landed = request.then(
      (r) => r.rev,
      () => null
    );
    inflight.current = landed;
    let ok = false;
    try {
      const { rev } = await request;
      if (sourceRef.current.key !== key) return;
      ok = true;
      revRef.current = rev;
      savedRef.current = sent;
      setSavedAt(rev || null);
      setError(null);
      setStatus(textRef.current === sent ? "saved" : "unsaved");
    } catch (e) {
      if (sourceRef.current.key !== key) return;
      if (e instanceof ApiError && e.status === 409) {
        const now = e.body as Partial<NotesDoc> | undefined;
        conflictRef.current = true;
        revRef.current = typeof now?.rev === "number" ? now.rev : revRef.current;
        setTheirs(typeof now?.text === "string" ? now.text : "");
        setStatus("conflict");
      } else {
        // Left for the retry button or the next keystroke: retrying on a timer would resend the whole
        // text every few hundred milliseconds at a server that has already said no.
        setError(e instanceof Error ? e.message : String(e));
        setStatus("error");
      }
    } finally {
      savingRef.current = false;
      if (inflight.current === landed) inflight.current = null;
    }
    if (!ok) return;
    // Typed on while that save was out: those edits go next. Otherwise, catch up on a write seen meanwhile.
    if (textRef.current !== savedRef.current) timer.current = window.setTimeout(() => void save(), SAVE_DELAY_MS);
    else reloadIfBehind();
  }, [reloadIfBehind]);

  // Read them afresh for each set of notes; what was waiting to be saved for the last one goes first.
  useEffect(() => {
    let gone = false;
    loadedRef.current = false;
    conflictRef.current = false;
    setTheirs(null);
    setError(null);
    setStatus("loading");
    source
      .load()
      .then((doc) => {
        if (gone) return;
        loadedRef.current = true;
        apply(doc);
        // Edits that could not be saved the last time these notes were left: offered back, against what
        // the server holds, the way a conflict is.
        const kept = takeStash(source.key);
        if (kept !== null && kept !== doc.text) {
          conflictRef.current = true;
          textRef.current = kept;
          setTextState(kept);
          setTheirs(doc.text);
          setStatus("conflict");
        }
      })
      .catch((e) => {
        if (gone) return;
        setError(e instanceof Error ? e.message : String(e));
        setStatus("failed");
      });
    return () => {
      gone = true;
      // Leaving with edits not yet saved: send them now, against the source they were made for — after the
      // save still out, if there is one, at the revision it lands at. What cannot be sent (a conflict not
      // settled, a save refused) is kept in this browser and offered back next time, never dropped.
      if (loadedRef.current && textRef.current !== savedRef.current) {
        clearTimer();
        const text = textRef.current;
        const send = (rev: number) => void source.save(text, rev).catch(() => stash(source.key, text));
        const pending = inflight.current;
        if (conflictRef.current) stash(source.key, text);
        else if (pending) void pending.then((rev) => (rev !== null ? send(rev) : stash(source.key, text)));
        else send(revRef.current);
        savedRef.current = text;
      }
      loadedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source.key, apply]);

  // A tab closed or put away mid-debounce still saves.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") void save();
    };
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [save]);

  // Written elsewhere since this editor last read or saved them. With nothing unsaved here they are read
  // again; with edits waiting, the next save meets the conflict and offers to settle it.
  useEffect(() => reloadIfBehind(), [remoteRev, reloadIfBehind]);

  const setText = useCallback(
    (next: string) => {
      textRef.current = next;
      setTextState(next);
      if (conflictRef.current) return;
      setStatus(next === savedRef.current ? "saved" : "unsaved");
      clearTimer();
      timer.current = window.setTimeout(() => void save(), SAVE_DELAY_MS);
    },
    [save]
  );

  const takeTheirs = useCallback(() => {
    if (!conflictRef.current) return;
    conflictRef.current = false;
    const t = theirsRef.current ?? "";
    textRef.current = t;
    savedRef.current = t;
    setTextState(t);
    setTheirs(null);
    setSavedAt(revRef.current || null);
    setStatus("saved");
    reloadIfBehind();
  }, [reloadIfBehind]);

  const keepMine = useCallback(() => {
    if (!conflictRef.current) return;
    conflictRef.current = false;
    // The revision is the one the conflict reported, so this save goes over exactly what was seen.
    savedRef.current = theirsRef.current ?? "";
    setTheirs(null);
    // Mine is theirs already: nothing to write, and nothing left to settle.
    if (textRef.current === savedRef.current) {
      setSavedAt(revRef.current || null);
      setStatus("saved");
      return;
    }
    void save();
  }, [save]);

  // Now, rather than after the debounce — and after the save already out, so what is resolved is all of it.
  const flush = useCallback(async () => {
    if (inflight.current) await inflight.current;
    await save();
  }, [save]);

  return { text, status, savedAt, path, theirs, error, setText, takeTheirs, keepMine, flush };
}

// Edits that could not be saved as their editor went away, kept in this browser under the notes' key until
// those notes are opened again.
const STASH = "hangar.notesUnsaved:";

function stash(key: string, text: string) {
  try {
    localStorage.setItem(STASH + key, text);
  } catch {
    /* nowhere to keep them */
  }
}

function takeStash(key: string): string | null {
  try {
    const v = localStorage.getItem(STASH + key);
    if (v !== null) localStorage.removeItem(STASH + key);
    return v;
  } catch {
    return null;
  }
}

const TASK = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/;

/**
 * Tick or untick the task on a line of the notes (counted from 1), as a click on its box in the
 * preview does. The text as it was when the line holds no task.
 */
export function toggleTask(text: string, line: number): string {
  const lines = text.split("\n");
  const i = line - 1;
  if (i < 0 || i >= lines.length) return text;
  const m = lines[i].match(TASK);
  if (!m) return text;
  const ticked = m[2] !== " ";
  lines[i] = m[1] + (ticked ? " " : "x") + m[3] + lines[i].slice(m[0].length);
  return lines.join("\n");
}

/** "just now", "5 min ago", "3 h ago", "12 d ago": when the notes were last saved. */
export function savedAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

const OPEN_EVENT = "hangar:open-notes";
const wanted = new Set<string>();

/**
 * Open the notes of the session {@link sessionKey} names: their tab brought forward, at once if the
 * session is on screen, or as soon as it is (the sidebar's mark selects it as it asks).
 */
export function openSessionNotes(key: string) {
  wanted.add(key);
  window.dispatchEvent(new CustomEvent<string>(OPEN_EVENT, { detail: key }));
}

/** Whether the session's notes were asked for; answered yes once. */
export function takeNotesRequest(key: string): boolean {
  return wanted.delete(key);
}

/** Hear the asking. Returns the unsubscribe. */
export function onOpenSessionNotes(listener: (key: string) => void): () => void {
  const on = (e: Event) => listener((e as CustomEvent<string>).detail);
  window.addEventListener(OPEN_EVENT, on);
  return () => window.removeEventListener(OPEN_EVENT, on);
}
