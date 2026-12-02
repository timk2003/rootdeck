import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Wires the workstation into the agents' own, documented configuration:
 *  - Claude Code: ~/.claude/settings.json → async command hooks + statusLine
 *  - Codex:       $CODEX_HOME/hooks.json   → async command hooks
 * Existing user settings are preserved; our entries are recognisable by the
 * `<bin> hook` / `<bin> statusline` commands and can be removed again.
 */

const CLAUDE_EVENTS = ["SessionStart", "UserPromptSubmit", "PostToolUse", "PermissionRequest", "Notification", "Stop", "SessionEnd"];
const CODEX_EVENTS = ["SessionStart", "UserPromptSubmit", "PostToolUse", "PermissionRequest", "Stop", "Interrupt", "SessionEnd"];
const MARK = / hook (claude-code|codex) [A-Za-z]+$/;

type HookHandler = { type: string; command?: string; async?: boolean; timeout?: number };
type HookGroup = { matcher?: string; hooks: HookHandler[] };
type HooksMap = Record<string, HookGroup[]>;

export function cliBin(): string {
  if (process.env.ROOTDECK_BIN) return process.env.ROOTDECK_BIN;
  if (existsSync("/usr/local/bin/rootdeck")) return "/usr/local/bin/rootdeck";
  return "rootdeck";
}

function readJsonFile(file: string): Record<string, any> {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; refusing to modify it`);
  }
}

function writeJsonFile(file: string, data: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  if (existsSync(file)) writeFileSync(file + ".rootdeck-backup", readFileSync(file));
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

/** Remove our handlers from a hooks map (keeps everything else intact). */
export function stripOurHooks(hooks: HooksMap): HooksMap {
  const out: HooksMap = {};
  for (const [ev, groups] of Object.entries(hooks ?? {})) {
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !(h.type === "command" && h.command && MARK.test(h.command))) }))
      .filter((g) => g.hooks.length > 0);
    if (kept.length) out[ev] = kept;
  }
  return out;
}

export function withOurHooks(hooks: HooksMap, agent: "claude-code" | "codex", bin: string): HooksMap {
  const out = stripOurHooks(hooks);
  for (const ev of agent === "claude-code" ? CLAUDE_EVENTS : CODEX_EVENTS) {
    out[ev] = [...(out[ev] ?? []), { hooks: [{ type: "command", command: `${bin} hook ${agent} ${ev}`, async: true, timeout: 5 }] }];
  }
  return out;
}

export interface SetupResult {
  claude: string;
  codex: string;
  notes: string[];
}

export function setupAgents(opts: { remove?: boolean; home?: string; stateDir?: string } = {}): SetupResult {
  const home = opts.home ?? os.homedir();
  const stateDir = opts.stateDir ?? process.env.ROOTDECK_STATE_DIR ?? "/var/lib/rootdeck";
  const bin = cliBin();
  const notes: string[] = [];

  // Claude Code
  const claudeFile = path.join(home, ".claude", "settings.json");
  const cs = readJsonFile(claudeFile);
  cs.hooks = opts.remove ? stripOurHooks(cs.hooks ?? {}) : withOurHooks(cs.hooks ?? {}, "claude-code", bin);
  if (Object.keys(cs.hooks).length === 0) delete cs.hooks;
  const prevFile = path.join(stateDir, "statusline-previous-command");
  const ours = `${bin} statusline`;
  if (opts.remove) {
    if (cs.statusLine?.command === ours) {
      const prev = existsSync(prevFile) ? readFileSync(prevFile, "utf8").trim() : "";
      if (prev) cs.statusLine = { type: "command", command: prev };
      else delete cs.statusLine;
    }
  } else if (cs.statusLine?.command !== ours) {
    if (cs.statusLine?.type === "command" && cs.statusLine.command) {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(prevFile, String(cs.statusLine.command) + "\n", { mode: 0o600 });
      notes.push("Your existing Claude Code status line is preserved and still rendered (chained).");
    }
    cs.statusLine = { type: "command", command: ours };
  }
  writeJsonFile(claudeFile, cs);

  // Codex
  const codexHome = process.env.CODEX_HOME ?? path.join(home, ".codex");
  const codexFile = path.join(codexHome, "hooks.json");
  const cx = readJsonFile(codexFile);
  cx.hooks = opts.remove ? stripOurHooks(cx.hooks ?? {}) : withOurHooks(cx.hooks ?? {}, "codex", bin);
  if (Object.keys(cx.hooks).length === 0) delete cx.hooks;
  writeJsonFile(codexFile, cx);
  if (!opts.remove) notes.push("Codex asks you to review new hooks once: open Codex and run /hooks, then trust the rootdeck hooks.");

  return { claude: claudeFile, codex: codexFile, notes };
}
