import type { AgentAdapter } from "./adapter.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";

export const AGENTS: Record<string, AgentAdapter> = {
  [claudeAdapter.id]: claudeAdapter,
  [codexAdapter.id]: codexAdapter,
};

export function adapterForProcess(command: string): AgentAdapter | null {
  for (const a of Object.values(AGENTS)) if (a.processNames.includes(command)) return a;
  return null;
}

export type { AgentAdapter, LaunchOptions, Launch } from "./adapter.ts";
export { userBinDirs } from "./adapter.ts";
