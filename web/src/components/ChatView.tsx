import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronRight,
  Circle,
  Clock,
  CornerDownRight,
  Download,
  ImageIcon,
  Inbox,
  Loader2,
  Paperclip,
  Pencil,
  Play,
  Reply,
  Search,
  Send,
  Square,
  TerminalSquare,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Markdown } from "./Markdown";
import { ChatQuestion, parseQuestions, permissionOnScreen } from "./ChatQuestion";
import { ChatPlan, parsePlan } from "./ChatPlan";
import { ChatSideQuestion } from "./ChatSideQuestion";
import { steppedZoom, usePersistentZoom, useWheelZoom, ZoomControls, zoomKey } from "./ZoomControls";
import { SlashSuggestions, SlashTextarea, useSlashInput } from "./SlashCommands";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";
import { SelectionActions, type SelectionAction } from "./SelectionActions";
import { foldsAround, itemText, useChatFind } from "./ChatFind";
import { flashRange, MarkMargin, MarksButton, MarksPanel, useMarkPaint } from "./ChatMarks";
import { CopyButton } from "./CopyPathButton";
import type { Activity } from "./ActivityMark";
import type { TerminalPaneHandle } from "./TerminalPane";
import {
  applyChunk,
  askedItem,
  chatItems,
  EMPTY_TRANSCRIPT,
  keepSameItems,
  prettyInput,
  queuedMessages,
  sentFiles,
  toolSummary,
  type ChatImageRef,
  type ChatItem,
  type ChatTranscript,
} from "@/lib/chat";
import { attachError, insertPaths, placeCaret, uploadAttachments, useFileDrop } from "@/lib/attach";
import { DropCue } from "./DropCue";
import { fileKind } from "@/lib/fileKind";
import { isAbsolutePath, resolvePath } from "@/lib/mdAssets";
import type { PostponedImage } from "@/lib/postponed";
import type { AskedCall, ChatEntry, SessionStatus, SlashCommand } from "@/types";
import { ChatCommandContext, commandName, type ChatCommandApi } from "./ChatCommand";
import { sessionKey, useApi, useNodeId } from "@/lib/node";
import { loadChatDraft, onChatDraft, saveChatDraft, splitQuote, withQuote } from "@/lib/chatDraft";
import { postponeTo } from "@/lib/postponed";
import {
  anchorOf,
  countSteps as stepCount,
  itemElement,
  markRange,
  newMark,
  onOpenChatMarks,
  stepsOf,
  takeChatMarksRequest,
  useChatMarks,
  type MarkAnchor,
} from "@/lib/chatMarks";
import { reveal } from "@/lib/codeNav";
import { readSideOverlay, useSideQuestions, type SideOverlay, type SideQuestion } from "@/lib/sideQuestions";
import { cn } from "@/lib/utils";
import { IS_MAC, chord } from "@/lib/shortcuts";

// How often the transcript is read: often while Claude is writing to it, rarely while it sits idle, and
// hardly at all from a tab nobody is looking at.
const POLL_ACTIVE_MS = 1000;
const POLL_IDLE_MS = 4000;
const POLL_HIDDEN_MS = 15000;
// Items drawn at first, and how many more each "show earlier" adds. A long session is thousands of them.
const PAGE = 150;
// Within this many pixels of the bottom counts as reading the latest, which new items keep in view.
const STICK_PX = 80;
// Room left above a reply that following stops at the start of, so its first line isn't under the edge.
const REPLY_GAP_PX = 12;
// How far down into the view a message of yours can still reach and count as gone up out of it.
const PIN_PX = 4;
// The least height of the line a message of yours is pinned in (its min-h below).
const PIN_BAR_MIN_PX = 47;

// What you asked: a message, or a command given something to do (a skill and its arguments). A bare
// command (a /model, a /compact) or a shell line isn't a question the replies after it answer.
const isAsk = (i: ChatItem) =>
  i.kind === "user" || (i.kind === "command" && !i.text.startsWith("!") && /\s/.test(i.text.trim()));

// A question or a plan is known by its call, so what is picked or typed in its card stays when the
// transcript's item takes over from the one its hooks gave.
const rowKey = (i: ChatItem) =>
  i.kind === "tool" && i.id && (i.name === "AskUserQuestion" || i.name === "ExitPlanMode") ? i.id : i.key;

/** The words of what was asked, for the line it is pinned as: a reply's own text, without the quote. */
function askedText(i: ChatItem): string {
  if (i.kind === "user") {
    const text = splitQuote(i.text)?.rest || i.text;
    return text || (i.images.length ? (i.images.length > 1 ? `${i.images.length} images` : "An image") : "");
  }
  return "text" in i ? i.text : "";
}

// Between the keys that answer a question or a plan: each one redraws Claude's dialog before it takes the next.
const QUESTION_KEY_GAP_MS = 150;

// How often the terminal is read for which dialog is up, while a permission and a question both wait.
const DIALOG_POLL_MS = 500;

// A tool permission, by the words of what a waiting session is blocked on. A question and a plan come through
// the same hook, and have cards of their own.
const isPermission = (label?: string) =>
  !!label?.startsWith("Wants to run ") && !/^Wants to run (AskUserQuestion|ExitPlanMode)\b/.test(label);

// The find key: ⌘F on a Mac, where Ctrl+F moves the caret in the message box; Ctrl+F elsewhere.

const baseName = (p: string) => p.split(/[\\/]/).pop() || "image";

// A copy button that shows while the pointer is over what it copies (each place names that its group),
// and always on a touch screen, which has no hover. Icon-only, and not selectable, so a selection dragged
// across the chat — and find, which reads the chat's text — never takes it in.
const COPY_BUTTON =
  "grid size-6 shrink-0 select-none place-items-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-100";

/**
 * The session's terminal, read as a chat. Claude's TUI keeps running in the terminal underneath: this
 * view reads the transcript Claude writes as it goes (GET /api/sessions/{id}/chat) and types into the
 * terminal the way you would, so the two are always the same conversation and switching between them
 * loses nothing. What only the terminal can do — a picker, a dialog with more than yes and no — is
 * one click away.
 */
