import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { BRAND, type GitHubRepo, type GitHubStatus, type Project } from "@rootdeck/shared";
import type { Journal } from "./activity.ts";
import { run } from "./exec.ts";
import { writeFileAtomic } from "./fsutil.ts";

/**
 * GitHub account connection for importing (private) repositories.
 *
 * - Sign-in uses the OAuth device flow (https://docs.github.com/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow)
 *   with the user's own OAuth App client id, or a pasted personal access token.
 * - The token lives in <state>/secrets/github.json (0600). Git receives it through a
 *   credential store scoped to https://github.com in the workstation user's global
 *   git config, so clones from the dashboard and pushes from agent sessions work alike.
 * - The token never appears in process arguments, logs or API responses.
 */
const API = "https://api.github.com";
const SCOPES = "repo read:org workflow";
const HELPER_KEY = "credential.https://github.com.helper";

interface Stored {
  token: string;
  login: string;
  scopes: string[];
  method: "device" | "token";
  connectedAt: string;
}

interface Pending {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  intervalMs: number;
  timer: NodeJS.Timeout | null;
}

export interface GitHubOptions {
  clientId: () => string | null;
  secretsDir: string;
  home: string;
  version: string;
  journal: Journal;
}

/** Normalise any GitHub remote form to "owner/repo" (lower case), or null. */
export function githubSlug(remote: string | null | undefined): string | null {
  if (!remote) return null;
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remote.trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

export class GitHubService {
  private opts: GitHubOptions;
  private pending: Pending | null = null;
  private lastError: string | null = null;
  constructor(opts: GitHubOptions) {
    this.opts = opts;
  }

  private get file() {
    return path.join(this.opts.secretsDir, "github.json");
  }
  private get credentialFile() {
    return path.join(this.opts.secretsDir, "github-git-credentials");
  }

  private async stored(): Promise<Stored | null> {
    try {
      const s = JSON.parse(await readFile(this.file, "utf8")) as Stored;
      return typeof s.token === "string" && s.token ? s : null;
    } catch {
      return null;
    }
  }

  async status(): Promise<GitHubStatus> {
    const s = await this.stored();
    const p = this.pending && this.pending.expiresAt > Date.now() ? this.pending : null;
    return {
      connected: Boolean(s),
      login: s?.login ?? null,
      scopes: s?.scopes ?? [],
      method: s?.method ?? null,
      clientId: this.opts.clientId(),
      pending: p ? { userCode: p.userCode, verificationUri: p.verificationUri, expiresAt: new Date(p.expiresAt).toISOString() } : null,
      error: this.lastError,
    };
  }

  async connected(): Promise<boolean> {
    return Boolean(await this.stored());
  }

  private async request(url: string, init: RequestInit & { token?: string } = {}) {
    const headers: Record<string, string> = {
      accept: url.startsWith(API) ? "application/vnd.github+json" : "application/json",
      "user-agent": `${BRAND.slug}/${this.opts.version}`,
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    return fetch(url, { ...init, headers, signal: AbortSignal.timeout(20_000) });
  }

  // ---------- device flow ----------
  async startDeviceLogin(actor: string): Promise<GitHubStatus> {
    const clientId = this.opts.clientId();
    if (!clientId) throw new Error("Set the client id of your GitHub OAuth App first");
    this.cancelLogin();
    this.lastError = null;
    const res = await this.request("https://github.com/login/device/code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, scope: SCOPES }),
    });
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof j.device_code !== "string") {
      const reason = typeof j.error_description === "string" ? j.error_description : typeof j.error === "string" ? j.error : `HTTP ${res.status}`;
      throw new Error(`GitHub refused the sign-in: ${reason}. Check the client id and that "Enable Device Flow" is ticked in the OAuth App.`);
    }
    this.pending = {
      deviceCode: j.device_code,
      userCode: String(j.user_code),
      verificationUri: String(j.verification_uri ?? "https://github.com/login/device"),
      expiresAt: Date.now() + Number(j.expires_in ?? 900) * 1000,
      intervalMs: Math.max(5, Number(j.interval ?? 5)) * 1000,
      timer: null,
    };
    this.schedulePoll(clientId, actor);
    return this.status();
  }

  cancelLogin() {
    if (this.pending?.timer) clearTimeout(this.pending.timer);
    this.pending = null;
  }

  private schedulePoll(clientId: string, actor: string) {
    const p = this.pending;
    if (!p) return;
    p.timer = setTimeout(() => void this.poll(clientId, actor, p), p.intervalMs);
    p.timer.unref?.();
  }

  private async poll(clientId: string, actor: string, p: Pending) {
    if (this.pending !== p) return;
    if (Date.now() > p.expiresAt) {
      this.pending = null;
      this.lastError = "The sign-in code expired. Start again.";
      return;
    }
    try {
      const res = await this.request("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: clientId, device_code: p.deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }),
      });
      const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (this.pending !== p) return;
      if (typeof j.access_token === "string") {
        this.pending = null;
        await this.saveToken(j.access_token, "device", actor);
        return;
      }
      if (j.error === "slow_down") p.intervalMs += 5000;
      else if (j.error !== "authorization_pending") {
        this.pending = null;
        this.lastError = j.error === "access_denied" ? "Sign-in was cancelled on GitHub." : j.error === "expired_token" ? "The sign-in code expired. Start again." : `GitHub sign-in failed: ${String(j.error_description ?? j.error ?? res.status)}`;
        return;
      }
    } catch {
      /* transient network error: keep polling until the code expires */
    }
    this.schedulePoll(clientId, actor);
  }

  // ---------- token ----------
  /** Validate a token against the API, store it and hand it to git. */
  async saveToken(token: string, method: "device" | "token", actor: string): Promise<GitHubStatus> {
    const res = await this.request(`${API}/user`, { token });
    if (res.status === 401) throw new Error("GitHub rejected the token");
    if (!res.ok) throw new Error(`GitHub API error (HTTP ${res.status})`);
    const user = (await res.json()) as { login?: string };
    const login = String(user.login ?? "");
    if (!/^[\w-]{1,39}$/.test(login)) throw new Error("Unexpected GitHub account name");
    const scopes = (res.headers.get("x-oauth-scopes") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const stored: Stored = { token, login, scopes, method, connectedAt: new Date().toISOString() };
    await writeFileAtomic(this.file, JSON.stringify(stored, null, 2) + "\n", 0o600);
    await this.configureGit(login, token);
    this.lastError = null;
    this.opts.journal.audit(actor, "github.connect", login, "ok", method);
    this.opts.journal.record("git", `Connected GitHub account ${login}`, { actor });
    return this.status();
  }

  private async configureGit(login: string, token: string) {
    await writeFileAtomic(this.credentialFile, `https://${encodeURIComponent(login)}:${encodeURIComponent(token)}@github.com\n`, 0o600);
    const env = { ...process.env, HOME: this.opts.home };
    await run("git", ["config", "--global", "--unset-all", HELPER_KEY], { env });
    // The empty entry resets helpers inherited from broader scopes for github.com.
    await run("git", ["config", "--global", "--add", HELPER_KEY, ""], { env });
    const r = await run("git", ["config", "--global", "--add", HELPER_KEY, `store --file=${this.credentialFile}`], { env });
    if (r.code !== 0) throw new Error(`Could not configure git credentials: ${r.stderr.trim()}`);
  }

  async disconnect(actor: string) {
    this.cancelLogin();
    const s = await this.stored();
    const env = { ...process.env, HOME: this.opts.home };
    const cur = await run("git", ["config", "--global", "--get-all", HELPER_KEY], { env });
    if (cur.stdout.includes(this.credentialFile)) await run("git", ["config", "--global", "--unset-all", HELPER_KEY], { env });
    await rm(this.credentialFile, { force: true });
    await rm(this.file, { force: true });
    this.lastError = null;
    this.opts.journal.audit(actor, "github.disconnect", s?.login ?? "-", "ok");
  }

  // ---------- repositories ----------
  async repos(projects: Project[]): Promise<GitHubRepo[]> {
    const s = await this.stored();
    if (!s) throw new Error("No GitHub account connected");
    const bySlug = new Map(projects.map((p) => [githubSlug(p.remote), p.id] as const).filter(([k]) => k));
    const out: GitHubRepo[] = [];
    for (let page = 1; page <= 10; page++) {
      const res = await this.request(`${API}/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`, { token: s.token });
      if (res.status === 401) throw new Error("The GitHub token is no longer valid. Connect again.");
      if (!res.ok) throw new Error(`GitHub API error (HTTP ${res.status})`);
      const list = (await res.json()) as Record<string, unknown>[];
      for (const r of list) {
        const fullName = String(r.full_name ?? "");
        out.push({
          fullName,
          private: Boolean(r.private),
          description: typeof r.description === "string" ? r.description : null,
          cloneUrl: String(r.clone_url ?? `https://github.com/${fullName}.git`),
          pushedAt: typeof r.pushed_at === "string" ? r.pushed_at : null,
          projectId: bySlug.get(fullName.toLowerCase()) ?? null,
        });
      }
      if (list.length < 100) break;
    }
    return out;
  }

  /** With an account connected, GitHub SSH URLs are cloned over HTTPS so the token applies. */
  async cloneUrl(url: string): Promise<string> {
    const slug = githubSlug(url);
    if (!slug || url.startsWith("https://") || !(await this.connected())) return url;
    const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url)!;
    return `https://github.com/${m[1]}/${m[2]}.git`;
  }
}
