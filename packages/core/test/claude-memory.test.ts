import { describe, expect, it, vi } from "vitest";
import { claudeMemoryLocation, decodeClaudeFolder, isHomeFolder, looksSecret, matchClaudeFolder, parseClaudeMemory } from "../../shared/src/claude-memory.ts";
import { globalPreferenceSection, MemoryService } from "../src/memory/service.ts";

import { ConfigSchema, isNotePath, isNoteSourceName, type Project } from "@rootdeck/shared";
import { Journal } from "../src/activity.ts";
import { openDb } from "../src/db.ts";
import { PrivilegedHelper } from "../src/privileged.ts";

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

describe("browser document import", () => {
  it("allows nested Unicode note paths and excludes app data, attachments and traversal", () => {
    expect(isNotePath("obsidian", "Work/Überblick.md")).toBe(true);
    expect(isNotePath("notion", "Roadmap/Plan 123.md")).toBe(true);
    expect(isNotePath("documents", "Notes.txt")).toBe(true);
    expect(isNotePath("obsidian", ".obsidian/settings.md")).toBe(false);
    expect(isNotePath("obsidian", "../secrets.md")).toBe(false);
    expect(isNotePath("obsidian", "assets/photo.png")).toBe(false);
    expect(isNotePath("obsidian", "C:\\path\\note.md")).toBe(false);
    expect(isNoteSourceName("Mein Vault")).toBe(true);
    expect(isNoteSourceName("Vault/Subfolder")).toBe(false);
  });

  it("preserves source paths and stable document IDs and reports partial progress", async () => {
    const db = openDb(":memory:");
    try {
      const service = new MemoryService({
        cfg: () => ConfigSchema.parse({}), home: "/unused", secretsDir: "/unused", helper: new PrivilegedHelper("/unused"),
        journal: new Journal(db), projects: () => [],
      });
      const project: Project = { id: "project", name: "Notes", path: "/unused", remote: null, memoryOptOut: false, memoryBank: "notes", createdAt: "" };
      const retain = vi.spyOn(service.client, "retain").mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Service unavailable"));
      const docs = [
        { name: "Work/Übersicht.md", content: "# Roadmap\n\n[[Further reading]]" },
        { name: "Private.md", content: "github_pat_" + "a".repeat(60) },
        { name: "Home/Übersicht.md", content: "# Home" },
      ];
      const first = await service.importDocuments(project, "obsidian", "Vault", docs, "test");
      expect(first.imported).toEqual(["Work/Übersicht.md"]);
      expect(first.skipped).toEqual([{ name: "Private.md", reason: "contains a likely secret" }]);
      expect(first.error).toContain("Home/Übersicht.md");
      expect(retain).toHaveBeenCalledTimes(2);
      expect(retain).toHaveBeenNthCalledWith(1, "notes", docs[0]!.content, "Imported from Obsidian: Vault/Work/Übersicht.md", expect.stringMatching(/^browser-import:obsidian:/), { source: "Vault/Work/Übersicht.md", source_format: "obsidian", imported_by: "rootdeck" });
      expect(retain.mock.calls[0]?.[3]).not.toBe(retain.mock.calls[1]?.[3]);
      retain.mockResolvedValue({});
      await service.importDocuments(project, "obsidian", "Vault", docs.slice(0, 1), "test");
      expect(retain.mock.calls[0]?.[3]).toBe(retain.mock.calls[2]?.[3]);
    } finally {
      db.close();
    }
  });
});
