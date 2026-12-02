import type { ProjectGitStatus } from "@rootdeck/shared";
import { run, runOk } from "./exec.ts";

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };

export function git(cwd: string, args: string[], timeoutMs = 15_000) {
  return run("git", ["-C", cwd, ...args], { timeoutMs, env: GIT_ENV });
}
export function gitOk(cwd: string, args: string[], timeoutMs = 15_000) {
  return runOk("git", ["-C", cwd, ...args], { timeoutMs, env: GIT_ENV });
}

/** Parse `git status --porcelain=v2 --branch` output. */
export function parsePorcelainV2(out: string) {
  const r = { branch: null as string | null, head: null as string | null, ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0, conflicted: 0 };
  for (const line of out.split("\n")) {
    if (line.startsWith("# branch.head ")) {
      const b = line.slice(14).trim();
      r.branch = b === "(detached)" ? null : b;
    } else if (line.startsWith("# branch.oid ")) {
      const o = line.slice(13).trim();
      r.head = o === "(initial)" ? null : o;
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) {
        r.ahead = Number(m[1]);
        r.behind = Number(m[2]);
      }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const xy = line.slice(2, 4);
      if (xy[0] !== ".") r.staged++;
      if (xy[1] !== ".") r.modified++;
    } else if (line.startsWith("u ")) r.conflicted++;
    else if (line.startsWith("? ")) r.untracked++;
  }
  return r;
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktrees(out: string): ProjectGitStatus["worktrees"] {
  const res: ProjectGitStatus["worktrees"] = [];
  let cur: ProjectGitStatus["worktrees"][number] | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) res.push(cur);
      cur = { path: line.slice(9), branch: null, head: null, locked: false };
    } else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (cur && line.startsWith("locked")) cur.locked = true;
  }
  if (cur) res.push(cur);
  return res;
}

export async function isGitRepo(dir: string): Promise<boolean> {
  const r = await git(dir, ["rev-parse", "--is-inside-work-tree"], 5000);
  return r.code === 0 && r.stdout.trim() === "true";
}

export async function repoTopLevel(dir: string): Promise<string | null> {
  const r = await git(dir, ["rev-parse", "--show-toplevel"], 5000);
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function remoteUrl(dir: string): Promise<string | null> {
  const r = await git(dir, ["remote", "get-url", "origin"], 5000);
  return r.code === 0 ? redactUrl(r.stdout.trim()) : null;
}

/** Remove credentials embedded in https remotes (https://user:token@host/...). */
export function redactUrl(u: string): string {
  return u.replace(/^(https?:\/\/)[^@/]+@/, "$1");
}

export async function currentBranch(dir: string): Promise<string | null> {
  const r = await git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"], 5000);
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function gitStatus(dir: string, commits = 8): Promise<ProjectGitStatus> {
  const [st, log, wt] = await Promise.all([
    git(dir, ["status", "--porcelain=v2", "--branch", "--untracked-files=normal"]),
    git(dir, ["log", `-n${commits}`, "--format=%H%x1f%s%x1f%an%x1f%aI"]),
    git(dir, ["worktree", "list", "--porcelain"]),
  ]);
  const s = parsePorcelainV2(st.stdout);
  const recentCommits =
    log.code === 0
      ? log.stdout
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            const [sha, subject, author, date] = l.split("\x1f");
            return { sha: sha ?? "", subject: subject ?? "", author: author ?? "", date: date ?? "" };
          })
      : [];
  return { ...s, recentCommits, worktrees: wt.code === 0 ? parseWorktrees(wt.stdout) : [] };
}

/**
 * Create (or reuse) a worktree for `branch` beside the main checkout:
 * <repo>/../.worktrees/<repo-name>/<branch-slug>. Never touches the main checkout.
 */
export async function ensureWorktree(repo: string, branch: string): Promise<string> {
  const path = await import("node:path");
  const list = parseWorktrees((await gitOk(repo, ["worktree", "list", "--porcelain"])) || "");
  const existing = list.find((w) => w.branch === branch);
  if (existing) return existing.path;
  const slug = branch.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80);
  const target = path.join(path.dirname(repo), ".worktrees", path.basename(repo), slug);
  const hasBranch = (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  const args = hasBranch ? ["worktree", "add", "--", target, branch] : ["worktree", "add", "-b", branch, "--", target];
  await gitOk(repo, args, 60_000);
  return target;
}
