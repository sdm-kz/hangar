// A comment on part of a picture or of a PDF's page, for the session's Claude: which file (and page),
// where in it, a crop of that part, and what was said about it. The crop is uploaded beside the images
// pasted into the chat (.hangar/uploads) and named in the message by its path, which Claude reads; the
// box is given too, in the file's own measure, so the part can be found in the whole.
import type { Api } from "./api";
import { uploadImageFile } from "./upload";

/** A part of a picture or page, as fractions (0–1) of its width and height, from its top left. */
export interface RegionBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a box drawn on a picture or a PDF's page covers. */
export interface RegionTarget {
  /** As Claude can find it: relative to the session's folder, or absolute when the file is outside it. */
  path: string;
  /** The PDF's page, counted from 1; absent for a picture. */
  page?: number;
  box: RegionBox;
  /** The whole picture's size in pixels, or the page's in points. */
  size: { w: number; h: number };
  unit: "px" | "pt";
  /**
   * The part itself, as a PNG, once drawn (a PDF's page is drawn afresh for it); null when the picture
   * could not be read back (another origin).
   */
  crop: Promise<Blob | null>;
}

/** Smaller than this (in the screen's pixels, either way) and a drag was a click, not a box. */
export const MIN_REGION_PX = 6;

/** The box from one corner to the other, as fractions of `rect`, kept inside it. */
export function boxIn(rect: DOMRect, a: { x: number; y: number }, b: { x: number; y: number }): RegionBox {
  const fx = (x: number) => Math.min(1, Math.max(0, (x - rect.left) / rect.width));
  const fy = (y: number) => Math.min(1, Math.max(0, (y - rect.top) / rect.height));
  const x1 = fx(Math.min(a.x, b.x));
  const y1 = fy(Math.min(a.y, b.y));
  return { x: x1, y: y1, w: fx(Math.max(a.x, b.x)) - x1, h: fy(Math.max(a.y, b.y)) - y1 };
}

/** The box in the file's own measure, whole numbers: x, y from the top left, then width and height. */
function measured(t: RegionTarget) {
  const x = Math.round(t.box.x * t.size.w);
  const y = Math.round(t.box.y * t.size.h);
  return { x, y, w: Math.max(1, Math.round(t.box.w * t.size.w)), h: Math.max(1, Math.round(t.box.h * t.size.h)) };
}

/** "shot.png · 120,40 360×260 px", for the comment card's header. */
export function regionLabel(t: RegionTarget): string {
  const m = measured(t);
  const page = t.page ? ` p.${t.page}` : "";
  return `${t.path}${page} · ${m.x},${m.y} ${m.w}×${m.h} ${t.unit}`;
}

/**
 * The comment as Claude is sent it. `cropPath` is the crop's full path once uploaded; without it (the
 * picture couldn't be read back, or the upload failed) the box alone says where.
 */
export function regionMessage(t: RegionTarget, body: string, cropPath?: string | null): string {
  const m = measured(t);
  const unit = t.unit;
  const page = t.page ? ` page ${t.page}` : "";
  const of = t.page ? "page" : "image";
  const where =
    `Comment on \`${t.path}\`${page}, the part from x ${m.x} to ${m.x + m.w} and y ${m.y} to ${m.y + m.h} ${unit}` +
    ` (from the top left of the ${Math.round(t.size.w)}×${Math.round(t.size.h)} ${unit} ${of})`;
  const crop = cropPath ? `. That part is cropped to \`${cropPath}\`` : "";
  return `${where}${crop}:\n\n${body.trim()}`;
}

/** Put the crop with the chat's pasted images; its full path, or null when there is none to put. */
export async function uploadCrop(api: Api, sessionId: string, cropping: Promise<Blob | null>): Promise<string | null> {
  const crop = await cropping;
  if (!crop) return null;
  const { fullPath } = await uploadImageFile(api, sessionId, new File([crop], "region.png", { type: "image/png" }));
  return fullPath;
}

/** The part of a canvas (or a picture) the box covers, as a PNG; null when the canvas can't be read. */
export function cropOf(
  source: CanvasImageSource,
  width: number,
  height: number,
  box: RegionBox
): Promise<Blob | null> {
  const sx = Math.floor(box.x * width);
  const sy = Math.floor(box.y * height);
  const sw = Math.max(1, Math.round(box.w * width));
  const sh = Math.max(1, Math.round(box.h * height));
  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve(null);
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
  return new Promise((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), "image/png");
    } catch {
      // A picture from another origin taints the canvas: the box still says where.
      resolve(null);
    }
  });
}
