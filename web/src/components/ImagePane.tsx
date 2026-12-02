import { useEffect, useRef, useState } from "react";
import { MessageSquarePlus, ZoomIn, ZoomOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { panZoomTransform, usePanZoom } from "@/lib/usePanZoom";
import type { RegionBox } from "@/lib/regionComment";
import { boxSpot, useRegionDrag } from "@/lib/useRegionDrag";
import { RegionMark } from "./RegionMark";

/**
 * An image in its own tab, zoomable where it is: the mouse wheel or a trackpad pinch zooms about the
 * pointer, a drag or a two-finger swipe pans, a double-click (or the percentage in the corner box)
 * fits it back in the tab. The box's buttons zoom about the middle, as the full-page viewer's do.
 * Opens fitted, the way the plain picture it replaces was shown.
 *
 * Its own box rather than {@link ZoomControls}: those stop at a few text sizes between 50% and 200%,
 * where a picture wants anything from a fraction to many times its size. It looks the same and sits
 * where they do.
 *
 * With `onRegion`, the box also has a button to comment on a part of the picture: while it is on, a
 * drag draws a box over the picture rather than panning it (the wheel still zooms), and letting go
 * hands the box on, with the picture to crop it from. `marked` is the box a comment is being written
 * on, kept drawn until it goes. Esc turns it off.
 *
 * Give it a `key` of the picture's address, so another picture starts fitted rather than at the zoom
 * the last one was left at.
 */
export function ImagePane({
  src,
  alt,
  className,
  onRegion,
  marked,
}: {
  src: string;
  alt: string;
  className?: string;
  onRegion?: (box: RegionBox, spot: { top: number; left: number }, img: HTMLImageElement) => void;
  marked?: RegionBox | null;
}) {
  const areaRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const { view, ready, setReady, refit, reset, zoom, panHandlers } = usePanZoom(areaRef, imgRef);
  const [marking, setMarking] = useState(false);
  const drag = useRegionDrag<null>((_, box) => {
    const img = imgRef.current;
    if (img) onRegion?.(box, boxSpot(img.getBoundingClientRect(), box), img);
  });
  const marks = marking && !!onRegion;

  // Esc lets go of marking — unless a comment is being written, whose card takes it.
  useEffect(() => {
    if (!marks) return;
    const onKey = (e: KeyboardEvent) => {
      // Taken already (the card closing on it, or its suggestions), or a card still up: not ours.
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[role="dialog"]')) return;
      setMarking(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [marks]);

  const shown = drag.live?.box ?? marked ?? null;
  const img = imgRef.current;
  return (
    <div
      ref={areaRef}
      className={cn("relative h-full w-full select-none overflow-hidden", className)}
      {...(marks
        ? { onPointerDown: (e: React.PointerEvent) => drag.start(e, null, imgRef.current), ...drag.handlers }
        : panHandlers)}
      onDoubleClick={marks ? undefined : reset}
      style={{ cursor: marks ? "crosshair" : "grab", touchAction: "none" }}
    >
      <img
        ref={imgRef}
        onLoad={refit}
        onError={() => setReady(true)}
        src={src}
        alt={alt}
        draggable={false}
        className="pointer-events-none absolute left-1/2 top-1/2 max-h-none max-w-none select-none shadow-sm"
        style={{ transform: panZoomTransform(view), visibility: ready ? "visible" : "hidden" }}
      />
      {/* Laid over the picture as it is drawn — its size, moved and scaled with it — so the box stays on
          the part it was drawn on as the picture zooms and pans. */}
      {shown && img?.naturalWidth ? (
        <div
          className="pointer-events-none absolute left-1/2 top-1/2"
          style={{ width: img.naturalWidth, height: img.naturalHeight, transform: panZoomTransform(view) }}
        >
          <RegionMark box={shown} scale={view.scale} />
        </div>
      ) : null}
      {/* A press on the box is kept from the picture's drag, which would capture the pointer and so
          take the click away from the button. */}
      <div
        className="absolute bottom-3 right-3 z-10 flex items-center rounded-md border bg-background/90 p-0.5 shadow-sm backdrop-blur"
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {onRegion && (
          <Button
            variant={marks ? "secondary" : "ghost"}
            size="icon"
            className={cn("size-7", marks && "text-primary")}
            title={marks ? "Stop marking (Esc) — a drag pans the picture again" : "Comment on a part of the picture — drag a box over it"}
            aria-pressed={marks}
            onClick={() => setMarking((m) => !m)}
          >
            <MessageSquarePlus className="size-4" />
          </Button>
        )}
        <Button variant="ghost" size="icon" className="size-7" title="Zoom out" onClick={() => zoom(1 / 1.25)}>
          <ZoomOut className="size-4" />
        </Button>
        <button
          className="min-w-11 rounded px-1 py-1 text-center text-xs tabular-nums text-muted-foreground hover:bg-accent"
          title="Fit to the tab (or double-click the picture)"
          onClick={reset}
        >
          {Math.round(view.scale * 100)}%
        </button>
        <Button variant="ghost" size="icon" className="size-7" title="Zoom in" onClick={() => zoom(1.25)}>
          <ZoomIn className="size-4" />
        </Button>
      </div>
      {marks && !shown && (
        <div className="pointer-events-none absolute left-1/2 top-3 z-10 -translate-x-1/2 rounded-full border bg-background/90 px-3 py-1 text-xs text-muted-foreground shadow-sm backdrop-blur">
          Drag a box over the part to comment on
        </div>
      )}
    </div>
  );
}
