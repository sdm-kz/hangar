// Lightweight deep-linking: mirror the selected session, active tab, and previewed
// file into the URL query string so a refresh or shared link restores the same view.
// We use replaceState (no history spam) on the root path so a hard refresh works
// without any server-side routing.

// Which surface the session view is showing. "file" is one of the open file tabs in the session
// tab bar, filling the pane on its own (which one is the session's saved `file`); "files" and
// "split" show the tree beside it. "shell" is one of the session's shell tabs, filling the pane the
// same way a file tab does (which one is the session's saved `shell`). "link" is one of the web
// pages linked to the session, shown in a frame (which one is the session's saved `link`). "pull"
// is a pull request of the session's repo, reviewed in the pane (which one is the saved `pull`).
export type TabName = "terminal" | "files" | "split" | "file" | "shell" | "link" | "pull";

// Which sidebar tab is showing: the session list (default), the server Files tree, or every shell.
export type PanelName = "sessions" | "files" | "shells";

/**
 * The `shell` param's value when the main area shows the SSH connections opened outside a session
 * rather than a folder's shells. Not a path anything could be: those are absolute.
 */
export const SSH_SHELLS = "@ssh";

export interface UrlState {
  /** The node `session` is on (plans/multi-node.md): absent for the one this page was loaded from, so a
   *  link from before nodes still means what it meant. */
  node?: string;
  session?: string;
  tab?: TabName;
  file?: string;
  panel?: PanelName;
  /** Absolute server path opened from the Files tree into the main area (distinct from `file`,
   *  which is a session-relative path in that session's own file browser). */
  open?: string;
  /** Absolute server path of a folder whose shells fill the main area (from the Files tree), or
   *  SSH_SHELLS for the SSH connections. */
  shell?: string;
}

/**
 * URL for the standalone full-page preview of a server file (absolute path), meant to be opened
 * in a new browser tab. It's a separate mode, not part of UrlState: main.tsx sees `preview` and
 * mounts the minimal PreviewApp instead of the full App, and since the path lives in the query
 * string a refresh of that tab restores the same preview.
 *
 * The app's current deep-link params ride along untouched, so the preview tab can link back to
 * exactly the view it was opened from (see previewReturnUrl). Build the href at click time: those
 * params move by replaceState, which doesn't re-render whatever holds the link.
 */
export function previewUrl(absPath: string): string {
  const p = new URLSearchParams(window.location.search);
  p.set("preview", absPath);
  return `${window.location.pathname}?${p.toString()}`;
}

/** The `preview` param if this tab was opened as a standalone file preview (see previewUrl). */
export function readPreviewPath(): string | null {
  return new URLSearchParams(window.location.search).get("preview");
}

/**
 * Where the standalone preview tab's header link leads: back into the full app, at the view the
 * preview was opened from — the session with its tab and open file, or a Files-tree file in the
 * main area. Dropping `preview` is all it takes, since the rest of the query string is the app
 * state previewUrl carried over.
 */
export function previewReturnUrl(): { href: string; label: string } {
  const p = new URLSearchParams(window.location.search);
  p.delete("preview");
  // `open` is a server file filling the app's main area, so the session behind it isn't the view
  // this link goes back to.
  const label = p.get("session") && !p.get("open") ? "Back to session" : "Back to app";
  const qs = p.toString();
  return { href: qs ? `${window.location.pathname}?${qs}` : window.location.pathname, label };
}

/**
 * Deep-link URL for the Files sidebar tab, used to open it in a new browser tab. Only carries
 * `panel=files`; session/tab/file belong to the session view and aren't relevant to the Files tree.
 */
export function filesUrl(): string {
  return `${window.location.pathname}?panel=files`;
}

/**
 * The app's bare address: no session selected, so the main area is the message box that starts one
 * (StartComposer). Where the header's logo links to.
 */
export function startUrl(): string {
  return window.location.pathname;
}

/**
 * Deep-link URL for a session, used to open it in a new browser tab. Drops `tab` and `file`, which
 * belong to the previously-open session, and `open`, since the session — not a server file — takes
 * over the main area.
 */
export function sessionUrl(id: string, node?: string | null): string {
  const p = new URLSearchParams(window.location.search);
  p.set("session", id);
  if (node) p.set("node", node);
  else p.delete("node");
  // A session's layout is its own (saved with it), so no tab of the one being left rides along.
  p.delete("tab");
  p.delete("file");
  p.delete("open");
  p.delete("shell");
  const qs = p.toString();
  return qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
}

export function readUrlState(): UrlState {
  const p = new URLSearchParams(window.location.search);
  const tab = p.get("tab");
  const panel = p.get("panel");
  return {
    // A node id is letters and digits (the server's NodePairing.IsNodeId); anything else in a link is no node.
    node: /^[A-Za-z0-9]{1,64}$/.test(p.get("node") ?? "") ? p.get("node")! : undefined,
    session: p.get("session") || undefined,
    tab:
      tab === "files" ||
      tab === "terminal" ||
      tab === "split" ||
      tab === "file" ||
      tab === "shell" ||
      tab === "link" ||
      tab === "pull"
        ? tab
        : undefined,
    file: p.get("file") || undefined,
    panel: panel === "files" || panel === "sessions" || panel === "shells" ? panel : undefined,
    open: p.get("open") || undefined,
    shell: p.get("shell") || undefined,
  };
}

/**
 * Merge a partial state into the URL. A key present in `patch` with a falsy value
 * clears that param; a key absent from `patch` is left untouched.
 */
export function patchUrlState(patch: UrlState): void {
  const p = new URLSearchParams(window.location.search);
  const apply = (key: keyof UrlState, val: string | undefined) => {
    if (val) p.set(key, val);
    else p.delete(key);
  };
  if ("node" in patch) apply("node", patch.node);
  if ("session" in patch) apply("session", patch.session);
  if ("tab" in patch) apply("tab", patch.tab);
  if ("file" in patch) apply("file", patch.file);
  if ("panel" in patch) apply("panel", patch.panel);
  if ("open" in patch) apply("open", patch.open);
  if ("shell" in patch) apply("shell", patch.shell);
  const qs = p.toString();
  window.history.replaceState(null, "", qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
}
