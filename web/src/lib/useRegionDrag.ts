import { useRef, useState } from "react";
import { boxIn, MIN_REGION_PX, type RegionBox } from "./regionComment";

/** What a drag starts from: a pointer's press, as it came or as it was kept through a hold. */
export interface Press {
  clientX: number;
  clientY: number;
  pointerId: number;
  pointerType: string;
  button: number;
  /** What takes the pointer for the rest of the drag. */
  currentTarget: EventTarget | null;
  preventDefault?: () => void;
}

/**
 * A box dragged out over a picture or a page, for a comment on that part of it (see lib/regionComment).
 * `start` takes the press and the element the box is measured against; the box being drawn is `live`
 * until the press is let go, when `onDone` has it — unless it is too small to be anything but a click.
 * The pointer is captured, so a drag that runs off the element still ends, clamped to its edge.
 */
export function useRegionDrag<K>(onDone: (key: K, box: RegionBox, end: { x: number; y: number }) => void) {
  const [live, setLive] = useState<{ key: K; box: RegionBox } | null>(null);
  const from = useRef<{ key: K; el: Element; x: number; y: number; id: number } | null>(null);
  const done = useRef(onDone);
  done.current = onDone;

  const start = (e: Press, key: K, el: Element | null) => {
    // One pointer draws: a second finger, or a button other than the main one, is not a drag of a box.
    if (!el || from.current || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault?.();
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {
      /* a pointer that is already gone: nothing to hold on to */
    }
    from.current = { key, el, x: e.clientX, y: e.clientY, id: e.pointerId };
    setLive({ key, box: boxIn(el.getBoundingClientRect(), from.current, from.current) });
  };
  const move = (e: React.PointerEvent) => {
    const f = from.current;
    if (!f || e.pointerId !== f.id) return;
    setLive({ key: f.key, box: boxIn(f.el.getBoundingClientRect(), f, { x: e.clientX, y: e.clientY }) });
  };
  const end = (e: React.PointerEvent) => {
    const f = from.current;
    if (!f || e.pointerId !== f.id) return;
    from.current = null;
    setLive(null);
    if (e.type !== "pointerup") return;
    const rect = f.el.getBoundingClientRect();
    if (Math.abs(e.clientX - f.x) < MIN_REGION_PX || Math.abs(e.clientY - f.y) < MIN_REGION_PX) return;
    const box = boxIn(rect, f, { x: e.clientX, y: e.clientY });
    if (box.w > 0 && box.h > 0) done.current(f.key, box, { x: e.clientX, y: e.clientY });
  };

  return {
    live,
    /** A box is being drawn: a touch screen's scroll is to be kept from taking the finger's moves. */
    drawing: () => from.current !== null,
    start,
    /** Spread onto the element the press starts on (and is captured by). */
    handlers: { onPointerMove: move, onPointerUp: end, onPointerCancel: end },
  };
}

/** Where on screen the box's bottom left is: the comment card opens under it. */
export function boxSpot(rect: DOMRect, box: RegionBox): { top: number; left: number } {
  return { top: rect.top + (box.y + box.h) * rect.height + 6, left: rect.left + box.x * rect.width };
}
