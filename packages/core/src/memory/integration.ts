import path from "node:path";
import type { Project } from "@rootdeck/shared";
import { readJson, writeFileAtomic } from "../fsutil.ts";

/**
 * Manages the workstation-owned parts of ~/.hindsight/coding-agent.json, the
 * single config file read by the official `@vectorize-io/hindsight-coding-agents`
 * hooks for Claude Code and Codex.
 *
 * Isolation model:
 *  - optInOnly = true: sessions outside registered projects are inert (no bank, nothing retained).
 *  - mapPathToBank: every registered project maps to a bank derived from its stable UUID,
 *    so two repos with the same directory name never share memory, and a moved repo keeps its bank.
 *  - banks.<bank>.disabled: per-project opt-out.
 * Fields the user set themselves are preserved; only keys we own are rewritten.
 */
export interface CodingAgentConfig {
  apiUrl?: string;
  optInOnly?: boolean;
  optInPaths?: string[];
  mapPathToBank?: Record<string, string>;
  banks?: Record<string, Record<string, unknown>>;
  [k: string]: unknown;
}

const OWNED_MARK = "_rootdeckManaged";

export function bankIdFor(prefix: string, project: Pick<Project, "id" | "name">): string {
  const slug = project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "project";
  return `${prefix}::${slug}-${project.id.slice(0, 8)}`;
}

export function buildCodingAgentConfig(
  existing: CodingAgentConfig | null,
  opts: { apiUrl: string; projects: Project[]; excludePaths: string[]; enabled: boolean },
): CodingAgentConfig {
  const cfg: CodingAgentConfig = { ...(existing ?? {}) };
  const prevManaged = (cfg[OWNED_MARK] as { paths?: string[]; banks?: string[] } | undefined) ?? {};

  // Drop entries we wrote previously, keep the user's own.
  const map: Record<string, string> = { ...(cfg.mapPathToBank ?? {}) };
  for (const p of prevManaged.paths ?? []) delete map[p];
  const banks: Record<string, Record<string, unknown>> = { ...(cfg.banks ?? {}) };
  for (const b of prevManaged.banks ?? []) delete banks[b];

  const ownedPaths: string[] = [];
  const ownedBanks: string[] = [];
  for (const p of opts.projects) {
    const abs = path.resolve(p.path);
    if (opts.excludePaths.some((x) => abs === path.resolve(x) || abs.startsWith(path.resolve(x) + path.sep))) continue;
    map[abs] = p.memoryBank;
    ownedPaths.push(abs);
    if (p.memoryOptOut) {
      banks[p.memoryBank] = { disabled: true };
      ownedBanks.push(p.memoryBank);
    }
  }

  cfg.apiUrl = opts.apiUrl;
  cfg.optInOnly = true;
  cfg.mapPathToBank = map;
  cfg.banks = banks;
  cfg.disabled = !opts.enabled;
  cfg[OWNED_MARK] = { paths: ownedPaths, banks: ownedBanks, note: "keys listed here are rewritten by rootdeck; edit others freely" };
  return cfg;
}

export async function syncCodingAgentConfig(home: string, opts: Parameters<typeof buildCodingAgentConfig>[1]): Promise<string> {
  const file = process.env.HINDSIGHT_CONFIG ?? path.join(home, ".hindsight", "coding-agent.json");
  const existing = await readJson<CodingAgentConfig>(file).catch(() => null);
  const next = buildCodingAgentConfig(existing, opts);
  await writeFileAtomic(file, JSON.stringify(next, null, 2) + "\n", 0o600);
  return file;
}
