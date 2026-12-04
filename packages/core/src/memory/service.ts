import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { GENERAL_MEMORY_BANK, looksSecret, NOTE_SOURCE_LABEL, parseClaudeMemory, type ClaudeMemoryFile, type ComponentStatus, type Config, type DocumentImportResult, type NoteSource, type Project } from "@rootdeck/shared";
import type { Journal } from "../activity.ts";
import { run } from "../exec.ts";
import { readJson, writeFileAtomic } from "../fsutil.ts";
import { parseEnvFile } from "../backup.ts";
import type { PrivilegedHelper } from "../privileged.ts";
import { DEFAULT_MEMORY_DEFENSE, HindsightClient } from "./hindsight.ts";
import { syncCodingAgentConfig } from "./integration.ts";

/** LLM providers Hindsight supports that we expose in the UI (see Hindsight docs: developer/models). */
export const MEMORY_PROVIDERS = [
  { id: "openai", label: "OpenAI", needsKey: true, needsBaseUrl: false, defaultModel: "gpt-5-mini" },
  { id: "anthropic", label: "Anthropic", needsKey: true, needsBaseUrl: false, defaultModel: "claude-haiku-5-5" },
  { id: "gemini", label: "Google Gemini", needsKey: true, needsBaseUrl: false, defaultModel: "gemini-2.5-flash" },
  { id: "groq", label: "Groq", needsKey: true, needsBaseUrl: false, defaultModel: null },
  // Native Hindsight provider; model ids use OpenRouter's "vendor/model" form.
  { id: "openrouter", label: "OpenRouter", needsKey: true, needsBaseUrl: false, defaultModel: "openai/gpt-oss-120b" },
  { id: "openai-compatible", label: "OpenAI-compatible endpoint", needsKey: false, needsBaseUrl: true, defaultModel: null },
  { id: "ollama", label: "Ollama (local)", needsKey: false, needsBaseUrl: true, defaultModel: null },
  { id: "lmstudio", label: "LM Studio (local)", needsKey: false, needsBaseUrl: true, defaultModel: null },
] as const;

export interface MemoryProviderStatus {
  provider: string | null;
  model: string | null;
  baseUrl: string | null;
  hasKey: boolean;
  configured: boolean;
}

const GLOBAL_BEGIN = "<!-- rootdeck:global-preferences:begin (managed by rootdeck; edit in the dashboard) -->";
const GLOBAL_END = "<!-- rootdeck:global-preferences:end -->";

export function replaceManagedBlock(existing: string, body: string): string {
  const block = body.trim() ? `${GLOBAL_BEGIN}\n${body.trim()}\n${GLOBAL_END}` : "";
  const re = new RegExp(`${GLOBAL_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${GLOBAL_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n?`);
  if (re.test(existing)) {
    if (block) return existing.replace(re, block + "\n");
    const rest = existing.replace(re, "").trimEnd();
    return rest ? rest + "\n" : "";
  }
  if (!block) return existing;
  return (existing.trimEnd() ? existing.trimEnd() + "\n\n" : "") + block + "\n";
}

export function extractManagedBlock(text: string): string {
  const i = text.indexOf(GLOBAL_BEGIN);
  const j = text.indexOf(GLOBAL_END);
  return i >= 0 && j > i ? text.slice(i + GLOBAL_BEGIN.length, j).trim() : "";
}

export class MemoryService {
  readonly client: HindsightClient;

  private opts: { cfg: () => Config; home: string; secretsDir: string; helper: PrivilegedHelper; journal: Journal; projects: () => Project[] };
  constructor(
    opts: { cfg: () => Config; home: string; secretsDir: string; helper: PrivilegedHelper; journal: Journal; projects: () => Project[] },
  ) {
    this.opts = opts;
    this.client = new HindsightClient(opts.cfg().memory.apiUrl);
  }

  private envFile() {
    return path.join(this.opts.secretsDir, "memory.env");
  }

