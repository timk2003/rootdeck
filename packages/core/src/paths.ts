import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BRAND } from "@rootdeck/shared";

/**
 * Filesystem layout. Production values come from BRAND.paths; every path can be
 * overridden through environment variables so the daemon also runs unprivileged
 * in development and tests.
 */
export interface Paths {
  configFile: string;
  stateDir: string;
  dbFile: string;
  secretsDir: string;
  spoolDir: string; // agent hook events (append-only JSONL)
  statuslineDir: string; // Claude Code statusline snapshots
  socket: string;
  home: string;
  logDir: string;
  appDir: string; // installed release (dashboard static files, libexec)
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const stateDir = env[BRAND.env.stateDir] ?? BRAND.paths.state;
  return {
    configFile: env[BRAND.env.config] ?? path.join(BRAND.paths.etc, "config.json"),
    stateDir,
    dbFile: path.join(stateDir, `${BRAND.slug}.db`),
    secretsDir: path.join(stateDir, "secrets"),
    spoolDir: path.join(stateDir, "spool"),
    statuslineDir: path.join(stateDir, "statusline"),
    socket: env[BRAND.env.socket] ?? path.join(BRAND.paths.run, `${BRAND.slug}.sock`),
    home: env.ROOTDECK_HOME ?? env.HOME ?? os.homedir(),
    logDir: env.ROOTDECK_LOG_DIR ?? BRAND.paths.log,
    appDir: env.ROOTDECK_APP_DIR ?? path.join(BRAND.paths.prefix, "current"),
  };
}

/** Resolve p and ensure it stays inside one of the allowed roots (path traversal guard). */
export function resolveInside(roots: readonly string[], p: string): string | null {
  const abs = path.resolve(p);
  for (const r of roots) {
    const root = path.resolve(r);
    if (abs === root || abs.startsWith(root + path.sep)) return abs;
  }
  return null;
}

/** A workspace boundary is evaluated against canonical filesystem paths. */
export async function resolveExistingInside(roots: readonly string[], target: string): Promise<string | null> {
  const canonical = await realpath(target).catch(() => null);
  if (!canonical) return null;
  const existingRoots = (await Promise.all(roots.map((root) => realpath(root).catch(() => null))))
    .filter((root): root is string => root !== null);
  return resolveInside(existingRoots, canonical);
}
