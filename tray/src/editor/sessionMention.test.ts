import { describe, expect, it } from "vitest";
import type { SessionInfo } from "@web/types";
import {
  insertSessionMention,
  mentionableSessions,
  rankSessions,
  sessionRanges,
  sessionToken,
} from "@web/lib/sessionMention";

const session = (name: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
  ({ id: name, name, workingDirectory: "C:/src/app", state: "Running", ...extra }) as SessionInfo;

describe("the session mention being typed", () => {
  it("is a # at the start or after a space, up to the caret", () => {
    expect(sessionToken("#rev", 4)).toEqual({ start: 0, query: "rev" });
    expect(sessionToken("ask #rev", 8)).toEqual({ start: 4, query: "rev" });
    expect(sessionToken("#", 1)).toEqual({ start: 0, query: "" });
  });

  it("runs on past a space once a quote opens it", () => {
    expect(sessionToken('ask #"auth ref', 14)).toEqual({ start: 4, query: "auth ref" });
  });

  it("is not a heading, a fragment, a closed name, nor a word the caret is inside of", () => {
    expect(sessionToken("# Title", 7)).toBeNull();
    expect(sessionToken("page#top", 8)).toBeNull();
    expect(sessionToken('#"auth refactor"', 16)).toBeNull();
    expect(sessionToken("#review", 3)).toBeNull();
  });

  it("is not a caret inside a quoted name closed further on", () => {
    expect(sessionToken('#"auth refactor" please', 6)).toBeNull();
    expect(sessionToken('#"auth ref\nthen "x"', 10)).toEqual({ start: 0, query: "auth ref" });
  });
});

describe("the sessions offered", () => {
  it("are the running ones other than this one", () => {
    const list = [session("me"), session("other"), session("gone", { state: "Exited" })];
    expect(mentionableSessions(list, "me").map((s) => s.name)).toEqual(["other"]);
  });

  it("rank a name that starts with the query first, then a word in it, then one that contains it", () => {
    const list = [session("big review"), session("rev"), session("prevent"), session("review")];
    expect(rankSessions(list, "rev").map((s) => s.name)).toEqual(["rev", "review", "big review", "prevent"]);
  });

  it("find a session by its folder", () => {
    const list = [session("x", { workingDirectory: "C:/src/hangar" }), session("y")];
    expect(rankSessions(list, "hangar").map((s) => s.name)).toEqual(["x"]);
  });
});

describe("a picked session", () => {
  it("goes in with a space after it", () => {
    const text = "ask #re";
    expect(insertSessionMention(text, sessionToken(text, 7)!, 7, session("review"))).toEqual({
      text: "ask #review ",
      caret: 12,
    });
  });

  it("goes in quoted when its name has a space, taking the quote typed to open it", () => {
    const text = 'ask #"auth re';
    expect(insertSessionMention(text, sessionToken(text, 13)!, 13, session("auth refactor"))).toEqual({
      text: 'ask #"auth refactor" ',
      caret: 21,
    });
  });

  it("is marked where it stands in the text, whole", () => {
    const list = [session("review"), session("auth refactor")];
    const text = 'ask #review and #"auth refactor" but not #rev';
    expect(sessionRanges(text, list)).toEqual([
      { start: 4, end: 11 },
      { start: 16, end: 32 },
    ]);
  });
});
