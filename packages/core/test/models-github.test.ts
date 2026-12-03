import { describe, expect, it } from "vitest";
import { claudeModelLabel, claudeModels } from "../src/agents/claude.ts";
import { parseCodexModels } from "../src/agents/codex.ts";
import { githubSlug } from "../src/github.ts";

describe("agent models", () => {
  it("labels Claude model ids", () => {
    expect(claudeModelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(claudeModelLabel("claude-sonnet-5")).toBe("Sonnet 5");
    expect(claudeModelLabel("odd")).toBe("odd");
  });

  it("offers Claude aliases before full ids", () => {
    const models = claudeModels();
    expect(models.slice(0, 4).map((m) => m.id)).toEqual(["fable", "opus", "sonnet", "haiku"]);
    expect(models.some((m) => m.id === "claude-opus-5-5" && m.kind === "model")).toBe(true);
    expect(models.some((m) => m.id.includes("mythos"))).toBe(false);
  });

  it("parses the Codex catalog, dropping hidden and malformed entries", () => {
    const json = JSON.stringify({
      models: [
        { slug: "gpt-b", display_name: "GPT B", visibility: "list", priority: 2 },
        { slug: "gpt-a", display_name: "GPT A", description: "Fast", visibility: "list", priority: 1 },
        { slug: "hidden", visibility: "hide", priority: 0 },
        { slug: "bad id; rm", visibility: "list" },
        "junk",
      ],
    });
    expect(parseCodexModels(json)).toEqual([
      { id: "gpt-a", label: "GPT A", description: "Fast", kind: "model" },
      { id: "gpt-b", label: "GPT B", description: undefined, kind: "model" },
    ]);
    expect(parseCodexModels("not json")).toEqual([]);
  });
});

describe("githubSlug", () => {
  it("normalises every GitHub remote form", () => {
    expect(githubSlug("https://github.com/Owner/Repo.git")).toBe("owner/repo");
    expect(githubSlug("https://user@github.com/owner/repo")).toBe("owner/repo");
    expect(githubSlug("git@github.com:owner/my.repo.git")).toBe("owner/my.repo");
    expect(githubSlug("ssh://git@github.com/owner/repo")).toBe("owner/repo");
  });
  it("ignores other hosts", () => {
    expect(githubSlug("https://gitlab.com/owner/repo.git")).toBeNull();
    expect(githubSlug(null)).toBeNull();
  });
});
