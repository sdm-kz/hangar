import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { RegionBox } from "@/lib/regionComment";

/**
 * The box a comment is about, drawn over the picture or page it is on: put it in an element the size
 * of that picture, as it is laid out. `scale` is how much that element is scaled on screen (a zoomed
 * picture), so the outline stays a couple of pixels wide whatever the zoom.
 */
export function RegionMark({ box, scale = 1 }: { box: RegionBox; scale?: number }) {
  const line = 2 / scale;
  return (
    <div
      // A colour of its own rather than the theme's: what it is drawn over is the picture's, light or dark
      // whatever the theme (a white PDF page in the dark one).
      className="pointer-events-none absolute rounded-[2px] border-sky-500 bg-sky-500/15"
      style={{
        left: `${box.x * 100}%`,
        top: `${box.y * 100}%`,
        width: `${box.w * 100}%`,
        height: `${box.h * 100}%`,
        borderWidth: line,
        borderStyle: "solid",
        // A halo outside the line, so it reads on a dark picture and a light one alike.
        boxShadow: `0 0 0 ${line / 2}px color-mix(in oklch, var(--background) 80%, transparent)`,
      }}
    />
  );
}

/**
 * The part a comment is about, as the comment card shows it: the crop once it is drawn, in a box of a
 * fixed height, so the card (placed by its measured size as it opens) doesn't grow under the pointer.
 */
export function RegionPreview({ crop, label }: { crop: Promise<Blob | null>; label: string }) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let gone = false;
    let made: string | null = null;
    crop.then(
      (b) => {
        if (gone) return;
        made = b ? URL.createObjectURL(b) : null;
        setUrl(made);
      },
      () => !gone && setUrl(null)
    );
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [crop]);
  return (
    <div className="flex h-32 items-center justify-center overflow-hidden rounded bg-muted/60 p-1">
      {url === undefined ? (
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      ) : url ? (
        <img src={url} alt={label} className="max-h-full max-w-full object-contain" />
      ) : (
        <span className="text-xs text-muted-foreground">No picture of this part: the box alone says where it is.</span>
      )}
    </div>
  );
}
