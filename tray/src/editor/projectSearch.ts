import type { ProjectChoice } from "@/lib/tauri";

/**
 * Projects A–Z, as the web UI lists them: blind to case and accents, in the reader's locale, so a list
 * mixing Cyrillic and Latin names sorts the way that reader expects.
 */
export function sortProjects<T extends { name: string }>(projects: readonly T[]): T[] {
  return [...projects].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

const words = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);
const slashes = (p: string) => p.replace(/\\/g, "/").toLowerCase();

/**
 * The projects with every word of `query` in their name, then those that have them only in one of
 * their folders' paths — each run in the order given (A–Z, from {@link sortProjects}).
 */
export function matchProjects(projects: readonly ProjectChoice[], query: string): ProjectChoice[] {
  const ws = words(query).map(slashes);
  if (ws.length === 0) return [...projects];
  const byName: ProjectChoice[] = [];
  const byFolder: ProjectChoice[] = [];
  for (const p of projects) {
    const name = p.name.toLowerCase();
    if (ws.every((w) => name.includes(w))) byName.push(p);
    else if (p.folders.some((f) => ws.every((w) => slashes(f).includes(w)))) byFolder.push(p);
  }
  return [...byName, ...byFolder];
}

/** The folders whose path has every word of `query` in it (either slash matching either), newest first as given. */
export function filterRecents(folders: readonly string[], query: string): string[] {
  const ws = words(query).map(slashes);
  if (ws.length === 0) return [...folders];
  return folders.filter((f) => ws.every((w) => slashes(f).includes(w)));
}
