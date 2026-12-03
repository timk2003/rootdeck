/**
 * Claude Code keeps per-project memories as Markdown files in
 * ~/.claude/projects/<encoded-cwd>/memory/*.md, where <encoded-cwd> is the
 * working directory with "/" and "." replaced by "-" (e.g.
 * "-Volumes-SSD-Work-fellakte-admin"). MEMORY.md is only an index of the others.
 * These helpers are shared by the dashboard import wizard and the daemon.
 */

export interface ClaudeMemoryFile {
  name: string;
  description: string | null;
  type: string | null;
  body: string;
}

/** Conservative secret detector used before importing text into memory. */
export function looksSecret(text: string): boolean {
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b|\bsk-[A-Za-z0-9_-]{32,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}/.test(text);
}

/** Split optional YAML frontmatter (name, description, metadata.type) from the body. */
export function parseClaudeMemory(fileName: string, text: string): ClaudeMemoryFile {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const head = m?.[1] ?? "";
  const field = (key: string) => {
    const v = new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, "m").exec(head)?.[1];
    return v ? v.replace(/^["']|["']$/g, "") : null;
  };
  return {
    name: field("name") ?? fileName.replace(/\.md$/i, ""),
    description: field("description"),
    type: field("type"),
    body: (m ? m[2]! : text).trim(),
  };
}

/** Where a memory file sits: "<folder>/memory/<file>.md" anywhere in a relative path. */
export function claudeMemoryLocation(relativePath: string): { folder: string; file: string } | null {
  const m = /(?:^|\/)([^/]+)\/memory\/([^/]+\.md)$/i.exec(relativePath);
  if (!m || m[2]!.toUpperCase() === "MEMORY.MD") return null;
  return { folder: m[1]!, file: m[2]! };
}

/** Best guess at the original directory, for display ("-Users-tim" -> "/Users/tim"). */
export function decodeClaudeFolder(folder: string): string {
  return folder.startsWith("-") ? folder.replace(/-/g, "/") : folder;
}

/** A home directory has no project of its own: its memories are general preferences. */
export function isHomeFolder(folder: string): boolean {
  return /^-(Users|home)-[^-]+$/.test(folder) || folder === "-root";
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * Pick the registered project a folder belongs to: the longest project name
 * (or GitHub repository name) the encoded path ends with.
 */
export function matchClaudeFolder<P extends { id: string; name: string; remote: string | null }>(folder: string, projects: P[]): P | null {
  const f = slug(folder);
  let best: { p: P; len: number } | null = null;
  for (const p of projects) {
    const repo = /([^/:]+?)(?:\.git)?\/?$/.exec(p.remote ?? "")?.[1];
    for (const candidate of [p.name, repo]) {
      const c = candidate ? slug(candidate) : "";
      if (c && (f === c || f.endsWith(`-${c}`)) && (!best || c.length > best.len)) best = { p, len: c.length };
    }
  }
  return best?.p ?? null;
}
