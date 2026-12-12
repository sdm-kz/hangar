import { createContext, useContext, useEffect, useRef, useState, type ComponentProps } from "react";
import { Loader2, Play, X } from "lucide-react";
import { CopyButton } from "./CopyPathButton";

/**
 * Running a slash command Claude names in its reply ("to carry on, run `/impl NM-0008`"): the code span
 * gets Run and Copy over it on hover, and Run sends it to Claude as if typed in the message box.
 *
 * Only the chat provides the context, so Markdown anywhere else draws a plain code span.
 */
export interface ChatCommandApi {
  /** Whether this is a command the session has, and nothing else: "/name", or "/name" and its arguments. */
  isCommand: (text: string) => boolean;
  /** Send it to Claude; null when nothing can be sent (a closed session), and only Copy is offered. */
  run: ((text: string) => Promise<boolean>) | null;
  /** Why it can't be sent just now (Claude is waiting on an answer), or null when it can. */
  blocked: string | null;
}

export const ChatCommandContext = createContext<ChatCommandApi | null>(null);

// How long "Couldn't send" stays on the Run button.
const FAILED_MS = 2500;

const BUTTON = "flex h-6 items-center gap-1 px-1.5 text-muted-foreground hover:bg-muted hover:text-foreground";

/** "/name args" → "name"; null for what isn't shaped like a command (a path, two lines, prose). */
export function commandName(text: string): string | null {
  return text.match(/^\/([^\s/]+)(?:[ \t]+\S[^\n]*)?$/)?.[1] ?? null;
}

/** An inline code span, with Run and Copy over it when it is a command the session has. */
export function CommandCode({ text, ...props }: ComponentProps<"code"> & { text: string }) {
  const api = useContext(ChatCommandContext);
  const command = text.trim();
  if (!api || !api.isCommand(command)) return <code {...props} />;
  return (
    // Focusable, so a tap shows the buttons where there is no hover (a phone), and a Tab reaches them.
    <span tabIndex={0} className="group/cmd relative inline-block rounded outline-none focus-visible:ring-1 focus-visible:ring-ring">
      <code {...props} />
      {/* Above the span, with the gap under it part of the hover: the pointer crosses to the buttons
          without leaving it. The span's top is the paragraph's half-leading above the code's tint, so
          the negative margin pulls the buttons down by that much, onto the code itself. */}
      <span className="not-prose absolute bottom-full left-0 z-10 mb-[calc((1em_-_1lh)/2)] hidden pb-0.5 group-focus-within/cmd:flex group-hover/cmd:flex">
        <span className="flex items-stretch overflow-hidden whitespace-nowrap rounded-md border bg-background font-sans text-xs shadow-sm">
          {api.run && <RunButton command={command} run={api.run} blocked={api.blocked} />}
          <CopyButton text={command} title={`Copy ${command}`} iconClassName="size-3" className={`${BUTTON} border-l first:border-l-0`} />
        </span>
      </span>
    </span>
  );
}

function RunButton({ command, run, blocked }: { command: string; run: (text: string) => Promise<boolean>; blocked: string | null }) {
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const click = async () => {
    if (state === "sending" || blocked) return;
    setState("sending");
    const ok = await run(command);
    setState(ok ? "idle" : "failed");
    window.clearTimeout(timer.current);
    if (!ok) timer.current = window.setTimeout(() => setState("idle"), FAILED_MS);
  };
  return (
    <button
      type="button"
      title={
        blocked ??
        (state === "failed" ? "Couldn't send it: the terminal isn't connected" : `Send ${command} to Claude`)
      }
      disabled={!!blocked}
      className={`${BUTTON} disabled:cursor-not-allowed disabled:opacity-50`}
      onClick={() => void click()}
    >
      {state === "sending" ? (
        <Loader2 className="size-3 animate-spin" />
      ) : state === "failed" ? (
        <X className="size-3 text-destructive" />
      ) : (
        <Play className="size-3" />
      )}
      Run
    </button>
  );
}