  async providerStatus(): Promise<MemoryProviderStatus> {
    let env: Record<string, string> = {};
    try {
      env = parseEnvFile(await readFile(this.envFile(), "utf8"));
    } catch {
      /* not configured */
    }
    const provider = env.HINDSIGHT_API_LLM_PROVIDER ?? null;
    const p = MEMORY_PROVIDERS.find((x) => x.id === (env.ROOTDECK_PROVIDER_ID ?? provider));
    const hasKey = Boolean(env.HINDSIGHT_API_LLM_API_KEY);
    const baseUrl = env.HINDSIGHT_API_LLM_BASE_URL ?? null;
    return {
      provider: env.ROOTDECK_PROVIDER_ID ?? provider,
      model: env.HINDSIGHT_API_LLM_MODEL ?? null,
      baseUrl,
      hasKey,
      configured: Boolean(p && (!p.needsKey || hasKey) && (!p.needsBaseUrl || baseUrl)),
    };
  }

  /** Write the provider config (secret file, 0600) and restart the memory stack. */
  async setProvider(input: { provider: string; model: string | null; apiKey: string | null; baseUrl: string | null }, actor: string) {
    const p = MEMORY_PROVIDERS.find((x) => x.id === input.provider);
    if (!p) throw new Error("unsupported provider");
    if (input.baseUrl && !/^https?:\/\/[\w.:\-/]+$/.test(input.baseUrl)) throw new Error("invalid base URL");
    for (const v of [input.model, input.apiKey, input.baseUrl]) if (v && /[\n\r]/.test(v)) throw new Error("invalid value");
    let current: Record<string, string> = {};
    try {
      current = parseEnvFile(await readFile(this.envFile(), "utf8"));
    } catch {
      /* new */
    }
    const providerEnv = p.id === "openai-compatible" ? "openai" : p.id;
    const next: Record<string, string> = {
      ...Object.fromEntries(Object.entries(current).filter(([k]) => !k.startsWith("HINDSIGHT_API_LLM_") && k !== "ROOTDECK_PROVIDER_ID")),
      ROOTDECK_PROVIDER_ID: p.id,
      HINDSIGHT_API_LLM_PROVIDER: providerEnv,
    };
    const key = input.apiKey ?? (current.HINDSIGHT_API_LLM_PROVIDER === providerEnv ? current.HINDSIGHT_API_LLM_API_KEY : undefined);
    if (key) next.HINDSIGHT_API_LLM_API_KEY = key;
    const model = input.model ?? p.defaultModel;
    if (model) next.HINDSIGHT_API_LLM_MODEL = model;
    if (input.baseUrl) next.HINDSIGHT_API_LLM_BASE_URL = input.baseUrl;
    // Hindsight defaults Groq to service_tier "auto", which Groq rejects for orgs
    // without a paid plan (HTTP 400). "on_demand" is available on every plan.
    if (p.id === "groq") next.HINDSIGHT_API_LLM_GROQ_SERVICE_TIER = "on_demand";
    if (p.needsKey && !next.HINDSIGHT_API_LLM_API_KEY) throw new Error(`${p.label} requires an API key`);
    await writeFileAtomic(this.envFile(), Object.entries(next).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", 0o600);
    this.opts.journal.audit(actor, "memory.provider.set", p.id, "ok");
    const r = await this.opts.helper.call(["service", "restart", "memory"], 180_000);
    if (r.code !== 0) throw new Error(`saved, but restarting the memory service failed: ${(r.stderr || r.stdout).trim()}`);
  }

  /** Apply the per-project config to ~/.hindsight/coding-agent.json and enable Memory Defense on project banks. */
  async syncProjects(): Promise<{ file: string; defenseApplied: number; defenseErrors: string[] }> {
    const cfg = this.opts.cfg();
    const projects = this.opts.projects();
    const file = await syncCodingAgentConfig(this.opts.home, { apiUrl: cfg.memory.apiUrl, projects, excludePaths: cfg.memory.excludePaths, enabled: cfg.memory.enabled });
    let defenseApplied = 0;
    const defenseErrors: string[] = [];
    const health = await this.client.health();
    if (health.ok) {
      const banks = new Set((await this.client.listBanks().catch(() => [])).map((b) => b.bank_id));
      for (const p of projects) {
        if (p.memoryOptOut || !banks.has(p.memoryBank)) continue; // banks are created lazily by the agent hooks
        try {
          const c = (await this.client.getConfig(p.memoryBank)) as { config?: Record<string, unknown> } & Record<string, unknown>;
          const current = (c.config ?? c).memory_defense as { enabled?: boolean } | undefined;
          if (!current?.enabled) {
            await this.client.patchConfig(p.memoryBank, { memory_defense: DEFAULT_MEMORY_DEFENSE });
            defenseApplied++;
          }
        } catch (e) {
          defenseErrors.push(`${p.memoryBank}: ${(e as Error).message}`);
        }
      }
    }
    return { file, defenseApplied, defenseErrors };
  }

  /** Detect whether the official Hindsight hooks are wired into each agent. */
  async hooksStatus(): Promise<Record<"claude-code" | "codex", boolean>> {
    const claude = (await readJson<{ hooks?: Record<string, unknown> }>(path.join(this.opts.home, ".claude", "settings.json")).catch(() => null)) ?? {};
    const claudeOk = JSON.stringify(claude.hooks ?? {}).includes("hindsight");
    let codexOk = false;
    try {
      codexOk = (await readFile(path.join(this.opts.home, ".codex", "hooks.json"), "utf8")).includes("hindsight");
    } catch {
      /* none */
    }
    return { "claude-code": claudeOk, codex: codexOk };
  }

  /** Run the official installer for the agent hooks (pinned version, self-hosted server). */
  async installHooks(actor: string): Promise<string> {
    const cfg = this.opts.cfg();
    const r = await run(
      "npx",
      ["-y", "@vectorize-io/hindsight-coding-agents@0.9.1", "install", "claude-code", "codex", "--server", "self-hosted", "--api-url", cfg.memory.apiUrl],
      { timeoutMs: 10 * 60_000, cwd: this.opts.home },
    );
    const out = (r.stdout + "\n" + r.stderr).trim();
    this.opts.journal.audit(actor, "memory.hooks.install", null, r.code === 0 ? "ok" : "error");
    if (r.code !== 0) throw new Error(out.split("\n").slice(-5).join("\n"));
    await this.syncProjects();
    return out;
  }

  async status(): Promise<ComponentStatus[]> {
    const now = new Date().toISOString();
    const out: ComponentStatus[] = [];
    if (!this.opts.cfg().memory.enabled) return [{ id: "memory", name: "Memory", state: "disabled", checkedAt: now }];
    const [h, p] = await Promise.all([this.client.health(), this.providerStatus()]);
    out.push(
      h.ok
        ? { id: "memory-server", name: "Hindsight server", state: "ok", detail: h.version ? `version ${h.version}` : undefined, checkedAt: now }
        : { id: "memory-server", name: "Hindsight server", state: p.configured ? "failed" : "awaiting-configuration", detail: p.configured ? h.detail : "Configure a memory provider to start Hindsight", remedy: "rootdeck services restart memory", checkedAt: now },
    );
    out.push(
      p.configured
        ? { id: "memory-provider", name: "Memory LLM provider", state: "ok", detail: `${p.provider}${p.model ? ` · ${p.model}` : ""}`, checkedAt: now }
        : {
            id: "memory-provider",
            name: "Memory LLM provider",
            state: "awaiting-configuration",
            detail: "Hindsight needs an LLM to extract facts from sessions. Coding-agent subscriptions do not include API access for this.",
            remedy: "Configure a provider in Settings → Memory (or `rootdeck memory provider`)",
            checkedAt: now,
          },
    );
    const hooks = await this.hooksStatus();
    for (const [agent, ok] of Object.entries(hooks)) {
      out.push({
        id: `memory-hooks-${agent}`,
        name: `${agent === "codex" ? "Codex" : "Claude Code"} memory hooks`,
        state: ok ? "ok" : "awaiting-configuration",
        remedy: ok ? undefined : "rootdeck memory install-hooks",
        checkedAt: now,
      });
    }
    if (h.ok) {
      const failed: string[] = [];
      for (const pr of this.opts.projects()) {
        if (pr.memoryOptOut) continue;
        const s = await this.client.bankStats(pr.memoryBank).catch(() => null);
        if (s && (s.failed_operations > 0 || (s.failed_consolidation ?? 0) > 0)) failed.push(`${pr.name}: ${s.failed_operations} failed operations`);
      }
      out.push(
        failed.length
          ? { id: "memory-processing", name: "Memory processing", state: "degraded", detail: failed.join("; "), remedy: "Inspect failed operations on the Memory page", checkedAt: now }
          : { id: "memory-processing", name: "Memory processing", state: "ok", checkedAt: now },
      );
    }
    return out;
  }

  // ---------- global engineering preferences ----------
  private globalFiles() {
    return [path.join(this.opts.home, ".claude", "CLAUDE.md"), path.join(process.env.CODEX_HOME ?? path.join(this.opts.home, ".codex"), "AGENTS.md")];
  }

  async getGlobalPreferences(): Promise<string> {
    for (const f of this.globalFiles()) {
      try {
        const v = extractManagedBlock(await readFile(f, "utf8"));
        if (v) return v;
      } catch {
        /* missing */
      }
    }
    return "";
  }

  /**
   * Global preferences are written into the user-level instruction files both
   * agents load natively (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md), inside a
   * managed block. Project-specific knowledge never goes here.
   */
  async setGlobalPreferences(body: string, actor: string) {
    if (body.length > 20_000) throw new Error("preferences too long (max 20000 characters)");
    for (const f of this.globalFiles()) {
      let cur = "";
      try {
        cur = await readFile(f, "utf8");
      } catch {
        /* new file */
      }
      await writeFileAtomic(f, replaceManagedBlock(cur, body), 0o644);
    }
    this.opts.journal.audit(actor, "memory.global-preferences.update", null, "ok");
  }

  // ---------- import existing knowledge ----------
  /**
   * Import Claude Code memory files uploaded from another computer.
   * Each file becomes one Hindsight document with a stable id derived from its
   * source folder and name, so importing the same file again replaces it.
   */
  async importClaudeMemories(project: Project | null, source: string, docs: ImportedDocument[], actor: string): Promise<DocumentImportResult> {
    return this.queueDocuments(project, "Claude Code", docs, actor, (doc) => {
      const parsed = parseClaudeMemory(doc.name, doc.content);
      return {
        content: parsed.body ? `# ${parsed.name}\n\n${parsed.body}` : "",
        context: `Claude Code memory "${parsed.name}"${parsed.description ? `: ${parsed.description}` : ""}`,
        id: `claude-code-memory:${source}/${doc.name}`,
        metadata: { source: `claude-code:${source}/${doc.name}`, imported_by: "rootdeck", ...(parsed.type ? { memory_type: parsed.type } : {}) },
      };
    });
  }

  async importDocuments(project: Project | null, format: NoteSource, source: string, docs: ImportedDocument[], actor: string): Promise<DocumentImportResult> {
    const label = NOTE_SOURCE_LABEL[format];
    return this.queueDocuments(project, label, docs, actor, (doc) => {
      const origin = `${source}/${doc.name}`;
      const digest = createHash("sha256").update(origin).digest("hex");
      return {
        content: doc.content.trim(),
        context: `Imported from ${label}: ${origin}`,
        id: `browser-import:${format}:${digest}`,
        metadata: { source: origin, source_format: format, imported_by: "rootdeck" },
      };
    });
  }

  private async queueDocuments(
    project: Project | null, label: string, docs: ImportedDocument[], actor: string,
    prepare: (doc: ImportedDocument) => { content: string; context: string; id: string; metadata: Record<string, string> },
  ): Promise<DocumentImportResult> {
    const result: DocumentImportResult = { imported: [], skipped: [] };
    for (const doc of docs) {
      const { content, context, id, metadata } = prepare(doc);
      if (!content) result.skipped.push({ name: doc.name, reason: "empty" });
      else if (looksSecret(doc.content)) result.skipped.push({ name: doc.name, reason: "contains a likely secret" });
      else {
        try {
          await this.client.retain(project?.memoryBank ?? GENERAL_MEMORY_BANK, content, context.slice(0, 500), id, metadata);
          result.imported.push(doc.name);
        } catch {
          result.error = `Hindsight could not accept ${doc.name}. Check the memory service and retry the remaining notes.`;
          break;
        }
      }
    }
    this.opts.journal.record("memory", `Queued ${result.imported.length} ${label} notes in ${project?.name ?? "General memories"}`, {
      actor, severity: result.error ? "warning" : "info", detail: result.skipped.length ? `${result.skipped.length} skipped` : undefined,
    });
    return result;
  }

  /** Append general (non-project) memories to the global preferences, skipping ones already there. */
  async importGlobalPreferences(docs: ImportedDocument[], actor: string): Promise<DocumentImportResult> {
    const result: DocumentImportResult = { imported: [], skipped: [] };
    let prefs = await this.getGlobalPreferences();
    for (const d of docs) {
      const parsed = parseClaudeMemory(d.name, d.content);
      if (!parsed.body) result.skipped.push({ name: d.name, reason: "empty" });
      else if (looksSecret(d.content)) result.skipped.push({ name: d.name, reason: "contains a likely secret" });
      else if (prefs.includes(parsed.body)) result.skipped.push({ name: d.name, reason: "already in the global preferences" });
      else {
        const next = (prefs ? `${prefs}\n\n` : "") + globalPreferenceSection(parsed);
        if (next.length > 20_000) {
          result.skipped.push({ name: d.name, reason: "global preferences would exceed 20000 characters" });
          continue;
        }
        prefs = next;
        result.imported.push(d.name);
      }
    }
    if (result.imported.length) await this.setGlobalPreferences(prefs, actor);
    return result;
  }

  /** Import Markdown knowledge (docs, ADRs, AGENTS.md, CLAUDE.md, Obsidian vaults) into a project's bank. */
  async importMarkdown(project: Project, dir: string, actor: string): Promise<{ imported: number; skipped: number }> {
    const root = path.resolve(dir);
    const files: string[] = [];
    const walk = async (d: string, depth: number) => {
      if (depth > 6 || files.length > 2000) return;
      for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
        if (e.name.startsWith(".") && e.name !== ".claude") continue;
        if (["node_modules", "dist", "build", ".git", "vendor"].includes(e.name)) continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p, depth + 1);
        else if (e.isFile() && /\.(md|mdx|markdown)$/i.test(e.name)) files.push(p);
      }
    };
    if ((await stat(root)).isFile()) files.push(root);
    else await walk(root, 0);
    let imported = 0;
    let skipped = 0;
    for (const f of files) {
      const st = await stat(f);
      if (st.size > 200_000 || st.size === 0) {
        skipped++;
        continue;
      }
      const text = await readFile(f, "utf8");
      if (looksSecret(text)) {
        skipped++;
        continue;
      }
      const rel = path.relative(project.path, f).startsWith("..") ? f : path.relative(project.path, f);
      await this.client.retain(project.memoryBank, text, `imported documentation: ${rel}`, `import:${rel}`, { source: rel, imported_by: "rootdeck" });
      imported++;
    }
    this.opts.journal.record("memory", `Imported ${imported} documents into ${project.name}`, { actor, detail: `${skipped} skipped (too large, empty or containing likely secrets)` });
    return { imported, skipped };
  }

}

export { looksSecret };

export interface ImportedDocument {
  /** File name inside the Claude Code memory folder, e.g. "deploy-notes.md". */
  name: string;
  content: string;
}
/** Section appended to the global preferences for one imported memory file. */
export function globalPreferenceSection(doc: ClaudeMemoryFile): string {
  return `### ${doc.name}${doc.description ? `\n_${doc.description}_` : ""}\n\n${doc.body}`;
}
