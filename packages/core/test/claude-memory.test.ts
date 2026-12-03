import { describe, expect, it } from "vitest";
import { claudeMemoryLocation, decodeClaudeFolder, isHomeFolder, looksSecret, matchClaudeFolder, parseClaudeMemory } from "../../shared/src/claude-memory.ts";
import { globalPreferenceSection } from "../src/memory/service.ts";

const projects = [
  { id: "1", name: "admin", remote: null },
  { id: "2", name: "fellakte-admin", remote: null },
  { id: "3", name: "Portfolio", remote: "https://github.com/me/dev-portfolio.git" },
];

describe("Claude Code memory import", () => {
  it("parses frontmatter and falls back to the file name", () => {
    const f = parseClaudeMemory("x.md", "---\nname: deploy-flow\ndescription: \"How we deploy\"\nmetadata:\n  type: project\n---\n\nUse the script.\n");
    expect(f).toEqual({ name: "deploy-flow", description: "How we deploy", type: "project", body: "Use the script." });
    expect(parseClaudeMemory("plain.md", "Just text")).toEqual({ name: "plain", description: null, type: null, body: "Just text" });
  });

  it("locates memory files and ignores the MEMORY.md index", () => {
    expect(claudeMemoryLocation("projects/-Users-me-app/memory/a.md")).toEqual({ folder: "-Users-me-app", file: "a.md" });
    expect(claudeMemoryLocation("-Users-me-app/memory/a.md")).toEqual({ folder: "-Users-me-app", file: "a.md" });
    expect(claudeMemoryLocation("projects/-Users-me-app/memory/MEMORY.md")).toBeNull();
    expect(claudeMemoryLocation("projects/-Users-me-app/abc.jsonl")).toBeNull();
  });

  it("matches folders to the most specific project name or repository", () => {
    expect(matchClaudeFolder("-Volumes-SSD-Work-fellakte-admin", projects)?.id).toBe("2");
    expect(matchClaudeFolder("-Volumes-SSD-Work-dev-portfolio", projects)?.id).toBe("3");
    expect(matchClaudeFolder("-Volumes-SSD-Work-careeros", projects)).toBeNull();
  });

  it("recognises home folders and decodes paths for display", () => {
    expect(isHomeFolder("-Users-tim")).toBe(true);
    expect(isHomeFolder("-home-dev")).toBe(true);
    expect(isHomeFolder("-Users-tim-Documents")).toBe(false);
    expect(decodeClaudeFolder("-Users-tim-Documents")).toBe("/Users/tim/Documents");
  });

  it("flags likely secrets, including fine-grained GitHub tokens", () => {
    expect(looksSecret("github_pat_" + "a".repeat(60))).toBe(true);
    expect(looksSecret("no secrets here")).toBe(false);
  });

  it("formats global preference sections", () => {
    expect(globalPreferenceSection({ name: "lang", description: "Reply in German", type: "user", body: "Always German." })).toBe("### lang\n_Reply in German_\n\nAlways German.");
  });
});
