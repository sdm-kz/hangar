// The colours of a 3MF saved by Bambu Studio, OrcaSlicer or another of that family.
//
// They aren't in the 3MF's own materials. The project lists its filaments' colours, each part names the
// filament it is printed with, and a painted part says so triangle by triangle, all in files and attributes
// of the slicer's own that a 3MF loader passes over.

/** One part of an object on the plate, as the slicer has it. */
export interface SlicerPart {
  /** The object in the 3MF that holds its mesh: what {@link SlicerColors.paint} goes by. */
  meshId: string;
  /** The filament it is printed with, counted from 1. */
  filament: number;
  /** Not printed itself: a modifier, a cut-out, or where supports go or don't. */
  helper: boolean;
}

export interface SlicerColors {
  /** The filaments' colours as #rrggbb, or null for a clear one. */
  filaments: (string | null)[];
  /** What is on the plates, in the order the 3MF builds it; `nested` when the parts are an object's components. */
  items: { nested: boolean; parts: SlicerPart[] }[];
  /** The painted meshes: for each triangle, how it is painted (see {@link paintedPieces}), or undefined. */
  paint: Map<string, (string | undefined)[]>;
}

const PROJECT = "Metadata/project_settings.config";
const PARTS = "Metadata/model_settings.config";

/** Whether {@link readSlicerColors} wants this file of the 3MF. */
export const isSlicerColorFile = (name: string) => name === PROJECT || name === PARTS || /^3D\/.*\.model$/.test(name);

/** The colours out of the 3MF's files, or null when it has none of the slicer's kind. */
export function readSlicerColors(files: Record<string, Uint8Array>): SlicerColors | null {
  const root = Object.keys(files).find((f) => /^3D\/[^/]*\.model$/.test(f));
  if (!files[PROJECT] || !root) return null;
  const text = (name: string) => new TextDecoder().decode(files[name]);

  const colours: unknown = JSON.parse(text(PROJECT)).filament_colour;
  if (!Array.isArray(colours) || !colours.length) return null;
  const filaments = colours.map((c) => {
    const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(String(c));
    return m && m[2] !== "00" ? `#${m[1]}` : null;
  });

  // The root last, as the loader has it: of two objects with one id, the later is the one it draws.
  const paint: SlicerColors["paint"] = new Map();
  for (const name of Object.keys(files)) if (name.endsWith(".model") && name !== root) readPaint(text(name), paint);
  readPaint(text(root), paint);

  const { objects, build } = readStructure(text(root));
  const settings = readParts(files[PARTS] ? text(PARTS) : "");
  const items = build.map((id) => {
    const components = objects.get(id) ?? [];
    const own = settings.get(id);
    const part = (meshId: string): SlicerPart => {
      const p = own?.parts.get(meshId);
      return { meshId, filament: p?.filament || own?.filament || 1, helper: p?.helper ?? false };
    };
    return { nested: components.length > 0, parts: (components.length ? components : [id]).map(part) };
  });
  return { filaments, items, paint };
}

const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

// Read with patterns rather than parsed: the older files keep every mesh in here, and a DOM of those is the
// slow part of opening one. (The patterns stop at a "<" too: a file with tags left open would otherwise be
// read to its end from each of them.)
function readStructure(xml: string) {
  const objects = new Map<string, string[]>();
  const build: string[] = [];
  let components: string[] = [];
  for (const [tag, kind] of xml.matchAll(/<(object|component|item)\s[^<>]*>/g)) {
    if (kind === "object") objects.set(attr(tag, "id") ?? "", (components = []));
    else if (kind === "component") components.push(attr(tag, "objectid") ?? "");
    else build.push(attr(tag, "objectid") ?? "");
  }
  return { objects, build };
}

function readParts(xml: string) {
  const objects = new Map<string, { filament: number; parts: Map<string, { filament: number; helper: boolean }> }>();
  const filament = (el: Element) =>
    Number([...el.children].find((c) => c.getAttribute("key") === "extruder")?.getAttribute("value")) || 0;
  for (const object of new DOMParser().parseFromString(xml || "<config/>", "application/xml").querySelectorAll("object")) {
    const parts = new Map<string, { filament: number; helper: boolean }>();
    for (const part of object.querySelectorAll("part"))
      parts.set(part.getAttribute("id") ?? "", {
        filament: filament(part),
        helper: (part.getAttribute("subtype") ?? "normal_part") !== "normal_part",
      });
    objects.set(object.getAttribute("id") ?? "", { filament: filament(object), parts });
  }
  return objects;
}

function readPaint(xml: string, paint: SlicerColors["paint"]) {
  const painted = xml.includes("paint_color=");
  let triangles: (string | undefined)[] = [];
  for (const [tag] of xml.matchAll(painted ? /<(?:object|triangle)\s[^<>]*>/g : /<object\s[^<>]*>/g)) {
    if (tag.startsWith("<object")) {
      paint.set(attr(tag, "id") ?? "", (triangles = []));
      continue;
    }
    const at = tag.indexOf('paint_color="');
    triangles.push(at < 0 ? undefined : tag.slice(at + 13, tag.indexOf('"', at + 13)));
  }
  for (const [id, t] of paint) if (!t.some(Boolean)) paint.delete(id);
}

/**
 * Walk a painted triangle (its corners `a`, `b`, `c`) and hand over each piece with the filament it is painted
 * with, 0 for the part's own.
 *
 * The slicer's brush cuts a triangle into smaller ones, and those again, and writes the tree as hex digits,
 * last one first. A digit's low two bits are how many sides were cut (at their middles), and its high two the
 * side it starts from; with none cut they are the filament, and 3 there means the next digit goes on from 3.
 * The pieces of a cut triangle follow it, last one first too. `middle` makes the point halfway between two.
 */
export function paintedPieces(
  code: string,
  a: number,
  b: number,
  c: number,
  middle: (p: number, q: number) => number,
  piece: (filament: number, a: number, b: number, c: number) => void
) {
  let at = code.length;
  const digit = () => (at > 0 ? parseInt(code[--at], 16) || 0 : 0);
  const walk = (a: number, b: number, c: number) => {
    const d = digit();
    const cut = d & 3;
    const high = d >> 2;
    if (!cut) {
      let filament = high;
      if (high === 3) {
        let more = digit();
        for (; more === 15; more = digit()) filament += 15;
        filament += more;
      }
      piece(filament, a, b, c);
      return;
    }
    const [p, q, r] = high === 1 ? [b, c, a] : high === 2 ? [c, a, b] : [a, b, c];
    if (cut === 1) {
      const qr = middle(q, r);
      walk(qr, r, p);
      walk(p, q, qr);
    } else if (cut === 2) {
      const pq = middle(p, q);
      const rp = middle(r, p);
      walk(q, r, rp);
      walk(pq, q, rp);
      walk(p, pq, rp);
    } else {
      const pq = middle(p, q);
      const qr = middle(q, r);
      const rp = middle(r, p);
      walk(pq, qr, rp);
      walk(qr, r, rp);
      walk(pq, q, qr);
      walk(p, pq, rp);
    }
  };
  walk(a, b, c);
}
