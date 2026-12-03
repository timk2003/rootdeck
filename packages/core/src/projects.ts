import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { BRAND, type Project } from "@rootdeck/shared";
import type { DB } from "./db.ts";
import { git, gitOk, isGitRepo, remoteUrl, repoTopLevel } from "./git.ts";
import { resolveExistingInside, resolveInside } from "./paths.ts";
import { bankIdFor } from "./memory/integration.ts";

interface Row {
  id: string;
  name: string;
  path: string;
  remote: string | null;
  memory_opt_out: number;
  created_at: string;
}

const toProject = (r: Row): Project => ({
  id: r.id,
  name: r.name,
  path: r.path,
  remote: r.remote,
  memoryBank: bankIdFor(BRAND.memoryBankPrefix, r),
  memoryOptOut: Boolean(r.memory_opt_out),
  createdAt: r.created_at,
});

/** Stable project identity is stored inside the repository's git dir (never committed). */
async function gitDir(repo: string): Promise<string | null> {
  const r = await git(repo, ["rev-parse", "--absolute-git-dir"], 5000);
  return r.code === 0 ? r.stdout.trim() : null;
}
async function readMarker(repo: string): Promise<string | null> {
  const gd = await gitDir(repo);
  if (!gd) return null;
  try {
    const v = (await readFile(path.join(gd, BRAND.slug, "project-id"), "utf8")).trim();
    return /^[0-9a-f-]{36}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}
async function writeMarker(repo: string, id: string) {
  const gd = await gitDir(repo);
  if (!gd) return;
  await mkdir(path.join(gd, BRAND.slug), { recursive: true });
  await writeFile(path.join(gd, BRAND.slug, "project-id"), id + "\n", { mode: 0o644 });
}

export class ProjectRegistry {
  private db: DB;
  private roots: () => string[];
  constructor(
    db: DB,
    roots: () => string[],
  ) {
    this.db = db;
    this.roots = roots;
  }

  list(): Project[] {
    return (this.db.prepare("SELECT * FROM projects ORDER BY name COLLATE NOCASE").all() as unknown as Row[]).map(toProject);
  }

  get(id: string): Project | null {
    const r = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row | undefined;
    return r ? toProject(r) : null;
  }

  byPath(p: string): Project | null {
    const abs = path.resolve(p);
    // longest registered prefix wins (sessions run in subdirectories or worktrees)
    let best: Project | null = null;
    for (const proj of this.list()) {
      if ((abs === proj.path || abs.startsWith(proj.path + path.sep)) && (!best || proj.path.length > best.path.length)) best = proj;
    }
    if (best) return best;
    const wt = /\/\.worktrees\/([^/]+)\//.exec(abs + "/");
    if (wt) return this.list().find((p) => path.basename(p.path) === wt[1]) ?? null;
    return null;
  }

  /** Register a repository. Paths must be inside a configured workspace root. */
  async register(dir: string, name?: string): Promise<Project> {
    const inside = await resolveExistingInside(this.roots(), dir);
    if (!inside) throw new Error(`path must be inside a workspace root (${this.roots().join(", ")})`);
    if (!(await isGitRepo(inside))) throw new Error("not a git repository");
    const top = await resolveExistingInside(this.roots(), (await repoTopLevel(inside)) ?? inside);
    if (!top) throw new Error("repository top-level path is outside the workspace roots");
    const existing = this.db.prepare("SELECT * FROM projects WHERE path = ?").get(top) as Row | undefined;
    if (existing) return toProject(existing);

    // Re-identify a moved or restored repository by its marker.
    const marker = await readMarker(top);
    if (marker) {
      const moved = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(marker) as Row | undefined;
      if (moved) {
        try {
          await stat(moved.path);
        } catch {
          this.db.prepare("UPDATE projects SET path = ? WHERE id = ?").run(top, marker);
          return this.get(marker)!;
        }
      }
    }
    const id = marker && !this.get(marker) ? marker : randomUUID();
    const remote = await remoteUrl(top);
    this.db
      .prepare("INSERT INTO projects (id, name, path, remote, memory_opt_out, created_at) VALUES (?, ?, ?, ?, 0, ?)")
      .run(id, name ?? path.basename(top), top, remote, new Date().toISOString());
    await writeMarker(top, id).catch(() => {});
    return this.get(id)!;
  }

  setMemoryOptOut(id: string, optOut: boolean) {
    this.db.prepare("UPDATE projects SET memory_opt_out = ? WHERE id = ?").run(optOut ? 1 : 0, id);
  }

  /** Remove from the registry only. Files are never deleted by the workstation. */
  unregister(id: string) {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  /** Discover git repositories up to two levels below each workspace root. */
  async discover(): Promise<{ added: Project[]; missing: Project[] }> {
    const added: Project[] = [];
    const known = new Set(this.list().map((p) => p.path));
    const candidates: string[] = [];
    for (const root of this.roots()) {
      for (const lvl1 of await safeDirs(root)) {
        if (await isRepoDir(lvl1)) candidates.push(lvl1);
        else for (const lvl2 of await safeDirs(lvl1)) if (await isRepoDir(lvl2)) candidates.push(lvl2);
      }
    }
    for (const c of candidates) {
      if (known.has(c)) continue;
      try {
        const p = await this.register(c);
        if (!known.has(p.path)) added.push(p);
        known.add(p.path);
      } catch {
        /* not registrable (e.g. outside root through symlink) */
      }
    }
    const missing: Project[] = [];
    for (const p of this.list()) {
      try {
        await stat(p.path);
      } catch {
        missing.push(p);
      }
    }
    return { added, missing };
  }

  async create(name: string): Promise<Project> {
    const root = this.roots()[0];
    if (!root) throw new Error("no workspace root configured");
    const dir = path.join(root, name);
    try {
      await stat(dir);
      throw new Error(`${dir} already exists`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await mkdir(dir, { recursive: true });
    await gitOk(dir, ["init", "-b", "main"]);
    return this.register(dir, name);
  }

  async clone(url: string, directory?: string): Promise<Project> {
    const root = this.roots()[0];
    if (!root) throw new Error("no workspace root configured");
    const name = directory ?? (url.split(/[/:]/).pop() ?? "repo").replace(/\.git$/, "");
    if (!/^[\w.-]{1,100}$/.test(name) || name.startsWith(".")) throw new Error("invalid target directory name");
    const target = path.join(root, name);
    // "--" ends option parsing so a crafted URL can never become a git option.
    await gitOk(root, ["clone", "--", url, target], 15 * 60_000);
    return this.register(target);
  }
}

async function safeDirs(dir: string): Promise<string[]> {
  try {
    const ents = await readdir(dir, { withFileTypes: true });
    return ents.filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}
async function isRepoDir(dir: string): Promise<boolean> {
  try {
    await stat(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}
