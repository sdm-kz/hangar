import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type DesktopInfo } from "@/lib/api";
import { useApi } from "@/lib/node";

/**
 * Showing a file in Explorer / Finder and opening it in its own app, on the machine Hangar runs on. Offered
 * only to a browser at that machine: the window opens on its screen, so from a phone or another computer it
 * would open where nobody is looking. The server decides (GET /api/desktop), once per page load.
 *
 * Only this node is asked. A peer's page comes through this node's proxy, so to the peer the browser is
 * always somewhere else; and a host's files over SSH aren't on any desktop Hangar can reach.
 */
let selfInfo: Promise<DesktopInfo | null> | null = null;

function loadSelf(fetch: () => Promise<DesktopInfo>): Promise<DesktopInfo | null> {
  if (!selfInfo)
    selfInfo = fetch()
      .then((d) => (d?.available ? d : null))
      .catch(() => {
        // Not signed in yet, or a server older than the endpoint: ask again next time.
        selfInfo = null;
        return null;
      });
  return selfInfo;
}

/** What the two actions are called on the machine's own system. */
export function desktopLabels(os: DesktopInfo["os"]): { reveal: string; open: string } {
  return {
    reveal: os === "windows" ? "Show in Explorer" : os === "macos" ? "Reveal in Finder" : "Show in folder",
    open: "Open in its app",
  };
}

/**
 * The desktop actions for this node's files: null where they aren't offered (a peer, a remote host, a
 * browser on another machine). `run` reports a failure through `error`, which clears itself.
 */
export function useDesktop(enabled = true) {
  const api = useApi();
  const self = !api.base && enabled;
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!self) {
      setInfo(null);
      return;
    }
    let cancelled = false;
    void loadSelf(() => api.desktop()).then((d) => !cancelled && setInfo(d));
    return () => {
      cancelled = true;
    };
  }, [self, api]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const run = useCallback(
    async (action: "reveal" | "open", path: string) => {
      window.clearTimeout(timer.current);
      setError(null);
      try {
        await (action === "reveal" ? api.desktopReveal(path) : api.desktopOpen(path));
      } catch (e) {
        setError(e instanceof ApiError ? e.message : "Couldn't do that.");
        timer.current = window.setTimeout(() => setError(null), 5000);
      }
    },
    [api]
  );

  return info ? { info, labels: desktopLabels(info.os), run, error } : { info: null, labels: null, run, error };
}
