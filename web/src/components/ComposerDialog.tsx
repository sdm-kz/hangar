import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Inbox, Loader2, Paperclip, Send, Trash2, X } from "lucide-react";
import { attachError, insertPaths, placeCaret, uploadAttachments, useFileDrop } from "@/lib/attach";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DropCue } from "./DropCue";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";
import { SlashSuggestions, SlashTextarea, useSlashInput } from "./SlashCommands";
import { storedZoom } from "./ZoomControls";
import type { PostponedImage } from "@/lib/postponed";
import { useApi } from "@/lib/node";
import { chord } from "@/lib/shortcuts";

export interface ComposerDraft {
  text: string;
  images: PostponedImage[];
}

const baseName = (p: string) => p.split(/[\\/]/).pop() || "image";

/**
 * Full-size message composer in a modal — room to write the long prompts that the terminal itself and
 * the one-line postponed composer are awkward for. Three exits: send it straight into the terminal,
 * postpone it into the pool, or cancel. Doubles as the editor for an already-stashed message
 * (`editing` relabels the stash action to "Save").
 *
 * The box is as tall as what is written in it, from a third of the window up to what the dialog has
 * room for, past which it scrolls: a long prompt shows whole rather than through a slot.
 */
export function ComposerDialog({
  sessionId,
  open,
  initial,
  editing = false,
  closed = false,
  onSend,
  onPostpone,
  onChange,
  onDiscard,
  onClose,
}: {
  sessionId: string;
  open: boolean;
  /** Seeds the fields; read once per open, so typing is never clobbered by a parent re-render. */
  initial?: ComposerDraft;
  /** Editing an existing stashed message rather than writing a new one. */
  editing?: boolean;
  /** The session has no live terminal: the draft can only be postponed, not sent. */
  closed?: boolean;
  /** Send into the live terminal. Resolve false to keep the dialog open and show a warning. */
  onSend: (draft: ComposerDraft) => Promise<boolean>;
  onPostpone: (draft: ComposerDraft) => void;
  /**
   * Hears of every edit while the dialog is open, as written (untrimmed). Given, it also means the
   * message is kept when the dialog closes: Cancel reads "Close", and nothing written is lost by it.
   */
  onChange?: (draft: ComposerDraft) => void;
  /** Throw the message away. Offered as a button when given and there is something to throw away. */
  onDiscard?: () => void;
  onClose: () => void;
}) {
  const api = useApi();
  const [text, setText] = useState("");
  const [images, setImages] = useState<PostponedImage[]>([]);
  // Latched at open time: the parent drops its target as the dialog closes, and reading `editing`
  // directly would flip the title and the button label mid-fade.
  const [isEditing, setIsEditing] = useState(false);
  // Whether closing keeps what is written (onChange given), latched for the same reason.
  const [keeps, setKeeps] = useState(false);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ src: string; name: string; gallery?: LightboxImage[] } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const slash = useSlashInput(sessionId, text, setText, textRef);
  // Read by the dialog's Esc handler, which the dialog may hold on to from an earlier render.
  const slashRef = useRef(slash);
  slashRef.current = slash;

  // Reseed on each open only — `initial` is a fresh object on every parent render, so depending on it
  // would reset the box mid-typing.
  // Set as the dialog opens, so the change report below lets the run that still sees the last opening's
  // text go by, rather than hand it on as an edit to this one.
  const seedingRef = useRef(false);
  useEffect(() => {
    if (!open) return;
    seedingRef.current = true;
    setText(initial?.text ?? "");
    setImages(initial?.images ?? []);
    setIsEditing(editing);
    setKeeps(!!onChange);
    setSending(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // Written at the chat's size, as the message box under it is. Read as it opens: the chat's zoom can't
  // change under the dialog, and the dialog opens from the terminal too, where there is no chat to ask.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const zoom = useMemo(() => storedZoom("chat"), [open]);

  // Every edit, typed or not (an attachment, a slash command filled in), goes to whoever keeps it.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    if (!open) return;
    if (seedingRef.current) {
      seedingRef.current = false;
      return;
    }
    onChangeRef.current?.({ text, images });
  }, [open, text, images]);

  // As tall as the text: measured from its natural height ("auto", which the CSS minimum holds at a
  // third of the window), so a shorter text shrinks it again. The dialog's own height cap is what stops
  // it — the box is the one part of the dialog that gives way, and scrolls past that.
  const fit = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    // scrollHeight leaves out the border, which a border-box height includes (see GrowingTextarea).
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  };
  useLayoutEffect(() => {
    if (open && textRef.current) fit(textRef.current);
  }, [open, text, zoom]);
  // And as the box appears: the dialog's portal mounts it a render after opening, by when the text it
  // opens with is already set, so the effect above has no change left to run on.
  const attachText = useCallback((el: HTMLTextAreaElement | null) => {
    textRef.current = el;
    if (el) fit(el);
  }, []);

  // Images go with the message; any other file is named in it, by path, where the caret is.
  const addFiles = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      setUploading((n) => n + files.length);
      try {
        const got = await uploadAttachments(api, sessionId, files);
        if (got.images.length) setImages((prev) => [...prev, ...got.images]);
        if (got.paths.length) {
          let caret = 0;
          setText((cur) => {
            const next = insertPaths(cur, textRef.current, got.paths);
            caret = next.caret;
            return next.text;
          });
          placeCaret(textRef.current, () => caret);
        }
        setError(attachError(got));
      } finally {
        setUploading((n) => n - files.length);
      }
    },
    [api, sessionId]
  );
  const drop = useFileDrop((files) => void addFiles(files));

  const onPaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      // A screenshot, or files copied in a file manager; text falls through to the textarea.
      const files = Array.from(e.clipboardData?.files ?? []);
      if (!files.length) return;
      e.preventDefault();
      await addFiles(files);
    },
    [addFiles]
  );

  const canSubmit = (text.trim().length > 0 || images.length > 0) && uploading === 0;
  const draft = (): ComposerDraft => ({ text: text.trim(), images });

  const send = useCallback(async () => {
    if (closed || !canSubmit || sending) return;
    setSending(true);
    setError(null);
    const ok = await onSend(draft());
    setSending(false);
    if (ok) onClose();
    else setError("Terminal not connected — postpone it instead, or try again in a moment.");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closed, canSubmit, sending, text, images, onSend, onClose]);

  const postpone = useCallback(() => {
    // Guards on `sending` as well as the button does: a send in flight owns the dialog, and stashing
    // the same draft underneath it would close the dialog out from under the reply.
    if (!canSubmit || sending) return;
    onPostpone(draft());
    onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSubmit, sending, text, images, onPostpone, onClose]);

  // Enter is a newline here (this is the long-text surface), so both exits are chords on it:
  // Ctrl/Cmd+Enter sends, and the same chord with Shift takes the other one -- postpone, or Save
  // when this is an already-stashed message being edited. Shift for "not the default action" is the
  // pairing every send box uses, and it keeps the second exit off a key of its own.
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash.onKeyDown(e)) return;
    if (!(e.ctrlKey || e.metaKey) || e.key !== "Enter") return;
    e.preventDefault();
    if (e.shiftKey) postpone();
    else void send();
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
        {/* Attaches pasted images itself (see onPaste); the marker keeps the terminal's own
            document-level paste listener from also dropping them into the live input. */}
        <DialogContent
          data-owns-image-paste
          // Files dropped anywhere on the dialog are attached.
          {...drop.dropProps}
          // Esc with the slash-command suggestions up closes them, not the dialog.
          onEscapeKeyDown={(e) => {
            if (!slashRef.current.open) return;
            e.preventDefault();
            slashRef.current.dismiss();
          }}
          className="flex max-h-[88vh] w-[calc(100vw-2rem)] max-w-3xl flex-col gap-3"
        >
          {drop.over && <DropCue className="rounded-lg" />}
          <DialogHeader className="shrink-0">
            <DialogTitle>{isEditing ? "Edit postponed message" : "Compose message"}</DialogTitle>
            <DialogDescription>
              {closed ? (
                <>
                  This session is closed, so there is nowhere to send this — postpone it and it stays
                  with this session&rsquo;s stash, to read back from its row. {chord("mod", "shift", "Enter")}{" "}
                  {isEditing ? "saves" : "postpones"}.
                </>
              ) : (
                <>
                  Send it into the terminal now, or postpone it for later. {chord("mod", "Enter")} sends,{" "}
                  {chord("mod", "shift", "Enter")} {isEditing ? "saves" : "postpones"}.
                </>
              )}
              {keeps && " Closing keeps what you wrote, here and on your other devices."}
            </DialogDescription>
          </DialogHeader>

          {/* Attach sits above the editor, not in the footer: the text area is tall (and the footer
              ends up under the keyboard on a phone), so the button — and the thumbnails it produces
              — stay in sight next to the header. Same order as the inline composer in the panel. */}
          <div className="flex shrink-0 items-center gap-3">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                void addFiles(Array.from(e.target.files ?? []));
                e.target.value = ""; // allow re-picking the same file
              }}
            />
            <Button
              variant="outline"
              size="icon"
              className="size-10 shrink-0 sm:size-9"
              onClick={() => fileInputRef.current?.click()}
              title="Attach images or files (or drop them on the dialog)"
              aria-label="Attach images or files"
            >
              <Paperclip className="size-4" />
            </Button>
            {uploading > 0 && (
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" /> Uploading…
              </span>
            )}
            {text.length > 0 && (
              <span className="text-xs text-muted-foreground">
                {text.length} chars · {text.split("\n").length} lines
              </span>
            )}
          </div>

          {images.length > 0 && (
            <div className="flex shrink-0 flex-wrap gap-1.5">
              {images.map((img, i) => (
                <div key={i} className="relative">
                  <button
                    type="button"
                    onClick={() =>
                      setPreview({
                        src: api.sessionFileUrl(sessionId, img.path),
                        name: baseName(img.path),
                        gallery: images.map((i) => ({ src: api.sessionFileUrl(sessionId, i.path), name: baseName(i.path) })),
                      })
                    }
                    title="Preview image"
                  >
                    <img
                      src={api.sessionFileUrl(sessionId, img.path)}
                      alt=""
                      className="size-12 cursor-zoom-in rounded border object-cover"
                      onError={(e) => {
                        e.currentTarget.style.display = "none";
                      }}
                    />
                  </button>
                  <button
                    type="button"
                    onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}
                    title="Remove image"
                    className="absolute -right-1.5 -top-1.5 rounded-full bg-background text-muted-foreground shadow hover:text-destructive"
                  >
                    <X className="size-4" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* relative: the slash-command suggestions open above the box, as wide as it. Not flex-1: the
              box sets its own height (to its text), and min-h-0 lets it give way once the dialog is at
              its cap, the one part that does. */}
          <div className="relative flex min-h-0 flex-col">
            <SlashSuggestions slash={slash} />
            <SlashTextarea
              slash={slash}
              wrapperClassName="flex min-h-0 flex-col"
              ref={attachText}
              autoFocus
              value={text}
              {...slash.inputProps}
              onChange={(e) => {
                setText(e.target.value);
                slash.track(e.target);
              }}
              onPaste={onPaste}
              onKeyDown={onKeyDown}
              // The send chord goes with the Send button when there is nothing to send into: offering
              // a shortcut that returns silently is worse than not mentioning it.
              placeholder={
                closed
                  ? `Write your message — Enter for a newline, ${chord("mod", "shift", "Enter")} to postpone, paste or drop images and files to attach`
                  : `Write your message — Enter for a newline, ${chord("mod", "Enter")} to send, ${chord("mod", "shift", "Enter")} to postpone, paste or drop images and files to attach`
              }
              className="min-h-[35vh] resize-none"
              // text-sm and leading-6 at the chat's zoom.
              style={{ fontSize: `${0.875 * zoom}rem`, lineHeight: `${1.5 * zoom}rem` }}
            />
          </div>

          {error && <p className="shrink-0 text-xs text-destructive">{error}</p>}

          <DialogFooter className="shrink-0">
            <div className="flex w-full justify-end gap-2">
              {/* Kept on close, so throwing it away is a step of its own — held apart, on the left. */}
              {keeps && onDiscard && (text.trim().length > 0 || images.length > 0) && (
                <Button
                  variant="ghost"
                  className="mr-auto text-muted-foreground hover:text-destructive"
                  onClick={() => {
                    onDiscard();
                    onClose();
                  }}
                  disabled={sending}
                  title="Throw this message away"
                >
                  <Trash2 className="size-4" />
                  <span className="hidden sm:inline">Discard</span>
                </Button>
              )}
              <Button
                variant="ghost"
                onClick={onClose}
                disabled={sending}
                title={keeps ? "Close — what is written is kept for next time, on any device" : undefined}
              >
                {keeps ? "Close" : "Cancel"}
              </Button>
              <Button
                variant="outline"
                onClick={postpone}
                disabled={!canSubmit || sending}
                title={`${isEditing ? "Save" : "Postpone"} (${chord("mod", "shift", "Enter")})`}
              >
                <Inbox className="size-4" />
                {isEditing ? "Save" : "Postpone"}
              </Button>
              {/* No title for the closed case: a disabled button takes no pointer events, so one
                  would never be read. The description at the top of the dialog carries the why. */}
              <Button
                onClick={send}
                disabled={closed || !canSubmit || sending}
                title={closed ? undefined : `Send (${chord("mod", "Enter")})`}
              >
                {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
                Send
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {preview && (
        <ImageLightbox
          src={preview.src}
          name={preview.name}
          gallery={preview.gallery}
          onClose={() => setPreview(null)}
        />
      )}
    </>
  );
}
