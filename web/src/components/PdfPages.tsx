import { useEffect, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { Button } from "@/components/ui/button";
import { cropOf, type RegionBox } from "@/lib/regionComment";
import { boxSpot, useRegionDrag, type Press } from "@/lib/useRegionDrag";
import { RegionMark } from "./RegionMark";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

// Room around the pages, and the widest a page is drawn: past it, a wide window only adds empty margin.
const PAD = 16;
const MAX_WIDTH = 1200;
// How far out of view a page is drawn ahead of being scrolled to — and, once further than that, let go
// of again: a long PDF scrolled through would otherwise hold a screen-sized canvas for every page.
const AHEAD = "600px 0px";
// The crop is drawn afresh at this many pixels for each of the page's points (or less, to stay under
// CROP_MAX_PX across the page): sharper than the page as it is shown, so its small print still reads.
const CROP_SCALE = 3;
const CROP_MAX_PX = 4000;
// On a touch screen a swipe scrolls the pages, as anywhere: a box is drawn by a finger held still this
// long first (moving no further than HOLD_SLOP), then dragged — the way a long press starts a selection.
const HOLD_MS = 300;
const HOLD_SLOP = 10;

export interface PdfRegion {
  page: number;
  box: RegionBox;
  /** The page's size in points, as it is shown (turned, when the page is). */
  size: { w: number; h: number };
  crop: Promise<Blob | null>;
}

/**
 * A PDF drawn by pdf.js, page under page across the pane's width, to comment on a part of a page: a drag
 * over a page draws a box on it, and letting go hands on the page, the box and a crop of that part. The
 * browser's own viewer, which the PDF is read in otherwise (see PdfViewer), can't be drawn on or read
 * from. Pages are drawn as they come near the view. `marked` is the box a comment is being written on.
 */
export default function PdfPages({
  src,
  name,
  onRegion,
  marked,
  onClose,
}: {
  src: string;
  name: string;
  onRegion: (region: PdfRegion, spot: { top: number; left: number }) => void;
  marked?: { page: number; box: RegionBox } | null;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [failed, setFailed] = useState(false);
  const [width, setWidth] = useState(0);
  // The first page's shape, for the pages not yet read: most PDFs keep one size throughout.
  const [aspect, setAspect] = useState(1.294);
  const pageEls = useRef(new Map<number, HTMLDivElement>());

  useEffect(() => {
    let gone = false;
    let task: PDFDocumentLoadingTask | null = null;
    setDoc(null);
    setFailed(false);
    fetch(src)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.statusText))))
      .then((data) => {
        if (gone) throw new Error("gone");
        task = pdfjs.getDocument({ data });
        return task.promise;
      })
      .then(async (d) => {
        if (gone) return;
        const first = (await d.getPage(1)).getViewport({ scale: 1 });
        if (gone) return;
        setAspect(first.height / first.width);
        setDoc(d);
      })
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
      void task?.destroy();
    };
  }, [src]);

  // A finger drawing a box doesn't scroll the pages under it. Not passive, to be able to say so; a
  // finger that isn't drawing scrolls as ever.
  const drawingRef = useRef<() => boolean>(() => false);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onMove = (e: TouchEvent) => {
      if (drawingRef.current()) e.preventDefault();
    };
    el.addEventListener("touchmove", onMove, { passive: false });
    return () => el.removeEventListener("touchmove", onMove);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.min(MAX_WIDTH, el.clientWidth - PAD * 2));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Esc goes back to the browser's viewer — unless a comment is being written, whose card takes it.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Taken already (the card closing on it, or its suggestions), or a card still up: not ours.
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[role="dialog"]')) return;
      closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // The pages' sizes in points, as each is read: what the box is measured in.
  const sizes = useRef(new Map<number, { w: number; h: number }>());
  const drag = useRegionDrag<number>((page, box) => {
    const el = pageEls.current.get(page);
    const size = sizes.current.get(page);
    if (!doc || !el || !size) return;
    // At once, the crop to follow: the card opens as the drag ends, the page drawn afresh behind it.
    const crop = doc.getPage(page).then((p) => cropPage(p, box));
    onRegion({ page, box, size, crop }, boxSpot(el.getBoundingClientRect(), box));
  });
  drawingRef.current = drag.drawing;

  // A finger's press, kept until it has been held long enough to draw (see HOLD_MS); a mouse draws at once.
  const hold = useRef<{ press: Press; page: number; timer: number } | null>(null);
  const letGo = () => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  };
  const press = (e: React.PointerEvent, page: number) => {
    if (e.pointerType !== "touch") return drag.start(e, page, pageEls.current.get(page) ?? null);
    letGo();
    const kept: Press = {
      clientX: e.clientX,
      clientY: e.clientY,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      button: e.button,
      currentTarget: e.currentTarget,
    };
    hold.current = {
      press: kept,
      page,
      timer: window.setTimeout(() => {
        hold.current = null;
        drag.start(kept, page, pageEls.current.get(page) ?? null);
      }, HOLD_MS),
    };
  };
  const pageHandlers = {
    onPointerMove: (e: React.PointerEvent) => {
      const h = hold.current;
      // Moved before the hold was up: a swipe, which the browser scrolls with.
      if (h && e.pointerId === h.press.pointerId && Math.hypot(e.clientX - h.press.clientX, e.clientY - h.press.clientY) > HOLD_SLOP)
        letGo();
      drag.handlers.onPointerMove(e);
    },
    onPointerUp: (e: React.PointerEvent) => {
      letGo();
      drag.handlers.onPointerUp(e);
    },
    onPointerCancel: (e: React.PointerEvent) => {
      letGo();
      drag.handlers.onPointerCancel(e);
    },
  };
  useEffect(() => letGo, []);

  return (
    <div className="relative h-full w-full">
      <div ref={scrollRef} className="h-full w-full overflow-auto bg-muted/60" style={{ padding: PAD }}>
        {failed ? (
          <p className="p-6 text-center text-sm text-muted-foreground">The PDF couldn't be read to mark a part of it.</p>
        ) : !doc || !width ? (
          <div className="flex h-full items-center justify-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="mx-auto flex flex-col gap-3" style={{ width }}>
            {Array.from({ length: doc.numPages }, (_, i) => i + 1).map((n) => (
              <PdfPage
                key={n}
                doc={doc}
                number={n}
                width={width}
                aspect={aspect}
                root={scrollRef}
                setEl={(el) => (el ? pageEls.current.set(n, el) : pageEls.current.delete(n))}
                mark={drag.live?.key === n ? drag.live.box : marked?.page === n ? marked.box : null}
                onPointerDown={(e) => press(e, n)}
                handlers={pageHandlers}
                name={name}
                onSize={(size) => sizes.current.set(n, size)}
              />
            ))}
          </div>
        )}
      </div>
      <div className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center">
        <div className="rounded-full border bg-background/90 px-3 py-1 text-xs text-muted-foreground shadow-sm backdrop-blur">
          Drag a box over the part of a page to comment on — on a touch screen, hold first
        </div>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="absolute bottom-3 right-5 z-10 bg-background/90 shadow-sm backdrop-blur"
        title="Back to the browser's PDF viewer (Esc)"
        onClick={onClose}
      >
        <X className="size-4" /> Done
      </Button>
    </div>
  );
}