export function ChatView({
  sessionId,
  workingDirectory,
  conversation: reported,
  closed,
  busy,
  activity,
  activityLabel,
  terminalRef,
  onShowTerminal,
  poolSlot,
  onReopen,
  onReopenWithOptions,
}: {
  sessionId: string;
  /** The session's folder, where a path in a reply (an image in its Markdown) starts. */
  workingDirectory?: string;
  /** The conversation the session last reported running: a new one (a /clear) is read at once. */
  conversation?: string | null;
  /** No live terminal: the conversation can be read, not added to. */
  closed: boolean;
  busy: boolean;
  activity?: Activity | null;
  activityLabel?: string;
  terminalRef: RefObject<TerminalPaneHandle | null>;
  onShowTerminal: () => void;
  /** Called with the place in the message box where the session's postponed-message buttons go. */
  poolSlot?: (el: HTMLElement | null) => void;
  /** Relaunch a closed session, resuming its conversation; the new one opens on the chat too. */
  onReopen?: () => void;
  /** The same through the create dialog, to change the model or permissions first. */
  onReopenWithOptions?: () => void;
}) {
  const api = useApi();
  const [transcript, setTranscript] = useState<ChatTranscript>(EMPTY_TRANSCRIPT);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState<SessionStatus | null>(null);
  const [asked, setAsked] = useState<AskedCall | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const draftKey = sessionKey(useNodeId(), sessionId);
  const atBottom = useRef(true);
  const [showJump, setShowJump] = useState(false);
  // The chat's own zoom, like the terminal's: one reading size for every session's chat, kept across
  // reloads, and apart from the terminal's — the two are set for different text.
  const [zoom, setZoom] = usePersistentZoom("chat");
  const [preview, setPreview] = useState<{ src: string; name: string; gallery?: LightboxImage[] } | null>(null);

  // ---- Reading the transcript ----
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const closedRef = useRef(closed);
  closedRef.current = closed;
  const activeRef = useRef(busy);
  activeRef.current = busy || activity === "waiting";
  const pokeRef = useRef<() => void>(() => {});
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    let inFlight = false;
    // Start from nothing: what was read for another session must not be continued for this one.
    transcriptRef.current = EMPTY_TRANSCRIPT;
    setTranscript(EMPTY_TRANSCRIPT);
    setLoaded(false);
    setFailed(false);
    setStatus(null);
    setAsked(null);
    const tick = async () => {
      window.clearTimeout(timer);
      if (inFlight) return;
      inFlight = true;
      let ok = false;
      try {
        const t = transcriptRef.current;
        const chunk = await api.getSessionChat(sessionId, t.conversation, t.offset);
        if (stopped) return;
        setTranscript((cur) => (transcriptRef.current = applyChunk(cur, chunk)));
        // Only when it changed: a new object every poll would redraw the whole chat every second.
        setStatus((cur) => (sameStatus(cur, chunk.status ?? null) ? cur : (chunk.status ?? null)));
        setAsked((cur) =>
          cur?.id === chunk.asked?.id && cur?.input === chunk.asked?.input ? cur : (chunk.asked ?? null)
        );
        setLoaded(true);
        setFailed(false);
        ok = true;
      } catch {
        // A read that fails (the node dropped, the file was busy, a node too old to have this) is retried
        // on the next tick; until one works, the view says so rather than spinning.
        if (!stopped) setFailed(true);
      } finally {
        inFlight = false;
      }
      // A closed session's conversation is done: one read is all there is.
      if (stopped || (closedRef.current && ok)) return;
      const wait = document.hidden ? POLL_HIDDEN_MS : activeRef.current ? POLL_ACTIVE_MS : POLL_IDLE_MS;
      timer = window.setTimeout(tick, wait);
    };
    pokeRef.current = () => void tick();
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    void tick();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      pokeRef.current = () => {};
    };
  }, [api, sessionId]);

  // A change of state is the moment something new was written: a turn ended, a tool started, a dialog
  // came up. Read then rather than waiting out the idle interval.
  // So is a new conversation: a /clear changes nothing else the session reports, and the chat would go
  // on showing the one it left until the next idle read.
  useEffect(() => {
    pokeRef.current();
  }, [busy, activity, reported]);

  const itemsRef = useRef<ChatItem[]>([]);
  const items = useMemo(
    () => (itemsRef.current = keepSameItems(itemsRef.current, chatItems(transcript.entries))),
    [transcript.entries]
  );
  // A closed session's queue went with it: nothing in it is coming.
  const queued = useMemo(() => (closed ? [] : queuedMessages(transcript.entries)), [closed, transcript.entries]);
  const queuedKeys = useMemo(() => queued.map((q) => q.key), [queued]);
  const info = useMemo(() => sessionInfo(status, transcript.entries), [status, transcript.entries]);
  const shown = items.length > limit ? items.slice(items.length - limit) : items;
  const hidden = items.length - shown.length;
  // What Claude is asking, while the transcript doesn't have it. Drawn under the items rather than as one of
  // them: a mark or a find would hold on to a key that goes when the transcript's own item comes.
  const askedNow = useMemo(
    () => (closed ? null : askedItem(asked, transcript.entries)),
    [closed, asked, transcript.entries]
  );
  const drawn = askedNow ? [...shown, askedNow] : shown;
  const conversation = transcript.conversation;
  const images = useMemo<ChatImageSource>(
    () => ({
      url: (image) =>
        conversation && image.at != null && image.n != null
          ? api.chatImageUrl(sessionId, conversation, { uuid: image.uuid, at: image.at, n: image.n })
          : null,
      open: (src, name, gallery) => setPreview({ src, name, gallery }),
      dir: workingDirectory,
      file: (path, download) =>
        workingDirectory || isAbsolutePath(path)
          ? api.serverFileUrl(resolvePath(workingDirectory ?? "", path), download)
          : null,
    }),
    [api, sessionId, conversation, workingDirectory]
  );

  // ---- Scrolling: follow new items while reading the latest, stay put while reading back ----
  // A reply from Claude that came in while following is read from its start: following goes no further
  // down than its top, so one longer than the view stops there, the way a reply is read, rather than
  // landing on its last lines. It holds for the read that brought it, while that settles; the next read
  // with no reply in it lets go, so the tools Claude goes on to run are followed as before.
  const replyKey = useRef<string | null>(null);
  const lastKey = useRef<string | null>(null);
  // Where following last put the view, to tell its own scrolling from the reader's.
  const followedTo = useRef(-1);
  // The bar a message of yours is pinned in (below) covers the top of the view: what is scrolled to the top
  // goes under it, not under the edge.
  const pinBarRef = useRef<HTMLDivElement>(null);
  const pinBarHeight = () => pinBarRef.current?.offsetHeight ?? 0;
  const follow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    let top = el.scrollHeight;
    const reply = replyKey.current && contentRef.current && itemElement(contentRef.current, replyKey.current);
    // Its box lays out nothing of its own (display: contents): where it is, is where its row is.
    const row = reply && reply.firstElementChild;
    if (row)
      top = Math.min(
        top,
        el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - REPLY_GAP_PX - pinBarHeight()
      );
    el.scrollTop = top;
    followedTo.current = el.scrollTop;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
    setShowJump(!atBottom.current);
  }, []);
  // ---- The message of yours that what is in view answers, pinned above it ----
  // The last you sent that has gone up out of view: coming back to a session, or reading down a long run of
  // replies, it says what they are about without scrolling back for it.
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const [pinned, setPinned] = useState<ChatItem | null>(null);
  const pinFrame = useRef(0);
  const placePin = useCallback(() => {
    cancelAnimationFrame(pinFrame.current);
    pinFrame.current = requestAnimationFrame(() => {
      const el = scrollRef.current;
      const content = contentRef.current;
      if (!el || !content) return;
      const top = el.getBoundingClientRect().top;
      const asked = shownRef.current.filter(isAsk);
      let found: ChatItem | null = null;
      for (let i = asked.length - 1; i >= 0; i--) {
        // Its box lays out nothing of its own (display: contents): its row is where it is.
        const row = itemElement(content, asked[i].key)?.firstElementChild;
        // Gone up out of view, or under the bar, which hides it as well (to the pixel its height is rounded to).
        if (row && row.getBoundingClientRect().bottom <= top + Math.max(PIN_PX, pinBarHeight() + 1)) {
          found = asked[i];
          break;
        }
      }
      setPinned((cur) => (cur?.key === found?.key ? cur : found));
    });
  }, []);
  useEffect(() => () => cancelAnimationFrame(pinFrame.current), []);
  useLayoutEffect(placePin, [items, limit, placePin]);
  // To the message itself, clear of the bar: the one before it is pinned there once it's in view.
  const goingToAsked = useRef<string | null>(null);
  const scrollToAsked = (key: string) => {
    const el = scrollRef.current;
    const row = contentRef.current && itemElement(contentRef.current, key)?.firstElementChild;
    if (!el || !row) return;
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - REPLY_GAP_PX - pinBarHeight();
  };
  const goToPinned = () => {
    if (!pinned) return;
    goingToAsked.current = pinned.key;
    scrollToAsked(pinned.key);
  };
  // The bar came, went or changed height under what was just scrolled to the top: put that clear of it again.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const going = goingToAsked.current;
    goingToAsked.current = null;
    if (going) scrollToAsked(going);
    else if (el && replyKey.current && Math.abs(el.scrollTop - followedTo.current) <= 1) follow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinned, follow]);
  // What the browser scrolls to the top itself (a heading clicked in a reply, a #link to one) stops below the
  // bar as well. With no bar yet, the room of its least height: scrolling there usually brings one in.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const bar = pinBarRef.current;
    if (!el) return;
    const pad = () => {
      el.style.scrollPaddingTop = `${Math.max(bar?.offsetHeight ?? 0, PIN_BAR_MIN_PX)}px`;
    };
    pad();
    if (!bar || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(pad);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [pinned]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
    // Read down to the end: from here on the latest is followed again.
    if (atBottom.current && Math.abs(el.scrollTop - followedTo.current) > 1) replyKey.current = null;
    setShowJump(!atBottom.current);
    placePin();
  };
  const toBottom = useCallback(() => {
    replyKey.current = null;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottom.current = true;
    setShowJump(false);
  }, []);
  useLayoutEffect(() => {
    const before = lastKey.current;
    lastKey.current = items.length ? items[items.length - 1].key : null;
    if (before === lastKey.current || !atBottom.current) return;
    // What this read added; none on opening the chat or a new conversation, which start at the bottom.
    const from = before === null ? -1 : items.findIndex((i) => i.key === before);
    const added = from < 0 ? [] : items.slice(from + 1);
    replyKey.current = added.find((i) => i.kind === "assistant")?.key ?? null;
  }, [items]);
  useLayoutEffect(() => {
    if (atBottom.current) follow();
  }, [items, askedNow, queued, busy, activity, follow]);
  // Rendered Markdown and images settle after layout; keep the bottom in view while they do.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (atBottom.current) follow();
      placePin();
    });
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [follow, placePin]);

  const showEarlier = () => {
    const el = scrollRef.current;
    const before = el ? el.scrollHeight - el.scrollTop : 0;
    setLimit((l) => l + PAGE);
    // Keep what was at the top of the view where it was, rather than jumping to the new top.
    requestAnimationFrame(() => {
      if (el) el.scrollTop = el.scrollHeight - before;
    });
  };

  // ---- Find: Ctrl/⌘+F and the button in the corner ----
  const itemCount = items.length;
  const revealItem = useCallback(
    // In whole pages, as "show earlier" draws them, so its count stays in step.
    (i: number) => setLimit((l) => Math.max(l, Math.ceil((itemCount - i) / PAGE) * PAGE)),
    [itemCount]
  );
  const find = useChatFind({
    items,
    extraKeys: queuedKeys,
    shownFrom: hidden,
    contentRef,
    scrollRef,
    revealItem,
    onScrolled: onScroll,
  });

  // The corner's buttons go in the line while it is there, in the middle of its height, with the room they
  // take (more with find open) kept clear of the message.
  const cornerRef = useRef<HTMLDivElement>(null);
  const [corner, setCorner] = useState<{ top: number; width: number } | null>(null);
  const placeCorner = useCallback(() => {
    const box = cornerRef.current;
    const buttons = box?.lastElementChild as HTMLElement | null | undefined;
    let next: { top: number; width: number } | null = null;
    if (pinned && box && buttons) {
      const right = box.getBoundingClientRect().right;
      // Only what is on the buttons' own row: a find bar that wrapped hangs below the line, not in it.
      const row = buttons.getBoundingClientRect().top;
      const left = Math.min(
        ...[...box.children].map((c) => c.getBoundingClientRect()).filter((r) => Math.abs(r.top - row) < 4).map((r) => r.left)
      );
      // In the middle of the line above its bottom border.
      next = { top: Math.max(0, (pinBarHeight() - 1 - buttons.offsetHeight) / 2), width: Math.ceil(right - left) + 24 };
    }
    setCorner((cur) => (cur?.top === next?.top && cur?.width === next?.width ? cur : next));
  }, [pinned]);
  useLayoutEffect(placeCorner, [placeCorner, zoom, find.open]);
  // And again as the pane is resized, or the find bar's row wraps.
  useEffect(() => {
    const box = cornerRef.current;
    if (!box || !pinned || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(placeCorner);
    ro.observe(box);
    for (const c of box.children) ro.observe(c);
    return () => ro.disconnect();
  }, [placeCorner, pinned, find.open]);

  // ---- Zoom: the buttons, Ctrl/⌘ with + - 0, and Ctrl/⌘-wheel, the keys the terminal answers to ----
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const stepZoom = useCallback((delta: number) => setZoom(steppedZoom(zoomRef.current, delta)), [setZoom]);
  // Only while the chat has focus — the browser's own zoom, which takes the whole app with it, is what
  // these keys do anywhere else. Its find, too.
  const onKeyDown = (e: React.KeyboardEvent) => {
    // Only from the conversation itself: in the message box, the postponed pool or a picture opened full
    // size, Esc is theirs.
    if (e.key === "Escape" && find.open && !e.defaultPrevented && !preview && scrollRef.current?.contains(e.target as Node)) {
      e.preventDefault();
      find.close();
      return;
    }
    if (e.altKey || !(e.ctrlKey || e.metaKey)) return;
    if (!e.shiftKey && (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey) && (e.key.toLowerCase() === "f" || e.code === "KeyF")) {
      e.preventDefault();
      find.start();
      return;
    }
    const delta = zoomKey(e);
    if (delta === null) return;
    e.preventDefault();
    if (delta === 0) setZoom(1);
    else stepZoom(delta);
  };
  useWheelZoom(scrollRef, stepZoom);

  const waiting = activity === "waiting";
  // A question Claude is waiting on: the call its hooks say it is asking (another call of the same message
  // can come after it), or else the newest thing in the conversation is its AskUserQuestion, with no answer
  // yet. That much is read off the transcript, so it doesn't need the hooks' "waiting" to be seen.
  const last =
    askedNow ??
    (asked && items.find((i) => i.kind === "tool" && i.id === asked.id && !i.result)) ??
    items[items.length - 1];
  const askedQuestion =
    !closed && last?.kind === "tool" && last.name === "AskUserQuestion" && !last.result && parseQuestions(last.input)
      ? last.key
      : null;
  // The same for a plan waiting on approval: its ExitPlanMode, unanswered.
  const askedPlan =
    !closed && last?.kind === "tool" && last.name === "ExitPlanMode" && !last.result && parsePlan(last.input)
      ? last.key
      : null;
  const readScreen = useCallback(() => terminalRef.current?.screenLines() ?? [], [terminalRef]);
  // Claude puts up one dialog at a time: a command asking for permission in the same message as the question
  // holds it back. The terminal shows which of the two is up, and that one is answered from here.
  const [permissionFirst, setPermissionFirst] = useState(false);
  const permissionToo = waiting && isPermission(activityLabel) && !!(askedQuestion || askedPlan);
  const askedInput = last?.kind === "tool" ? last.input : null;
  const permissionUp = useCallback(
    () => permissionOnScreen(readScreen(), parseQuestions(askedInput) ?? []),
    [readScreen, askedInput]
  );
  useEffect(() => {
    if (!permissionToo) return;
    const read = () => setPermissionFirst(permissionUp());
    read();
    const timer = window.setInterval(read, DIALOG_POLL_MS);
    return () => {
      window.clearInterval(timer);
      setPermissionFirst(false);
    };
  }, [permissionToo, permissionUp]);
  const questionKey = permissionFirst ? null : askedQuestion;
  const planKey = permissionFirst ? null : askedPlan;
  const answerQuestion = async (keys: string[]) => {
    for (const k of keys) {
      if (!terminalRef.current?.sendKeys(k)) return false;
      await new Promise((r) => window.setTimeout(r, QUESTION_KEY_GAP_MS));
    }
    window.setTimeout(() => pokeRef.current(), 300);
    return true;
  };
  const keys = (data: string) => {
    // The question took the permission's place since the terminal was last read: the key would answer that.
    if (permissionToo && !permissionUp()) return setPermissionFirst(false);
    if (!terminalRef.current?.sendKeys(data)) return;
    window.setTimeout(() => pokeRef.current(), 300);
  };

  // The session's commands, for a code span in a reply that names one to get Run and Copy (see
  // ChatCommand). Read again when a turn ends: the turn may have added a skill.
  const [commands, setCommands] = useState<Map<string, SlashCommand> | null>(null);
  useEffect(() => {
    if (busy) return;
    let stale = false;
    api
      .getSessionCommands(sessionId)
      .then((list) => {
        if (!stale) setCommands(new Map(list.map((c) => [c.name.toLowerCase(), c])));
      })
      .catch(() => {
        // A node too old to have the list, or one that dropped: the spans stay plain.
      });
    return () => {
      stale = true;
    };
  }, [api, sessionId, busy]);
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const runCommand = useCallback(
    async (text: string) => {
      const term = terminalRef.current;
      if (!term?.isReady() || !(await term.sendMessage({ text, imagePaths: [] }))) return false;
      // What was sent is the latest, as a message sent from the box is.
      toBottom();
      pokeRef.current();
      // A bare /model, /config, /context… answers in the terminal; the chat would show nothing.
      const bare = text.match(/^\/(\S+)$/);
      if (bare && commandsRef.current?.get(bare[1].toLowerCase())?.dialog) onShowTerminal();
      return true;
    },
    [terminalRef, toBottom, onShowTerminal]
  );
  const commandApi = useMemo<ChatCommandApi | null>(() => {
    if (!commands?.size) return null;
    return {
      isCommand: (text) => {
        const name = commandName(text);
        return name !== null && commands.has(name.toLowerCase());
      },
      run: closed ? null : runCommand,
      blocked: waiting || questionKey || planKey ? "Answer Claude's question first" : null,
    };
  }, [commands, closed, runCommand, waiting, questionKey, planKey]);

  // Text selected in the conversation, quoted over the message box for the reply to go under, as a
  // messenger replies to a message. Through the draft, which the box hears changes of.
  const reply = (quote: string) => {
    saveChatDraft(draftKey, { ...loadChatDraft(draftKey), quote });
    // At once, so what is typed straight after the click goes into the box.
    const el = rootRef.current?.querySelector<HTMLTextAreaElement>("[data-chat-composer]");
    if (!el) return;
    el.focus();
    el.selectionStart = el.selectionEnd = el.value.length;
  };

  // ---- Marks: bookmarks, notes and to-dos on the conversation's text, kept on the node ----
  const marks = useChatMarks(api, sessionId, conversation);
  const order = useMemo(() => new Map(items.map((it, i) => [it.key, i])), [items]);
  const spots = useMarkPaint({ marks: marks.marks, contentRef, layerRef, zoom, drawn: items, shownFrom: hidden });
  const [marksOpen, setMarksOpen] = useState(false);
  // The mark the list is opened on (from its marker), and one whose note is to be written at once.
  const [markFocus, setMarkFocus] = useState<string | null>(null);
  const [markEditing, setMarkEditing] = useState<string | null>(null);
  const openTodos = marks.marks.filter((m) => m.todo && !m.todo.done).length;
  const openMarks = (focus: string | null = null) => {
    setMarkFocus(focus);
    setMarksOpen(true);
    // Another device may have changed them since they were read.
    marks.refresh();
  };
  const closeMarks = useCallback(() => {
    setMarksOpen(false);
    setMarkFocus(null);
  }, []);
  const doneEditing = useCallback(() => setMarkEditing(null), []);
  // Asked for from the session's row, by the counter of its to-dos: opened here once the chat is up.
  const openMarksRef = useRef(openMarks);
  openMarksRef.current = openMarks;
  useEffect(() => {
    const take = () => {
      if (takeChatMarksRequest(draftKey)) openMarksRef.current();
    };
    take();
    return onOpenChatMarks((key) => {
      if (key === draftKey) take();
    });
  }, [draftKey]);

  // ---- Side questions (/btw): answered in an overlay the transcript never sees, read off the terminal ----
  const side = useSideQuestions(api, sessionId, conversation);
  const refreshSide = side.refresh;
  const addSide = side.add;
  const setSideCollapsed = side.setCollapsed;
  // Another device may have kept one since: read again when the session's state changes, as the chat is.
  useEffect(() => refreshSide(), [refreshSide, busy, activity]);
  // The overlay while it is up, and the kept exchange it showed, once it has been kept.
  const [overlay, setOverlay] = useState<SideOverlay | null>(null);
  const [overlayKept, setOverlayKept] = useState<string | null>(null);
  const lastItemRef = useRef<string | null>(null);
  lastItemRef.current = items.length ? items[items.length - 1].key : null;
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  useEffect(() => {
    setOverlay(null);
    setOverlayKept(null);
    if (closed) return;
    let stopped = false;
    // The overlay being watched: the question, where in the chat it was asked, and how its copy went.
    let seen: { question: string | null; after: string | null; settled: number; tries: number; busy: boolean } | null = null;
    const tick = async () => {
      // Not before the conversation is read: where in it the question was asked is part of what is kept.
      if (document.hidden || !loadedRef.current) return;
      const o = readSideOverlay(terminalRef.current?.screenLines() ?? []);
      setOverlay((cur) => (cur?.question === o?.question && cur?.answered === o?.answered ? cur : o));
      if (!o) {
        if (seen) setOverlayKept(null);
        seen = null;
        return;
      }
      if (!seen || seen.question !== o.question) {
        seen = { question: o.question, after: lastItemRef.current, settled: 0, tries: 0, busy: false };
        setOverlayKept(null);
      }
      // Answered on two reads running, so what is copied is the whole of it; a copy that didn't come is
      // asked for once more.
      if (!o.answered || seen.busy || seen.tries >= 2 || ++seen.settled < 2) return;
      const s = seen;
      s.busy = true;
      s.tries++;
      const answer = await terminalRef.current?.captureCopy("c", 3000);
      if (stopped || seen !== s) return;
      if (!answer?.trim()) {
        s.busy = false;
        return;
      }
      s.tries = 2;
      const kept = await addSide({ question: s.question, answer, after: s.after });
      if (!stopped && seen === s && kept) setOverlayKept(kept.id);
    };
    const timer = window.setInterval(() => void tick(), 700);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [closed, terminalRef, addSide]);
  const closeOverlay = useCallback(() => terminalRef.current?.sendKeys("\x1b"), [terminalRef]);
  // Each after the item it was asked after; one whose item isn't in the chat (cut from a long one) first.
  const sideAfter = useMemo(() => {
    const by = new Map<string | null, SideQuestion[]>();
    for (const q of side.list) {
      const at = q.after !== null && order.has(q.after) ? q.after : null;
      by.set(at, [...(by.get(at) ?? []), q]);
    }
    return by;
  }, [side.list, order]);
  const sideCard = (q: SideQuestion) => (
    <ChatSideQuestion
      key={q.id}
      question={q.question}
      answer={q.answer}
      dir={workingDirectory}
      collapsed={q.collapsed}
      onToggle={() => setSideCollapsed(q.id, !q.collapsed)}
      onClose={
        overlay && q.id === overlayKept
          ? () => {
              closeOverlay();
              setSideCollapsed(q.id, true);
            }
          : undefined
      }
    />
  );

  // On an item of the conversation only: what is queued isn't one yet, and has no place to keep a mark.
  const markSelection = (action: SelectionAction, range: Range) => {
    const content = contentRef.current;
    if (!content || !conversation) return;
    if (action === "steps") {
      const steps = stepsOf(content, range).filter((a) => order.has(a.itemKey));
      if (steps.length) marks.add(steps.map((a) => newMark(a, "todo")));
      return;
    }
    const anchor = anchorOf(content, range);
    if (!anchor || !order.has(anchor.itemKey)) return;
    const mark = newMark(anchor, action === "note" ? "bookmark" : action);
    marks.add([mark]);
    if (action === "note") {
      setMarkEditing(mark.id);
      openMarks(mark.id);
    }
  };
  const countSteps = useCallback(
    (range: Range) => (contentRef.current ? stepCount(contentRef.current, range) : 0),
    []
  );
  // Going to a mark from the list: drawn first if it is further back than the chat has drawn.
  const goingTo = useRef<MarkAnchor | null>(null);
  const showMark = useCallback(
    (mark: MarkAnchor) => {
      const content = contentRef.current;
      if (!content) return;
      let range = markRange(content, mark);
      if (!range) {
        // Its text is gone from the item (Claude rewrote it while writing): the item, then.
        const item = itemElement(content, mark.itemKey);
        if (!item) return;
        range = document.createRange();
        range.selectNodeContents(item);
      }
      for (const fold of foldsAround(range)) fold.open = true;
      reveal(range);
      onScroll();
      flashRange(range);
      // On a phone the list covers the chat: out of the way of what it went to.
      if (window.matchMedia?.("(max-width: 640px)").matches) closeMarks();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [closeMarks]
  );
  const goToMark = (mark: MarkAnchor) => {
    const i = order.get(mark.itemKey);
    if (i === undefined) return;
    if (i < hidden) {
      goingTo.current = mark;
      revealItem(i);
    } else showMark(mark);
  };
  useLayoutEffect(() => {
    const mark = goingTo.current;
    if (!mark || (order.get(mark.itemKey) ?? -1) < hidden) return;
    goingTo.current = null;
    showMark(mark);
  }, [shown, order, hidden, showMark]);

  // A click on the quote of a reply sent: to the text it quotes, the latest place before the reply that
  // has it. Looked for in the page where the item is drawn, as a mark is; further back, in the item's
  // Markdown, with what Markdown adds to the words left out.
  const goToQuoted = (replyKey: string, quote: string) => {
    const content = contentRef.current;
    const at = order.get(replyKey);
    if (!content || at === undefined) return;
    const bare = (s: string) => s.replace(/[\s`*_~#>|\[\]]/g, "");
    const needle = bare(quote);
    if (!needle) return;
    for (let i = at - 1; i >= 0; i--) {
      const item = items[i];
      // A reply's own quote isn't where the words are from: what was written under it is.
      const text = item.kind === "user" ? (splitQuote(item.text)?.rest ?? item.text) : itemText(item);
      const anchor = { itemKey: item.key, quote, n: Infinity };
      if ((i >= hidden && item.kind !== "user" && markRange(content, anchor)) || bare(text).includes(needle)) {
        goToMark(anchor);
        return;
      }
    }
  };
  const onQuoteClick = (e: React.MouseEvent | React.KeyboardEvent) => {
    const el = (e.target as Element).closest?.("[data-reply-quote]");
    if (!el) return;
    if ("key" in e && e.key !== "Enter" && e.key !== " ") return;
    // The end of picking out some of the quote's words is no click on it.
    if (e.type === "click" && !window.getSelection()?.isCollapsed) return;
    const key = el.closest("[data-find-key]")?.getAttribute("data-find-key");
    const quote = el.getAttribute("data-reply-quote");
    if (!key || !quote) return;
    e.preventDefault();
    goToQuoted(key, quote);
  };

  // Marks, find and zoom: in the corner, or in the line a message of yours is pinned in while there is one.
  const cornerControls = (
    <>
      {find.bar}
      <ZoomControls
        zoom={zoom}
        onChange={setZoom}
        leading={
          <>
            <MarksButton marks={marks.marks} open={marksOpen} onClick={() => (marksOpen ? closeMarks() : openMarks())} />
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              title={`Find in the chat (${chord("mod", "F")})`}
              aria-pressed={find.open}
              onClick={find.open ? find.close : find.start}
            >
              <Search className="size-4" />
            </Button>
          </>
        }
        className={cn(
          "relative mr-0 transition-opacity",
          zoom === 1 &&
            !find.open &&
            !marksOpen &&
            !openTodos &&
            "opacity-0 focus-within:opacity-100 group-hover:opacity-100 [@media(pointer:coarse)]:opacity-100"
        )}
      />
    </>
  );

  const view = (
    <div
      ref={rootRef}
      data-owns-image-paste
      onKeyDown={onKeyDown}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <div className="group relative min-h-0 flex-1">
        {/* Focusable, so a click in the conversation keeps the keyboard in the chat — and Ctrl+F with it. */}
        <div
          ref={scrollRef}
          data-chat-scroll
          tabIndex={-1}
          onScroll={onScroll}
          className="h-full overflow-y-auto overscroll-contain outline-none"
        >
          {/* The margin's markers are laid out around the content, outside its zoom: placed by where the
              marked lines are on screen, which the zoom has already had its say in. */}
          <div ref={layerRef} className="relative">
            {/* CSS zoom rather than a font size: it scales the cards, code and spacing with the text, and
                takes part in layout, so the scroll height and the stick-to-bottom stay right. On a phone the
                margin is too narrow for the markers: given room while there are any. */}
            <div
              ref={contentRef}
              style={{ zoom }}
              onClick={onQuoteClick}
              onKeyDown={onQuoteClick}
              className={cn(
                "mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-4",
                marks.marks.length > 0 && "max-sm:pl-7"
              )}
            >
              {hidden > 0 ? (
                <button
                  type="button"
                  className="self-center rounded-full border px-3 py-1 text-xs text-muted-foreground hover:bg-muted"
                  onClick={showEarlier}
                >
                  Show earlier ({hidden})
                </button>
              ) : (
                transcript.truncated && (
                  <p className="self-center text-xs text-muted-foreground">
                    The start of this long conversation isn't loaded here. The terminal has all of it.
                  </p>
                )
              )}
              {loaded && sideAfter.get(null)?.map(sideCard)}
              {!loaded ? (
                <p className="flex items-center gap-2 self-center py-8 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  {failed ? "Couldn't read the conversation. Trying again…" : "Reading the conversation…"}
                </p>
              ) : drawn.length === 0 && queued.length === 0 ? (
                <p className="self-center py-8 text-center text-sm text-muted-foreground">
                  {closed
                    ? "This session left no conversation to show."
                    : transcript.conversation
                      ? "Nothing said yet."
                      : "Nothing said yet. Write below, or in the terminal."}
                </p>
              ) : (
                // Each in a box of its own, with nothing of its own to lay out, for find to know it by.
                drawn.map((item) => (
                  <Fragment key={rowKey(item)}>
                    <div data-find-key={item === askedNow ? undefined : item.key} className="contents">
                      {item.kind === "tool" && item.name === "AskUserQuestion" && parseQuestions(item.input) ? (
                        <ChatQuestion
                          input={item.input}
                          result={item.result}
                          pending={item.key === questionKey}
                          held={permissionFirst && item.key === askedQuestion}
                          readScreen={readScreen}
                          onAnswer={answerQuestion}
                          onShowTerminal={onShowTerminal}
                        />
                      ) : item.kind === "tool" && item.name === "ExitPlanMode" && parsePlan(item.input) ? (
                        <ChatPlan
                          callId={item.id}
                          input={item.input}
                          result={item.result}
                          pending={item.key === planKey}
                          held={permissionFirst && item.key === askedPlan}
                          readScreen={readScreen}
                          onAnswer={answerQuestion}
                          onShowTerminal={onShowTerminal}
                        />
                      ) : (
                        // Busy only matters to a tool still waiting on its result: the rest stay as drawn.
                        <ChatRow
                          item={item}
                          sessionBusy={busy && item.kind === "tool" && !item.result}
                          images={images}
                        />
                      )}
                    </div>
                    {sideAfter.get(item.key)?.map(sideCard)}
                  </Fragment>
                ))
              )}
              {loaded && overlay && !overlayKept && (
                <ChatSideQuestion
                  question={overlay.question}
                  answer={null}
                  pending={overlay.answered ? "Reading the answer…" : "Answering…"}
                  onClose={closeOverlay}
                />
              )}
              {loaded &&
                queued.map((q) => (
                  <div key={q.key} data-find-key={q.key} className="flex flex-col items-end gap-1">
                    <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm border border-dashed px-3.5 py-2 text-sm text-muted-foreground">
                      {q.text}
                    </div>
                    <span data-find-skip className="flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Clock className="size-3" /> Queued — Claude reads it as soon as it can
                    </span>
                  </div>
                ))}
            </div>
            <MarkMargin
              spots={spots}
              onToggle={(m) => marks.update(m.id, { todo: { done: !m.todo?.done } })}
              onOpen={(m) => openMarks(m.id)}
            />
          </div>
        </div>
        {pinned && (
          // Over the top of the conversation, clear of its scrollbar. The message in the conversation's column,
          // at the chat's own zoom, as what it pins.
          <div
            ref={pinBarRef}
            // Tall enough for the corner's buttons (34px) with as much room below them as above.
            className="absolute left-0 top-0 z-10 flex min-h-[47px] items-center border-b bg-background/95 backdrop-blur-sm"
            style={{ right: "var(--scrollbar-w)" }}
          >
            <span className="flex-1 basis-0" />
            <button
              type="button"
              title="Go to your message"
              onClick={goToPinned}
              style={{ zoom }}
              className="flex min-w-0 flex-[0_1_48rem] items-start gap-2 px-4 py-1.5 text-left text-sm text-muted-foreground hover:text-foreground"
            >
              <CornerDownRight className="mt-0.5 size-3.5 shrink-0 -scale-x-100" />
              <span className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words">{askedText(pinned)}</span>
            </button>
            {/* Room for the corner's buttons, which sit in the line while it is there. */}
            <span className="flex-1 basis-0" style={{ minWidth: corner?.width }} />
          </div>
        )}
        {/* In the corner, like the terminal's, or in the line above while a message is pinned in it: the same
            buttons in the same place in the page, so a find being typed into stays as it is when the line comes.
            Shown on hover, and pinned open once zoomed, since a size that isn't the default should say so and
            offer the way back. The find bar opens beside it, and under it where the two don't fit side by side. */}
        <div
          ref={cornerRef}
          style={corner ? { top: corner.top } : undefined}
          className="pointer-events-none absolute left-4 right-4 top-3 z-20 flex flex-wrap-reverse items-start justify-end gap-1.5 [&>*]:pointer-events-auto"
        >
          {cornerControls}
        </div>
        {marksOpen && (
          <div className="absolute right-4 top-12 z-20">
            <MarksPanel
              store={marks}
              order={order}
              focus={markFocus}
              editing={markEditing}
              onEdited={doneEditing}
              onGo={goToMark}
              onClose={closeMarks}
            />
          </div>
        )}
        {showJump && (
          <button
            type="button"
            title="Jump to the latest"
            onClick={toBottom}
            className="absolute bottom-3 right-4 grid size-9 place-items-center rounded-full border bg-background shadow-md hover:bg-muted"
          >
            <ArrowDown className="size-5" />
          </button>
        )}
      </div>

      {/* A question and a plan have their own cards in the conversation; the bar is for everything else
          Claude waits on. */}
      {!closed && waiting && !questionKey && !planKey && (
        <WaitingBar label={activityLabel} onKeys={keys} onShowTerminal={onShowTerminal} />
      )}
      {!closed && busy && !waiting && (
        <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-4 pb-1 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span className="min-w-0 flex-1 truncate">{activityLabel || "Claude is working…"}</span>
          <Button variant="ghost" size="sm" className="h-7 gap-1.5" title="Stop (Esc)" onClick={() => keys("\x1b")}>
            <Square className="size-3.5" /> Stop
          </Button>
        </div>
      )}
      {closed ? (
        // The postponed pool still reads and discards in a closed session, so its buttons stay.
        <div className="border-t px-4 py-2">
          <div className="relative mx-auto flex w-full max-w-3xl items-center gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-center gap-x-3 gap-y-1.5">
              <p className="py-1 text-sm text-muted-foreground">
                {onReopen ? "The session is closed." : "The session is closed. Reopen it to carry on the conversation."}
              </p>
              {onReopen && (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" className="h-8 gap-1.5" onClick={onReopen}>
                    <Play className="size-3.5" /> Reopen session
                  </Button>
                  {onReopenWithOptions && (
                    <Button size="sm" variant="outline" className="h-8 gap-1.5" onClick={onReopenWithOptions}>
                      <Pencil className="size-3.5" /> Reopen with options…
                    </Button>
                  )}
                </div>
              )}
            </div>
            <div ref={poolSlot} className="contents" />
          </div>
        </div>
      ) : (
        <Composer
          sessionId={sessionId}
          terminalRef={terminalRef}
          blocked={waiting || !!questionKey || !!planKey}
          busy={busy}
          onSent={() => {
            // What you send is the latest, and what you'll want to see next: follow it, wherever you had scrolled
            // to (a long reply stops at its start, and the view would otherwise stay up there).
            toBottom();
            pokeRef.current();
          }}
          onShowTerminal={onShowTerminal}
          poolSlot={poolSlot}
          info={info}
          zoom={zoom}
          onPreview={(src, name, gallery) => setPreview({ src, name, gallery })}
        />
      )}
      <SelectionActions
        rootRef={contentRef}
        onReply={closed ? undefined : reply}
        onMark={markSelection}
        countSteps={countSteps}
      />
      {/* On the page itself: the panes it could open in are positioned, and would hold it to their box. */}
      {preview &&
        createPortal(
          <ImageLightbox
            src={preview.src}
            name={preview.name}
            gallery={preview.gallery}
            onClose={() => setPreview(null)}
          />,
          document.body
        )}
    </div>
  );
  return <ChatCommandContext.Provider value={commandApi}>{view}</ChatCommandContext.Provider>;
}

/**
 * Claude is stopped on a question in the terminal. A tool permission has two answers worth a button —
 * the first choice is always "Yes", and Esc is always "No" — so those are typed for you. Anything
 * else (a plan or a question the chat couldn't read) is answered in the terminal.
 */
function WaitingBar({
  label,
  onKeys,
  onShowTerminal,
}: {
  label?: string;
  onKeys: (data: string) => void;
  onShowTerminal: () => void;
}) {
  const permission = isPermission(label);
  return (
    <div className="mx-auto mb-2 w-full max-w-3xl px-4">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2">
        <AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="min-w-0 flex-1 break-words text-sm">{label || "Claude is waiting for you"}</span>
        <div className="flex shrink-0 gap-1.5">
          {permission && (
            <>
              <Button size="sm" className="h-7" onClick={() => onKeys("1")}>
                Allow
              </Button>
              <Button size="sm" variant="outline" className="h-7" onClick={() => onKeys("\x1b")}>
                Deny
              </Button>
            </>
          )}
          <Button size="sm" variant="ghost" className="h-7 gap-1.5" onClick={onShowTerminal}>
            <TerminalSquare className="size-3.5" /> {permission ? "Terminal" : "Answer in terminal"}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Where the chat's images come from, and what a click on one does. */
interface ChatImageSource {
  /** The image's URL, or null when its node didn't say where it is. */
  url: (image: ChatImageRef) => string | null;
  /** Open one full size; `gallery` is the set it is one of, to go through with the arrow keys. */
  open: (src: string, name: string, gallery?: LightboxImage[]) => void;
  /** The session's folder: an image a reply's Markdown shows is read from the disk, its path from here. */
  dir?: string;
  /** A file on the session's disk (absolute, or relative to its folder) by URL; null when there's no telling where. */
  file: (path: string, download?: boolean) => string | null;
}

// Memoized: the chat redraws on every key typed in find and on every read of the transcript, and a row
// redrawn parses its Markdown again — for a long chat, a pause each time.
const ChatRow = memo(function ChatRow({
  item,
  sessionBusy,
  images,
}: {
  item: ChatItem;
  sessionBusy: boolean;
  images: ChatImageSource;
}) {
  switch (item.kind) {
    case "user":
      return (
        // The button to the bubble's left, in the room its 85% leaves, clear of the text.
        <div className="group/msg flex items-end justify-end gap-1">
          {item.text && (
            <CopyButton text={item.text} title="Copy message" className={cn(COPY_BUTTON, "group-hover/msg:opacity-100")} />
          )}
          <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-muted px-3.5 py-2 text-sm">
            <UserText text={item.text} />
            {item.images.length > 0 && (
              <ChatImages images={item.images} source={images} name="Image" className={item.text ? "mt-2" : undefined} />
            )}
            {item.queued && (
              <span data-find-skip className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
                <Clock className="size-3" /> Sent while Claude was working
              </span>
            )}
          </div>
        </div>
      );
    case "command":
      return (
        <div className="flex justify-end">
          <code className="max-w-[85%] truncate rounded-md bg-muted px-2 py-1 font-mono text-xs">{item.text}</code>
        </div>
      );
    case "output":
      return (
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/60 px-3 py-2 font-mono text-xs text-muted-foreground">
          {item.text}
        </pre>
      );
    case "notice":
      return (
        <div
          className={cn(
            "flex items-center gap-3 text-xs",
            item.tone === "error" ? "text-destructive" : "text-muted-foreground"
          )}
        >
          <span className="h-px flex-1 bg-border" />
          <span className="max-w-[80%] text-center">{item.text}</span>
          <span className="h-px flex-1 bg-border" />
        </div>
      );
    case "summary":
      return (
        <Fold title="Summary of the earlier conversation" className="text-muted-foreground">
          <div className="whitespace-pre-wrap break-words text-xs">{item.text}</div>
        </Fold>
      );
    case "assistant":
      return (
        // The button in the space under the reply's last paragraph, which ends in a margin of its own.
        <div className="group/msg relative">
          <div className="prose prose-sm max-w-none break-words dark:prose-invert prose-pre:bg-muted prose-pre:text-foreground">
            <Markdown text={item.text} dir={images.dir} copyCode />
          </div>
          <CopyButton
            text={item.text}
            title="Copy reply (Markdown)"
            className={cn(COPY_BUTTON, "absolute -bottom-2 right-0 group-hover/msg:opacity-100")}
          />
        </div>
      );
    case "thinking":
      return (
        <Fold title="Thinking" className="text-muted-foreground">
          <div className="whitespace-pre-wrap break-words text-xs italic">{item.text}</div>
        </Fold>
      );
    case "tool": {
      // Files Claude sent the user are shown as sent, not as a call; a failed send stays a card, with its error.
      const sent = item.name === "SendUserFile" && !item.result?.isError ? sentFiles(item.input) : null;
      if (sent) return <SentFilesRow files={sent.files} caption={sent.caption} source={images} />;
      return <ToolCard item={item} sessionBusy={sessionBusy} images={images} />;
    }
  }
});

/** What the user wrote, a reply's quote (see {@link withQuote}) set off above it as a messenger shows one. */
function UserText({ text }: { text: string }) {
  const reply = splitQuote(text);
  if (!reply) return <>{text}</>;
  return (
    <>
      {/* A click goes to what it quotes (see ChatView's goToQuoted): the chat hears it, the row is memoized. */}
      <span
        role="link"
        tabIndex={0}
        data-reply-quote={reply.quote}
        title="Go to the quoted text"
        className="mb-1.5 block cursor-pointer rounded-sm border-l-2 border-primary/60 pl-2 text-muted-foreground hover:bg-primary/10 hover:text-foreground"
      >
        {reply.quote}
      </span>
      {reply.rest}
    </>
  );
}

/**
 * Thumbnails of a message's images, each opening full size. They are fetched as they come into view, at a
 * fixed height so the conversation doesn't shift as they arrive.
 */
function ChatImages({
  images,
  source,
  name,
  className,
}: {
  images: ChatImageRef[];
  source: ChatImageSource;
  /** What the viewer calls them: numbered when there are several. */
  name: string;
  className?: string;
}) {
  const label = (i: number) => (images.length > 1 ? `${name} ${i + 1}` : name);
  // The ones that can be shown, in order: what the viewer goes through.
  const gallery = images.flatMap((image, i) => {
    const src = source.url(image);
    return src ? [{ src, name: label(i) }] : [];
  });
  return (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {images.map((image, i) => {
        const src = source.url(image);
        return src ? (
          <ChatThumb key={i} src={src} label={label(i)} onOpen={() => source.open(src, label(i), gallery)} />
        ) : (
          <ImagePlaceholder key={i} label={label(i)} />
        );
      })}
    </div>
  );
}

/**
 * What Claude sent the user (SendUserFile) — the screenshot, the report — shown the way a messenger shows
 * what it was sent: the words it came with, the pictures large enough to read, any other file as a chip
 * that downloads it. They are read from the session's disk, where Claude sent them from.
 */
function SentFilesRow({ files, caption, source }: { files: string[]; caption: string; source: ChatImageSource }) {
  const pictures = files.filter((f) => fileKind(f) === "image");
  const others = files.filter((f) => fileKind(f) !== "image");
  const gallery = pictures.flatMap((f) => {
    const src = source.file(f);
    return src ? [{ src, name: baseName(f) }] : [];
  });
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Paperclip className="size-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          {caption || (files.length > 1 ? `Sent you ${files.length} files` : "Sent you a file")}
        </span>
      </div>
      {pictures.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {pictures.map((f, i) => {
            const src = source.file(f);
            const name = baseName(f);
            return src ? (
              <ChatThumb key={i} src={src} label={name} large onOpen={() => source.open(src, name, gallery)} />
            ) : (
              <ImagePlaceholder key={i} label={name} large />
            );
          })}
        </div>
      )}
      {others.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {others.map((f, i) => {
            const href = source.file(f, true);
            const name = baseName(f);
            const chip = (
              <>
                <Download className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate">{name}</span>
              </>
            );
            const cls = "flex max-w-full items-center gap-1.5 rounded-md border bg-muted/30 px-2.5 py-1.5 text-xs";
            return href ? (
              <a key={i} href={href} download={name} title={`Download ${f}`} className={cn(cls, "hover:bg-muted")}>
                {chip}
              </a>
            ) : (
              <span key={i} title={f} className={cls}>
                {chip}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ChatThumb({
  src,
  label,
  onOpen,
  large,
}: {
  src: string;
  label: string;
  onOpen: () => void;
  /** A picture sent to be looked at, not a thumbnail of one: as large as the chat leaves room for. */
  large?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  // A large one holds a fixed box while it loads, then takes its own shape up to that height: a wide,
  // short picture in the box would sit in a band of empty space.
  const [loaded, setLoaded] = useState(false);
  if (failed) return <ImagePlaceholder label={label} large={large} />;
  return (
    <button type="button" title={`Open ${label.toLowerCase()}`} onClick={onOpen} className="max-w-full rounded-md">
      <img
        src={src}
        alt={label}
        loading="lazy"
        decoding="async"
        className={cn(
          "w-auto cursor-zoom-in rounded-md border bg-background",
          large
            ? cn("max-w-full object-contain", loaded ? "h-auto max-h-72" : "h-72 min-w-48")
            : "h-28 max-w-[14rem] object-cover"
        )}
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
      />
    </button>
  );
}

// An image that can't be shown — its node is too old to say where it is, or it is gone from the transcript.
function ImagePlaceholder({ label, large }: { label: string; large?: boolean }) {
  return (
    <span
      title={label}
      className={cn(
        "flex items-center justify-center rounded-md border border-dashed text-muted-foreground",
        large ? "h-72 w-48" : "h-28 w-20"
      )}
    >
      <ImageIcon className="size-5" />
    </span>
  );
}

function ToolCard({
  item,
  sessionBusy,
  images,
}: {
  item: Extract<ChatItem, { kind: "tool" }>;
  sessionBusy: boolean;
  images: ChatImageSource;
}) {
  const summary = toolSummary(item.input);
  const result = item.result;
  // A picture's result is the picture: the "[image]" its text stands in with says nothing more.
  const resultText = result?.images.length ? result.text.replace(/^\[image\]$/gm, "").trim() : result?.text;
  // No result yet: still running while the session works, otherwise it never finished (interrupted).
  const icon = result ? (
    result.isError ? (
      <X className="size-3.5 text-destructive" />
    ) : (
      <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />
    )
  ) : sessionBusy ? (
    <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
  ) : (
    <Circle className="size-3.5 text-muted-foreground" />
  );
  return (
    <details className="group rounded-md border bg-muted/30 text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2.5 py-1.5 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
        {icon}
        <span className="shrink-0 font-medium">{item.name}</span>
        {summary && <span className="min-w-0 truncate font-mono text-muted-foreground">{summary}</span>}
      </summary>
      <div className="flex flex-col gap-2 border-t px-2.5 py-2">
        {item.input && (
          <ToolText copy={() => prettyInput(item.input)} title="Copy input">
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words pr-7 font-mono">{prettyInput(item.input)}</pre>
          </ToolText>
        )}
        {result && (resultText || !result.images.length) && (
          <ToolText copy={resultText || null} title="Copy output" divided>
            <pre
              className={cn(
                "max-h-72 overflow-auto whitespace-pre-wrap break-words pr-7 font-mono",
                result.isError ? "text-destructive" : "text-muted-foreground"
              )}
            >
              {resultText || "(no output)"}
            </pre>
          </ToolText>
        )}
        {result && result.images.length > 0 && (
          <ChatImages
            images={result.images}
            source={images}
            name={summary ? baseName(summary) : "Image"}
            className="border-t pt-2"
          />
        )}
      </div>
    </details>
  );
}

/**
 * A tool's input or its output, with a button in the top right corner that copies it. The button is out of
 * the <pre>, which scrolls, so it stays put; the <pre> leaves room for it on the right.
 */
function ToolText({
  copy,
  title,
  divided,
  children,
}: {
  /** The text to copy; null when there is nothing worth it ("(no output)"). */
  copy: string | (() => string) | null;
  title: string;
  /** A rule above it, between the input and the output. */
  divided?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn("group/io relative", divided && "border-t pt-2")}>
      {children}
      {copy && (
        <CopyButton
          text={copy}
          title={title}
          className={cn(COPY_BUTTON, "absolute right-0 bg-background/80 group-hover/io:opacity-100", divided ? "top-2" : "top-0")}
        />
      )}
    </div>
  );
}

function Fold({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  return (
    <details className={cn("group text-xs", className)}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
        {title}
      </summary>
      <div className="mt-1.5 border-l-2 pl-3">{children}</div>
    </details>
  );
}

/** An attached image's thumbnail in its chip, or the image icon until it loads (or if it can't). */
function ChipThumb({ src }: { src: string }) {
  const [shown, setShown] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      {!shown && <ImageIcon className="size-3.5 shrink-0" />}
      {!failed && (
        <img
          src={src}
          alt=""
          className={shown ? "size-4 shrink-0 rounded-sm object-cover" : "hidden"}
          onLoad={() => setShown(true)}
          onError={() => setFailed(true)}
        />
      )}
    </>
  );
}

/**
 * Where a message is written. It goes into the terminal the way typing it there would — a bracketed paste
 * and an Enter — so a message sent while Claude is busy queues behind the turn, as it does in the TUI:
 * the chat shows it as queued until Claude takes it, between two steps of the turn or after it.
 */
function Composer({
  sessionId,
  terminalRef,
  blocked,
  busy,
  onSent,
  onShowTerminal,
  poolSlot,
  info,
  zoom,
  onPreview,
}: {
  sessionId: string;
  terminalRef: RefObject<TerminalPaneHandle | null>;
  /**
   * Claude is stopped on a question in the terminal. Whatever is sent now lands in that dialog, not the
   * conversation — and its Enter picks the highlighted answer, which is "Yes" — so nothing is sent until
   * it has been answered. Writing goes on; the message waits.
   */
  blocked: boolean;
  /** Claude is mid-turn: what is sent now waits for it. */
  busy: boolean;
  onSent: () => void;
  /** A command that answers in the terminal was sent: show the terminal. */
  onShowTerminal: () => void;
  poolSlot?: (el: HTMLElement | null) => void;
  info: SessionLine;
  /** The conversation's zoom: what is written here is the size of what is read above it. */
  zoom: number;
  /** Open an attached image full size, among the others attached. */
  onPreview: (src: string, name: string, gallery: LightboxImage[]) => void;
}) {
  const api = useApi();
  // What was written here and not sent is kept per session, so a switch to another session and back
  // finds it where it was.
  const draftKey = sessionKey(useNodeId(), sessionId);
  const [text, setText] = useState(() => loadChatDraft(draftKey).text);
  const [images, setImages] = useState<PostponedImage[]>(() => loadChatDraft(draftKey).images);
  // What the message replies to (see ChatView's reply), quoted over the box.
  const [quote, setQuote] = useState(() => loadChatDraft(draftKey).quote);
  useEffect(() => saveChatDraft(draftKey, { text, images, quote }), [draftKey, text, images, quote]);
  // Taken from here by the full-size composer, and sent or postponed from there.
  useEffect(
    () =>
      onChatDraft(draftKey, (d) => {
        setText(d.text);
        setImages(d.images);
        setQuote(d.quote);
      }),
    [draftKey]
  );
  const [uploading, setUploading] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const slash = useSlashInput(sessionId, text, setText, areaRef);
  // Enter sends at a keyboard; on a phone it is the only way to start a new line, so the button sends.
  const coarse = useMemo(() => window.matchMedia?.("(pointer: coarse)").matches ?? false, []);

  // A draft brought back is carried on from its end, not typed in front of.
  useEffect(() => {
    const el = areaRef.current;
    if (el) el.selectionStart = el.selectionEnd = el.value.length;
  }, []);

  // Grow with what is written, up to a third of the window; past that it scrolls.
  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, Math.round(window.innerHeight / 3))}px`;
  }, [text, zoom]);

  // Images go with the message; any other file is named in it, by path, where the caret is.
  const addFiles = async (files: File[]) => {
    if (!files.length) return;
    setUploading((n) => n + files.length);
    try {
      const got = await uploadAttachments(api, sessionId, files);
      if (got.images.length) setImages((cur) => [...cur, ...got.images]);
      if (got.paths.length) {
        let caret = 0;
        setText((cur) => {
          const next = insertPaths(cur, areaRef.current, got.paths);
          caret = next.caret;
          return next.text;
        });
        placeCaret(areaRef.current, () => caret);
      }
      setError(attachError(got));
    } finally {
      setUploading((n) => n - files.length);
    }
  };
  const drop = useFileDrop((files) => void addFiles(files));

  const send = async () => {
    const body = text.trim();
    if ((!body && !images.length) || sending || uploading || blocked) return;
    const term = terminalRef.current;
    if (!term?.isReady()) {
      setError("The terminal isn't connected yet. Try again in a moment.");
      return;
    }
    setSending(true);
    setError(null);
    const ok = await term.sendMessage({ text: withQuote(quote, body), imagePaths: images.map((i) => i.fullPath) });
    setSending(false);
    if (!ok) {
      setError("The terminal disconnected before the message went. It is still here to send again.");
      return;
    }
    setText("");
    setImages([]);
    setQuote(undefined);
    onSent();
    // A bare /model, /config, /context… answers in the terminal; the chat would show nothing.
    const bare = body.match(/^\/(\S+)$/);
    if (bare && slash.commands?.find((c) => c.name === bare[1])?.dialog) onShowTerminal();
  };

  // Ctrl+Shift+Enter puts the message in the session's postponed pool instead, as it does in the full-size
  // composer. Nothing goes into the terminal, so a question Claude is waiting on doesn't stop it.
  const postpone = () => {
    const body = text.trim();
    if ((!body && !images.length) || sending || uploading) return;
    if (!postponeTo(draftKey, { text: withQuote(quote, body), images })) {
      setError("The postponed pool isn't here to take it. Try again in a moment.");
      return;
    }
    setText("");
    setImages([]);
    setQuote(undefined);
    setError(null);
  };
  // Held, the chord turns the send button into Postpone, so the shortcut shows what it will do.
  const postponing = usePostponeChord();

  const hasContent = !!text.trim() || images.length > 0;
  const canSend = hasContent && !sending && uploading === 0 && !blocked;
  const canPostpone = hasContent && !sending && uploading === 0;
  return (
    // Files dropped anywhere on it are attached, as the button and a paste attach them.
    <div className="relative border-t bg-background px-4 pb-1.5 pt-2" {...drop.dropProps}>
      {drop.over && <DropCue className="inset-1 rounded-lg" />}
      {/* relative: the postponed pool's drop-up opens above the message box, against its right edge. */}
      <div className="relative mx-auto w-full max-w-3xl">
        <SlashSuggestions slash={slash} />
        {error && <p className="mb-1.5 text-xs text-destructive">{error}</p>}
        {quote && (
          <div className="mb-1.5 flex items-start gap-2 rounded-md border-l-2 border-primary bg-muted/60 py-1 pl-2.5 pr-1 text-xs">
            <Reply className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-muted-foreground">Replying to</div>
              <div title={quote} className="line-clamp-2 whitespace-pre-wrap break-words">
                {quote}
              </div>
            </div>
            <button
              type="button"
              title="Don't reply to this"
              className="shrink-0 p-0.5 text-muted-foreground hover:text-foreground"
              onClick={() => setQuote(undefined)}
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}
        {(images.length > 0 || uploading > 0) && (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {images.map((img) => (
              <span key={img.fullPath} className="flex items-center gap-1 rounded-md border bg-muted px-2 py-0.5 text-xs">
                {/* The picture and its name open it full size, to check it is the one meant. */}
                <button
                  type="button"
                  title="Preview image"
                  className="flex min-w-0 cursor-zoom-in items-center gap-1 hover:text-foreground"
                  onClick={() =>
                    onPreview(
                      api.sessionFileUrl(sessionId, img.path),
                      baseName(img.path),
                      images.map((i) => ({ src: api.sessionFileUrl(sessionId, i.path), name: baseName(i.path) }))
                    )
                  }
                >
                  <ChipThumb src={api.sessionFileUrl(sessionId, img.path)} />
                  <span className="max-w-[10rem] truncate">{baseName(img.path)}</span>
                </button>
                <button
                  type="button"
                  title="Remove"
                  className="text-muted-foreground hover:text-foreground"
                  onClick={() => setImages((cur) => cur.filter((x) => x !== img))}
                >
                  <X className="size-3.5" />
                </button>
              </span>
            ))}
            {uploading > 0 && (
              <span className="flex items-center gap-1 px-1 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" /> Uploading…
              </span>
            )}
          </div>
        )}
        <div className="flex items-end gap-2 rounded-xl border bg-background px-1.5 py-1 focus-within:ring-1 focus-within:ring-ring">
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
              void addFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <SlashTextarea
            slash={slash}
            wrapperClassName="min-w-0 flex-1"
            ref={areaRef}
            rows={1}
            // The terminal under the chat keeps the keyboard otherwise, and what is typed goes into a
            // screen nobody can see. Not on a phone, where focus pops the keyboard up over the chat.
            autoFocus={!coarse}
            value={text}
            placeholder={
              blocked
                ? "Answer Claude's question first"
                : busy
                  ? "Claude is working. A message sent now waits for it"
                  : "Message Claude: / for commands, @ for files, # for sessions"
            }
            data-chat-composer
            {...slash.inputProps}
            className="min-h-7 resize-none border-0 px-1 py-1 shadow-none focus-visible:ring-0"
            // The text only, as the conversation's (text-sm, leading-5) at its zoom: the box and its
            // buttons stay the size they are, as the conversation's frame does.
            style={{ fontSize: `${0.875 * zoom}rem`, lineHeight: `${1.25 * zoom}rem` }}
            onChange={(e) => {
              setText(e.target.value);
              slash.track(e.target);
              if (error) setError(null);
            }}
            onPaste={(e) => {
              // A screenshot, or files copied in a file manager.
              const files = Array.from(e.clipboardData.files ?? []);
              if (!files.length) return;
              e.preventDefault();
              void addFiles(files);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (repeatTyped(e)) return;
              if (slash.onKeyDown(e)) return;
              if (e.key === "Enter" && e.shiftKey && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                postpone();
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && !coarse) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {/* The postponed pool's buttons, which float in the terminal's corner, sit here in the chat. */}
          <div ref={poolSlot} className="contents" />
          {postponing ? (
            <Button
              size="icon"
              className="size-7 shrink-0"
              title={`Postpone (${chord("mod", "shift", "Enter")})`}
              aria-label="Postpone"
              disabled={!canPostpone}
              onClick={postpone}
            >
              <Inbox className="size-4" />
            </Button>
          ) : (
            <Button
              size="icon"
              className="size-7 shrink-0"
              title={
                blocked
                  ? "Answer Claude's question first"
                  : `${busy ? "Queue for Claude" : "Send"} (Enter). ${chord("mod", "shift", "Enter")} postpones it`
              }
              disabled={!canSend}
              onClick={() => void send()}
            >
              {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
            </Button>
          )}
        </div>
        <SessionFooter info={info} />
      </div>
    </div>
  );
}

/** Whether Ctrl (⌘ on a Mac) and Shift are held together: the postpone chord, short of its Enter. */
function usePostponeChord(): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const update = (e: KeyboardEvent | PointerEvent) => setHeld((e.ctrlKey || e.metaKey) && e.shiftKey);
    // Let go while the window was away (Alt-Tab with the keys down): its keyup never comes.
    const reset = () => setHeld(false);
    // Capture: a box that stops its keys (the slash list, a dialog) must not leave the button stuck. A
    // pointer move says which keys are down too, and catches a keyup that went missing.
    window.addEventListener("keydown", update, true);
    window.addEventListener("keyup", update, true);
    window.addEventListener("pointermove", update, true);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", update, true);
      window.removeEventListener("keyup", update, true);
      window.removeEventListener("pointermove", update, true);
      window.removeEventListener("blur", reset);
    };
  }, []);
  return held;
}

function sameStatus(a: SessionStatus | null, b: SessionStatus | null): boolean {
  return a === b || (!!a && !!b && a.model === b.model && a.contextPercent === b.contextPercent && a.contextWindow === b.contextWindow);
}

interface SessionLine {
  model: string | null;
  /** Share of the context window in use, when Claude has said (its status line). */
  percent: number | null;
  window: number | null;
  /** Tokens in context, from the transcript: what is known when the percentage isn't. */
  tokens: number | null;
}

/**
 * The model and context use under the message box. Claude's status line is the source — only it knows the
 * window's size. A session started before Hangar gave it one (or whose user has a status line of their own)
 * has only the transcript, which names the model and counts the tokens but can't say what they are out of.
 */
function sessionInfo(status: SessionStatus | null, entries: ChatEntry[]): SessionLine {
  let model: string | null = null;
  let tokens: number | null = null;
  for (let i = entries.length - 1; i >= 0 && (model === null || tokens === null); i--) {
    const e = entries[i];
    // "<synthetic>" is what Claude files its own error notes under: not a model that answered.
    if (e.kind !== "assistant" || !e.model || e.model === "<synthetic>") continue;
    model ??= e.model;
    if (e.context) tokens ??= e.context;
  }
  return {
    model: status?.model || (model && modelName(model)),
    percent: status?.contextPercent ?? null,
    window: status?.contextWindow ?? null,
    tokens,
  };
}

/** claude-opus-5-5 → Opus 5.5, claude-haiku-4-5-20251001 → Haiku 4.5; anything else as it is. */
function modelName(id: string): string {
  // The minor version is one or two digits on their own: claude-opus-4-20250514 is Opus 4, not 4.20.
  const m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

const kTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`);

function SessionFooter({ info }: { info: SessionLine }) {
  if (!info.model && info.percent === null && info.tokens === null) return <div className="h-4" />;
  const pct = info.percent;
  const tone = pct === null ? "" : pct >= 90 ? "text-destructive" : pct >= 75 ? "text-amber-600 dark:text-amber-400" : "";
  const bar = pct === null ? "" : pct >= 90 ? "bg-destructive" : pct >= 75 ? "bg-amber-500" : "bg-muted-foreground/60";
  return (
    <div className="flex h-4 items-center gap-3 px-1 pt-1 text-[11px] leading-none text-muted-foreground">
      {info.model && <span title="The model answering in this session">{info.model}</span>}
      {pct !== null ? (
        <span
          className={cn("flex items-center gap-1.5", tone)}
          title={`Context window ${Math.round(pct)}% used${info.window ? ` of ${kTokens(info.window)} tokens` : ""}`}
        >
          <span className="h-1 w-10 overflow-hidden rounded-full bg-muted">
            <span className={cn("block h-full rounded-full", bar)} style={{ width: `${Math.max(2, pct)}%` }} />
          </span>
          {Math.round(pct)}% context
        </span>
      ) : (
        info.tokens !== null && (
          <span title="Tokens in the context window. The percentage comes from Hangar's status line, which a session gets when Hangar starts it — unless you have a status line of your own.">
            {kTokens(info.tokens)} tokens in context
          </span>
        )
      )}
    </div>
  );
}

/**
 * A held key that repeats, as it does in the terminal. On macOS a held letter opens the accent picker
 * (ł ļ ľ) instead, and only the first press is typed: the picker lives in the system's text input, which
 * each repeat goes through. Typing the repeats in here keeps them from getting there — xterm does the same
 * with every key, which is why the terminal never shows the picker. Returns whether it took the key.
 */
function repeatTyped(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
  if (!e.repeat || e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return false;
  e.preventDefault();
  // execCommand keeps it on the undo stack and fires the input event React's onChange listens for.
  if (!document.execCommand("insertText", false, e.key)) {
    const el = e.currentTarget;
    el.setRangeText(e.key, el.selectionStart, el.selectionEnd, "end");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return true;
}

