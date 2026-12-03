import type { AgentCapability, AgentInfo, AgentModel } from "@rootdeck/shared";

export interface LaunchOptions {
  cwd: string;
  model: string | null;
  resumeAgentSessionId: string | null;
  name: string;
  extraArgs: string[];
}

export interface Launch {
  argv: string[]; // argv[0] is the agent binary name, resolved through the login shell PATH
  /** If the adapter can pin the agent's own session id up front, it reports it here. */
  agentSessionId: string | null;
  env: Record<string, string>;
}

/**
 * Agent adapter contract. Adding Gemini CLI, OpenCode or Aider means adding a
 * file that implements this interface and registering it in agents/index.ts.
 */
export interface AgentAdapter {
  id: string;
  name: string;
  /** Process names (tmux pane_current_command) that identify this agent. */
  processNames: string[];
  capabilities: AgentCapability[];
  detect(home: string): Promise<AgentInfo>;
  launch(opts: LaunchOptions): Launch;
  /** Models offered as choices in the dashboard. Best effort: never throws. */
  models(home: string): Promise<AgentModel[]>;
  /** Human-readable authentication instructions (never automated). */
  authInstructions: string[];
  installInstructions: string[];
}

/** Standard per-user binary locations on top of PATH (the daemon runs without a login shell). */
export function userBinDirs(home: string): string[] {
  return [`${home}/.local/bin`, `${home}/.local/share/mise/shims`, `${home}/.npm-global/bin`, "/usr/local/bin", "/usr/bin"];
}