/** One page: a placeholder of its shape until it comes near the view, then drawn at the screen's sharpness. */
function PdfPage({
  doc,
  number,
  width,
  aspect,
  root,
  setEl,
  mark,
  onPointerDown,
  handlers,
  name,
  onSize,
}: {
  doc: PDFDocumentProxy;
  number: number;
  width: number;
  aspect: number;
  root: React.RefObject<HTMLDivElement | null>;
  setEl: (el: HTMLDivElement | null) => void;
  mark: RegionBox | null;
  onPointerDown: (e: React.PointerEvent) => void;
  handlers: {
    onPointerMove: (e: React.PointerEvent) => void;
    onPointerUp: (e: React.PointerEvent) => void;
    onPointerCancel: (e: React.PointerEvent) => void;
  };
  name: string;
  onSize: (size: { w: number; h: number }) => void;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const [shape, setShape] = useState<number | null>(null);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setNear(e.isIntersecting), {
      root: root.current,
      rootMargin: AHEAD,
    });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!near || !width) {
      // Out of reach: its pixels go, its placeholder (in its own shape, now known) stays.
      const canvas = canvasRef.current;
      if (canvas) canvas.width = canvas.height = 0;
      return;
    }
    let task: RenderTask | null = null;
    let gone = false;
    void doc.getPage(number).then((page) => {
      const canvas = canvasRef.current;
      if (gone || !canvas) return;
      const base = page.getViewport({ scale: 1 });
      setShape(base.height / base.width);
      onSize({ w: base.width, h: base.height });
      const viewport = page.getViewport({ scale: (width / base.width) * (window.devicePixelRatio || 1) });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      task = page.render({ canvas, viewport });
      task.promise.catch(() => {
        /* cancelled by a resize or by leaving: drawn again on the next pass, or not needed */
      });
    });
    return () => {
      gone = true;
      task?.cancel();
    };
  }, [near, width, doc, number]);

  return (
    <div
      ref={(el) => {
        boxRef.current = el;
        setEl(el);
      }}
      role="img"
      aria-label={`${name}, page ${number}`}
      className="relative shrink-0 cursor-crosshair select-none bg-white shadow-sm"
      // A finger swipes the pages up and down as it would anywhere; a held one draws (see HOLD_MS).
      style={{ width, height: width * (shape ?? aspect), touchAction: "pan-y pinch-zoom" }}
      onPointerDown={onPointerDown}
      // A held finger draws here: a phone's menu for the picture under it would be in the way.
      onContextMenu={(e) => e.preventDefault()}
      {...handlers}
    >
      <canvas ref={canvasRef} className="pointer-events-none block h-full w-full" />
      {mark && <RegionMark box={mark} />}
      <span className="pointer-events-none absolute -left-1 top-1 -translate-x-full text-[10px] tabular-nums text-muted-foreground">
        {number}
      </span>
    </div>
  );
}

/** The part of the page the box covers, drawn afresh sharper than it is shown; null if that fails. */
async function cropPage(page: PDFPageProxy, box: RegionBox): Promise<Blob | null> {
  try {
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(CROP_SCALE, CROP_MAX_PX / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvas, viewport }).promise;
    return await cropOf(canvas, canvas.width, canvas.height, box);
  } catch {
    return null;
  }
}
