import { createContext, useContext, type ReactNode } from "react";
import { startUrl } from "@/lib/urlState";
import { cn } from "@/lib/utils";

/**
 * Leave whatever session is open for the empty main area's message box, which starts a new one (App's
 * goToStart). Provided by App, so a link deep in a view can go there without being handed it.
 */
export const GoToStartContext = createContext<(() => void) | null>(null);

/**
 * A link to the message box that starts a new session: the app's bare address. A real link, so a
 * middle-click or Ctrl+click opens it in a new tab; a plain click stays in this one and just leaves the
 * session (`onHome`, else the {@link GoToStartContext} one, else the browser follows the link).
 */
export function StartLink({
  children,
  className,
  onHome,
}: {
  children: ReactNode;
  className?: string;
  onHome?: () => void;
}) {
  const fromContext = useContext(GoToStartContext);
  const go = onHome ?? fromContext;
  return (
    <a
      href={startUrl()}
      title="Start a new session"
      className={cn(
        "flex min-w-0 items-center rounded-md hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        className
      )}
      onClick={(e) => {
        if (!go || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        go();
      }}
    >
      {children}
    </a>
  );
}
