import { describe, expect, it } from "vitest";
import type { ProjectChoice } from "@/lib/tauri";
import { filterRecents, matchProjects, sortProjects } from "./projectSearch";

const project = (name: string, folders: string[] = []): ProjectChoice => ({
  id: name,
  name,
  color: null,
  folders,
  groups: [],
});

describe("sortProjects", () => {
  it("sorts A–Z regardless of case", () => {
    const names = sortProjects([project("sdm-kz"), project("Hangar"), project("1FB"), project("KPI"), project("home")]).map((p) => p.name);
    expect(names).toEqual(["1FB", "Hangar", "home", "KPI", "sdm-kz"]);
  });

  it("leaves the input alone", () => {
    const input = [project("b"), project("a")];
    sortProjects(input);
    expect(input.map((p) => p.name)).toEqual(["b", "a"]);
  });
});

describe("matchProjects", () => {
  const projects = sortProjects([
    project("Hangar", ["C:\\Git\\.sdm-kz\\hangar"]),
    project("Home", ["C:\\Git\\.home-it"]),
    project("Telegram", ["C:\\Git\\telegram-bot"]),
    project("Tools", ["C:\\Git\\hangar-tools"]),
  ]);

  it("finds by part of the name, any case", () => {
    expect(matchProjects(projects, "TELE").map((p) => p.name)).toEqual(["Telegram"]);
  });

  it("puts name matches before folder matches", () => {
    expect(matchProjects(projects, "hangar").map((p) => p.name)).toEqual(["Hangar", "Tools"]);
  });

  it("needs every word, and matches either slash", () => {
    expect(matchProjects(projects, "git/.home").map((p) => p.name)).toEqual(["Home"]);
    expect(matchProjects(projects, "h o m e").map((p) => p.name)).toEqual(["Home"]);
  });

  it("gives everything back for an empty query", () => {
    expect(matchProjects(projects, "  ")).toHaveLength(4);
  });
});

describe("filterRecents", () => {
  const recents = ["C:\\Git\\.sdm-kz\\hangar", "C:\\Users\\me\\Документы\\Стенка", "/home/me/nomad"];

  it("matches any part of the path, newest first", () => {
    expect(filterRecents(recents, "sdm hang")).toEqual(["C:\\Git\\.sdm-kz\\hangar"]);
    expect(filterRecents(recents, "стенка")).toEqual(["C:\\Users\\me\\Документы\\Стенка"]);
    expect(filterRecents(recents, "me/")).toEqual(["C:\\Users\\me\\Документы\\Стенка", "/home/me/nomad"]);
  });

  it("gives everything back for an empty query", () => {
    expect(filterRecents(recents, "")).toEqual(recents);
  });
});
