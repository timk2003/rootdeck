import { readFile } from "node:fs/promises";
import path from "node:path";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z, ZodError } from "zod";
import {
  AgentSettings,
  BackupDestinationSchema,
  ChangePasswordInput,
  CloneProjectInput,
  ConfigSchema,
  CreateProjectInput,
  CreateSessionInput,
  LoginInput,
  isNotePath,
  isNoteSourceName,
  MAX_IMPORT_BATCH_FILES,
  MAX_NOTE_BYTES,
  NOTE_SOURCES,
  MemoryRetainInput,
  MemorySearchInput,
  ProjectMemoryInput,
  RegisterProjectInput,
  RenameSessionInput,
  SendKeysInput,
  SafeId,
  ServiceActionInput,
  UsageSettingsInput,
  type ComponentStatus,
} from "@rootdeck/shared";
import {
  VERSION,
  gitStatus,
  HindsightError,
  LoginRateLimitError,
  MCP_CATALOG,
  MEMORY_PROVIDERS,
  PRICING_AS_OF,
  PRICING_SOURCE,
  resolveInside,
  resolveExistingInside,
  topProcesses,
  validateRepository,
  type Workstation,
} from "@rootdeck/core";
import { authenticate, HttpError, rateLimiter, remoteOf, requireElevation, securityHeaders, SESSION_COOKIE, tailscaleLogin, type AppEnv } from "./security.ts";
import type { Hub } from "./hub.ts";

const BankId = z.string().regex(/^[\w:.-]{1,200}$/);
const Id = z.string().regex(/^[\w.:-]{1,100}$/);

async function body<T extends z.ZodType>(c: Context<AppEnv>, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "bad_json", "Request body must be JSON");
  }
  return schema.parse(raw);
}

function param(c: Context<AppEnv>, name: string, schema: z.ZodType<string> = Id): string {
  const v = schema.safeParse(c.req.param(name));
  if (!v.success) throw new HttpError(400, "bad_param", `invalid ${name}`);
  return v.data;
}

/** Settings sections the dashboard may change. Everything is re-validated by ConfigSchema. */
const SettingsPatch = z
  .object({
    workspaceRoots: z.array(z.string().startsWith("/").max(500)).min(1).max(10),
    auth: z.object({ sessionTtlHours: z.number(), elevationMinutes: z.number(), allowedTailscaleLogins: z.array(z.string()), terminalEnabled: z.boolean() }).partial(),
    memory: z.object({ enabled: z.boolean(), excludePaths: z.array(z.string()) }).partial(),
    usage: z.object({ alertThresholds: z.array(z.number()), retentionDays: z.number(), pricingOverrides: z.record(z.string(), z.any()) }).partial(),
    metrics: z.object({ intervalSeconds: z.number(), retentionHours: z.number() }).partial(),
    notifications: z.object({ webhookUrl: z.string().url().nullable(), diskFreePercentWarning: z.number(), muted: z.array(z.string()) }).partial(),
    updates: z.object({ channel: z.enum(["stable", "experimental"]), checkUrl: z.string().url().nullable() }).partial(),
    backup: z.object({ includeProjects: z.boolean(), includeAgentContexts: z.boolean(), extraPaths: z.array(z.string()), excludes: z.array(z.string()) }).partial(),
  })
  .partial()
  .strict();

const McpName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/, "letters, digits, - and _ only");
const NoNewline = z.string().max(4000).regex(/^[^\r\n\0]*$/, "must be a single line");
const CustomMcpBody = z
  .object({
    name: McpName,
    transport: z.enum(["stdio", "http", "sse"]),
    command: NoNewline.min(1).optional(),
    args: z.array(NoNewline).max(50).default([]),
    url: z.string().max(2000).regex(/^https:\/\/[^\s]+$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s]*)?$/, "use https:// (http:// only for localhost)").optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/, "invalid variable name"), NoNewline).default({}),
    headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,100}$/, "invalid header name"), NoNewline).default({}),
    agents: z.array(z.enum(["claude-code", "codex"])).min(1),
  })
  .refine((v) => (v.transport === "stdio" ? Boolean(v.command) : Boolean(v.url)), { message: "stdio servers need a command, HTTP servers a URL" });

const DestinationInput = BackupDestinationSchema.extend({
  secrets: z
    .object({
      RESTIC_PASSWORD: z.string().min(12).max(500).optional(),
      AWS_ACCESS_KEY_ID: z.string().max(200).optional(),
      AWS_SECRET_ACCESS_KEY: z.string().max(500).optional(),
      AWS_DEFAULT_REGION: z.string().max(50).optional(),
      SSH_KEY_FILE: z.string().max(500).regex(/^\/[\w./-]+$/).optional(),
      SSH_PORT: z.string().regex(/^\d{1,5}$/).optional(),
    })
    .default({}),
});

const HookEvent = z.object({
  agent: z.enum(["claude-code", "codex"]),
  event: z.string().regex(/^[A-Za-z]{1,40}$/),
  agentSessionId: z.string().max(200).nullable().optional(),
  notificationType: z.string().max(60).nullable().optional(),
  cwd: z.string().max(4096).nullable().optional(),
  rdSessionId: z.string().max(100).nullable().optional(),
  tmuxPane: z.string().max(50).nullable().optional(),
});

export function buildApi(ws: Workstation, hub: Hub) {
  const app = new Hono<AppEnv>();
  let doctorCache: { at: number; data: ComponentStatus[] } | null = null;
  const doctor = async (force = false) => {
    if (force || !doctorCache || Date.now() - doctorCache.at > 60_000) doctorCache = { at: Date.now(), data: await ws.doctor() };
    return doctorCache.data;
  };

  app.use("*", securityHeaders);
  app.use("/api/*", bodyLimit({ maxSize: 1024 * 1024, onError: () => { throw new HttpError(413, "too_large", "Request body too large"); } }));
  app.use("/api/*", authenticate(ws));
  app.use("/api/*", rateLimiter(1200));

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status);
    if (err instanceof ZodError) return c.json({ error: { code: "invalid_input", message: err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "), details: err.issues } }, 400);
    if (err instanceof LoginRateLimitError) {
      c.header("Retry-After", String(err.retryAfterSeconds));
      return c.json({ error: { code: "rate_limited", message: `Too many attempts. Try again in ${Math.ceil(err.retryAfterSeconds / 60)} min.` } }, 429);
    }
    if (err instanceof HindsightError) return c.json({ error: { code: "memory_unavailable", message: err.message } }, 503);
    // Expected operational errors from services carry readable messages.
    const msg = (err as Error).message ?? "internal error";
    const expected = /not permitted|unknown|must|invalid|not found|already|requires|not configured|refusing|not allowed|nothing is listening|exists|outside|workspace root|not a git/i.test(msg);
    if (!expected) console.error(`[api] ${c.req.method} ${c.req.path}:`, err);
    return c.json({ error: { code: expected ? "failed" : "internal", message: expected ? msg : "Internal error (see daemon log)" } }, expected ? 400 : 500);
  });

  const api = new Hono<AppEnv>();

  // ---------- health & auth ----------
  api.get("/health", (c) => c.json({ ok: true, version: VERSION }));

  api.get("/auth/state", (c) => {
    const s = c.get("session");
    return c.json({
      setupRequired: !ws.auth.hasAdmin(),
      authenticated: Boolean(s) || c.env.transport === "unix",
      elevated: s ? ws.auth.isElevated(s) : c.env.transport === "unix",
      elevatedUntil: s?.elevatedUntil ?? null,
      csrf: s?.csrf ?? null,
      tailscaleLogin: tailscaleLogin(c),
    });
  });

  api.post("/auth/login", async (c) => {
    if (!ws.auth.hasAdmin()) throw new HttpError(409, "setup_required", "No password set yet. Run `rootdeck auth set-password` on the workstation.");
    const { password } = await body(c, LoginInput);
    const ok = await ws.auth.verify(password, remoteOf(c) + "|" + (tailscaleLogin(c) ?? ""));
    if (!ok) {
      ws.journal.audit(tailscaleLogin(c) ?? "anonymous", "auth.login", null, "denied");
      throw new HttpError(401, "bad_credentials", "Wrong password");
    }
    const { token, session } = ws.auth.createSession({ userAgent: c.req.header("user-agent"), remote: remoteOf(c), tailscaleLogin: tailscaleLogin(c) });
    const secure = c.req.header("x-forwarded-proto") === "https" || (c.req.header("origin") ?? "").startsWith("https://");
    setCookie(c, SESSION_COOKIE, token, { httpOnly: true, sameSite: "Strict", secure, path: "/", maxAge: ws.cfg().auth.sessionTtlHours * 3600 });
    ws.journal.audit(`web${tailscaleLogin(c) ? `:${tailscaleLogin(c)}` : ""}`, "auth.login", null, "ok");
    return c.json({ csrf: session.csrf, elevatedUntil: session.elevatedUntil });
  });

  api.post("/auth/logout", (c) => {
    const s = c.get("session");
    if (s) ws.auth.destroy(s);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  api.post("/auth/elevate", async (c) => {
    const s = c.get("session");
    if (!s) throw new HttpError(401, "unauthenticated", "Login required");
    const { password } = await body(c, LoginInput);
    if (!(await ws.auth.verify(password, remoteOf(c) + "|elevate"))) {
      ws.journal.audit(c.get("actor"), "auth.elevate", null, "denied");
      throw new HttpError(401, "bad_credentials", "Wrong password");
    }
    ws.journal.audit(c.get("actor"), "auth.elevate", null, "ok");
    return c.json({ elevatedUntil: ws.auth.elevate(s) });
  });

  api.post("/auth/password", async (c) => {
    const { current, next } = await body(c, ChangePasswordInput);
    if (!(await ws.auth.verify(current, remoteOf(c) + "|change"))) throw new HttpError(401, "bad_credentials", "Current password is wrong");
    await ws.auth.setPassword(next);
    ws.journal.audit(c.get("actor"), "auth.password.change", null, "ok", "all sessions revoked");
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true, reloginRequired: true });
  });

  // ---------- realtime ----------
  api.get("/events", (c) =>
    streamSSE(c, async (stream) => {
      const token = getCookie(c, SESSION_COOKIE);
      const authenticated = () => c.env.transport === "unix" || Boolean(ws.auth.lookup(token));
      const off = hub.subscribe((event, data) => {
        if (authenticated()) void stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});
        else stream.abort();
      }, () => stream.abort());
      stream.onAbort(off);
      await stream.writeSSE({ event: "hello", data: JSON.stringify({ at: new Date().toISOString() }) });
      while (!stream.aborted && !stream.closed) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25_000).unref());
        if (stream.aborted || stream.closed || !authenticated()) break;
        await stream.writeSSE({ event: "ping", data: "{}" }).catch(() => {});
      }
      off();
    }),
  );

  // ---------- overview ----------
  api.get("/overview", async (c) => {
    const [sessions, agents, components, release] = await Promise.all([ws.sessions.list(), ws.agents(), doctor(), ws.release()]);
    const backups = ws.cfg().backup.destinations.map((d) => ({ id: d.id, name: d.name, last: ws.backups.lastSuccess(d.id), running: ws.backups.isRunning(d.id) }));
    return c.json({
      system: ws.system.latest(),
      components,
      agents,
      sessions: { total: sessions.length, byState: sessions.reduce<Record<string, number>>((a, s) => ((a[s.state.state] = (a[s.state.state] ?? 0) + 1), a), {}), recent: sessions.slice(0, 6) },
      usage: { "claude-code": ws.usage.summary("claude-code"), codex: ws.usage.summary("codex") },
      projects: ws.projects.list().length,
      notificationsUnread: ws.journal.unreadCount(),
      backups,
      activity: ws.journal.activity(12),
      release,
    });
  });

  api.get("/doctor", async (c) => c.json({ components: await doctor(c.req.query("refresh") === "1") }));

  // ---------- system ----------
  api.get("/system", (c) => c.json({ snapshot: ws.system.latest() }));
  api.get("/system/history", (c) => {
    const hours = Math.min(Math.max(Number(c.req.query("hours") ?? 6), 1), ws.cfg().metrics.retentionHours);
    return c.json({ points: ws.system.history(hours) });
  });
  api.get("/system/processes", async (c) => c.json({ processes: await topProcesses(20) }));

  // ---------- agents ----------
  api.get("/agents", async (c) => c.json({ agents: await ws.agents(c.req.query("refresh") === "1") }));

  api.put("/agents/:agent", async (c) => {
    requireElevation(ws, c);
    const agent = param(c, "agent", z.enum(["claude-code", "codex"]));
    const input = await body(c, z.object({
      enabled: z.boolean(),
      defaultModel: z.string().max(100).regex(/^[\w.:\-\[\]]+$/).nullable(),
    }));
    const config = await ws.config.update((cfg) => { cfg.agents[agent] = { ...AgentSettings.parse(cfg.agents[agent] ?? {}), ...input }; });
    return c.json({ settings: config.agents[agent] });
  });
  api.post("/agents/:agent/login", async (c) => {
    requireElevation(ws, c);
    if (!ws.cfg().auth.terminalEnabled) throw new HttpError(403, "terminal_disabled", "Enable the browser terminal or sign in using the CLI");
    const agent = param(c, "agent", z.enum(["claude-code", "codex"]));
    const command = agent === "codex" ? ["codex", "login", "--device-auth"] : ["claude", "auth", "login"];
    const session = await ws.sessions.create(CreateSessionInput.parse({ agent: "shell", name: agent + " sign-in", cwd: ws.paths.home }), c.get("actor"), command);
    hub.kick();
    return c.json({ session }, 201);
  });
  api.get("/agents/:agent/models", async (c) => {
    const agent = param(c, "agent", z.enum(["claude-code", "codex"]));
    return c.json({ models: await ws.agentModels(agent, c.req.query("refresh") === "1") });
  });

  // ---------- sessions ----------
  api.get("/sessions", async (c) => c.json({ sessions: await ws.sessions.list({ includeEnded: c.req.query("ended") === "1" }) }));
  api.post("/sessions", async (c) => {
    const input = await body(c, CreateSessionInput);
    const s = await ws.sessions.create(input, c.get("actor"));
    hub.kick();
    return c.json({ session: s }, 201);
  });
  api.get("/sessions/:id/output", async (c) => {
    const lines = Math.min(Number(c.req.query("lines") ?? 200), 5000);
    return c.json({ output: await ws.sessions.output(param(c, "id"), lines) });
  });
  api.get("/sessions/:id/events", (c) => c.json({ events: ws.sessions.recentEvents(param(c, "id")) }));
  api.post("/sessions/:id/rename", async (c) => {
    await ws.sessions.rename(param(c, "id"), (await body(c, RenameSessionInput)).name, c.get("actor"));
    hub.kick();
    return c.json({ ok: true });
  });
  api.post("/sessions/:id/stop", async (c) => {
    await ws.sessions.stop(param(c, "id"), c.get("actor"));
    hub.kick();
    return c.json({ ok: true });
  });
  api.post("/sessions/:id/resume", async (c) => {
    const s = await ws.sessions.resume(param(c, "id"), c.get("actor"));
    hub.kick();
    return c.json({ session: s });
  });
  api.post("/sessions/:id/keys", async (c) => {
    // Typing into an agent is as powerful as the terminal itself.
    requireElevation(ws, c);
    const { text, enter } = await body(c, SendKeysInput);
    await ws.sessions.sendText(param(c, "id"), text, enter);
    ws.journal.audit(c.get("actor"), "session.send-keys", c.req.param("id"), "ok", `${text.length} chars`);
    return c.json({ ok: true });
  });
  api.delete("/sessions/:id", async (c) => {
    await ws.sessions.forget(param(c, "id"));
    hub.kick();
    return c.json({ ok: true });
  });

  // Browser terminal: one-time ticket, redeemed by the WebSocket upgrade.
  api.post("/terminal/ticket", async (c) => {
    if (!ws.cfg().auth.terminalEnabled) throw new HttpError(403, "terminal_disabled", "The browser terminal is disabled in settings");
    requireElevation(ws, c);
    const { sessionId } = await body(c, z.object({ sessionId: Id }));
    if (!ws.sessions.tmuxNameFor(sessionId)) throw new HttpError(404, "not_found", "Session has no running terminal");
    const s = c.get("session");
    if (!s) throw new HttpError(400, "browser_only", "Terminal tickets are for browser sessions");
    return c.json({ ticket: ws.auth.issueTicket(s, `terminal:${sessionId}`) });
  });

  // ---------- projects ----------
  api.get("/projects", (c) => c.json({ projects: ws.projects.list() }));
  api.get("/projects/:id", async (c) => {
    const p = ws.projects.get(param(c, "id"));
    if (!p) throw new HttpError(404, "not_found", "Unknown project");
    const sessions = (await ws.sessions.list({ includeEnded: true })).filter((s) => s.projectId === p.id).slice(0, 20);
    return c.json({ project: p, git: await gitStatus(p.path).catch((e: Error) => ({ error: e.message })), sessions });
  });
  api.post("/projects/register", async (c) => {
    const { path: dir, name } = await body(c, RegisterProjectInput);
    const p = await ws.projects.register(dir, name);
    ws.journal.record("project", `Registered project ${p.name}`, { actor: c.get("actor"), ref: p.id });
    await ws.memory.syncProjects().catch(() => {});
    return c.json({ project: p }, 201);
  });
  api.post("/projects/create", async (c) => {
    const p = await ws.projects.create((await body(c, CreateProjectInput)).name);
    ws.journal.record("project", `Created project ${p.name}`, { actor: c.get("actor"), ref: p.id });
    await ws.memory.syncProjects().catch(() => {});
    return c.json({ project: p }, 201);
  });
  api.post("/projects/clone", async (c) => {
    const { url, directory } = await body(c, CloneProjectInput);
    const p = await ws.projects.clone(await ws.github.cloneUrl(url), directory);
    ws.journal.record("git", `Cloned ${p.name}`, { actor: c.get("actor"), ref: p.id, detail: p.remote ?? undefined });
    await ws.memory.syncProjects().catch(() => {});
    return c.json({ project: p }, 201);
  });
  // ---------- github ----------
  api.get("/github", async (c) => c.json({ status: await ws.github.status() }));
  api.put("/github/client", async (c) => {
    requireElevation(ws, c);
    const { clientId } = await body(c, z.object({ clientId: z.string().trim().regex(/^[\w.-]{1,100}$/, "invalid client id").nullable() }));
    await ws.config.update((cfg) => { cfg.github = { ...cfg.github, clientId }; });
    return c.json({ status: await ws.github.status() });
  });
  api.post("/github/login", async (c) => {
    requireElevation(ws, c);
    try {
      return c.json({ status: await ws.github.startDeviceLogin(c.get("actor")) });
    } catch (e) {
      throw new HttpError(400, "github_login", (e as Error).message);
    }
  });
  api.post("/github/login/cancel", async (c) => {
    ws.github.cancelLogin();
    return c.json({ status: await ws.github.status() });
  });
  api.post("/github/token", async (c) => {
    requireElevation(ws, c);
    const { token } = await body(c, z.object({ token: z.string().trim().regex(/^[\w-]{20,255}$/, "this does not look like a GitHub token") }));
    try {
      return c.json({ status: await ws.github.saveToken(token, "token", c.get("actor")) });
    } catch (e) {
      throw new HttpError(400, "github_token", (e as Error).message);
    }
  });
  api.delete("/github", async (c) => {
    requireElevation(ws, c);
    await ws.github.disconnect(c.get("actor"));
    return c.json({ status: await ws.github.status() });
  });
  api.get("/github/repos", async (c) => {
    try {
      return c.json({ repos: await ws.github.repos(ws.projects.list()) });
    } catch (e) {
      throw new HttpError(400, "github_repos", (e as Error).message);
    }
  });

  api.post("/projects/discover", async (c) => {
    const r = await ws.projects.discover();
    if (r.added.length) await ws.memory.syncProjects().catch(() => {});
    return c.json(r);
  });
  api.post("/projects/:id/memory", async (c) => {
    const id = param(c, "id");
    const { optOut } = await body(c, ProjectMemoryInput);
    ws.projects.setMemoryOptOut(id, optOut);
    ws.journal.audit(c.get("actor"), optOut ? "memory.project.opt-out" : "memory.project.opt-in", id, "ok");
    const sync = await ws.memory.syncProjects();
    return c.json({ ok: true, sync });
  });
  api.delete("/projects/:id", async (c) => {
    // Unregisters only. Repository files are never deleted by the workstation.
    ws.projects.unregister(param(c, "id"));
    await ws.memory.syncProjects().catch(() => {});
    return c.json({ ok: true, filesDeleted: false });
  });

  // ---------- usage ----------
  api.get("/usage", (c) =>
    c.json({
      summaries: { "claude-code": ws.usage.summary("claude-code"), codex: ws.usage.summary("codex") },
      days: ws.usage.days(Math.min(Number(c.req.query("days") ?? 30), 400)),
      pricing: { asOf: PRICING_AS_OF, source: PRICING_SOURCE, overrides: ws.cfg().usage.pricingOverrides },
    }),
  );
  api.get("/usage/limits/:agent", (c) => {
    const agent = param(c, "agent", z.enum(["claude-code", "codex"]));
    return c.json({ windows: ws.usage.rateLimits(agent), history: ws.usage.rateLimitHistory(agent, Number(c.req.query("hours") ?? 168)) });
  });
  api.post("/usage/limits/refresh", async (c) => {
    const { agents, force } = await body(c, z.object({ agents: z.array(z.enum(["claude-code", "codex"])).min(1).max(2), force: z.boolean().default(false) }));
    const results = await Promise.all(agents.map(async (agent) => [agent, await ws.refreshLimits(agent, { force })] as const));
    return c.json({
      results: Object.fromEntries(results),
      windows: Object.fromEntries(agents.map((a) => [a, ws.usage.rateLimits(a)])),
    });
  });
  api.post("/usage/rescan", async (c) => c.json(await ws.usage.scan()));
  api.put("/usage/settings", async (c) => {
    const s = await body(c, UsageSettingsInput);
    await ws.config.update((cfg) => {
      const cur = cfg.agents[s.agent] ?? { enabled: true, subscriptionMonthlyUsd: null, planLabel: null, defaultModel: null, extraArgs: [] };
      cfg.agents[s.agent] = { ...cur, subscriptionMonthlyUsd: s.subscriptionMonthlyUsd, planLabel: s.planLabel };
    });
    return c.json({ ok: true });
  });

  // ---------- memory ----------
  api.get("/memory/status", async (c) =>
    c.json({
      components: await ws.memory.status(),
      provider: await ws.memory.providerStatus(),
      providers: MEMORY_PROVIDERS,
      hooks: await ws.memory.hooksStatus(),
      uiUrl: ws.cfg().memory.uiUrl,
    }),
  );
  api.get("/memory/banks", async (c) => {
    const banks = await ws.memory.client.listBanks();
    const projects = ws.projects.list();
    return c.json({ banks: banks.map((b) => ({ ...b, project: projects.find((p) => p.memoryBank === b.bank_id) ?? null })) });
  });
  api.get("/memory/banks/:bank/stats", async (c) => c.json(await ws.memory.client.bankStats(param(c, "bank", BankId))));
  api.get("/memory/banks/:bank/memories", async (c) => {
    const q = c.req.query("q");
    return c.json(await ws.memory.client.listMemories(param(c, "bank", BankId), { q: q || undefined, type: c.req.query("type") || undefined, limit: Math.min(Number(c.req.query("limit") ?? 50), 200), offset: Number(c.req.query("offset") ?? 0) }));
  });
  api.post("/memory/search", async (c) => {
    const { bank, query } = await body(c, MemorySearchInput);
    return c.json({ results: await ws.memory.client.recall(BankId.parse(bank), query) });
  });
  api.post("/memory/retain", async (c) => {
    const { bank, content, context } = await body(c, MemoryRetainInput);
    const r = await ws.memory.client.retain(BankId.parse(bank), content, context ?? "added manually from the dashboard", undefined, { source: "dashboard" });
    ws.journal.audit(c.get("actor"), "memory.retain", bank, "ok");
    return c.json(r);
  });
  api.patch("/memory/banks/:bank/memories/:mid", async (c) => {
    const bank = param(c, "bank", BankId);
    const patch = await body(c, z.object({ text: z.string().min(1).max(20000).optional(), context: z.string().max(500).nullable().optional() }));
    const r = await ws.memory.client.updateMemory(bank, param(c, "mid"), patch);
    ws.journal.audit(c.get("actor"), "memory.correct", `${bank}/${c.req.param("mid")}`, "ok");
    return c.json(r);
  });
  api.delete("/memory/banks/:bank/documents/:doc", async (c) => {
    requireElevation(ws, c);
    const bank = param(c, "bank", BankId);
    const doc = param(c, "doc", z.string().min(1).max(300));
    await ws.memory.client.deleteDocument(bank, doc);
    ws.journal.audit(c.get("actor"), "memory.delete-document", `${bank}/${doc}`, "ok");
    return c.json({ ok: true });
  });
  api.get("/memory/banks/:bank/operations", async (c) => c.json({ operations: await ws.memory.client.operations(param(c, "bank", BankId), c.req.query("status") || undefined) }));
  api.post("/memory/banks/:bank/operations/:op/retry", async (c) => c.json(await ws.memory.client.retryOperation(param(c, "bank", BankId), param(c, "op"))));
  api.get("/memory/banks/:bank/export", async (c) => {
    const bank = param(c, "bank", BankId);
    const data = await ws.memory.client.exportBank(bank);
    ws.journal.audit(c.get("actor"), "memory.export", bank, "ok");
    return c.body(new Uint8Array(data), 200, { "content-type": "application/json", "content-disposition": `attachment; filename="${bank.replace(/[^\w.-]/g, "_")}.json"` });
  });
  api.get("/memory/provider", async (c) => c.json({ status: await ws.memory.providerStatus(), providers: MEMORY_PROVIDERS }));
  api.put("/memory/provider", async (c) => {
    requireElevation(ws, c);
    const input = await body(c, z.object({ provider: z.string().max(40), model: z.string().max(100).nullable(), apiKey: z.string().max(500).nullable(), baseUrl: z.string().max(300).nullable() }));
    await ws.memory.setProvider(input, c.get("actor"));
    return c.json({ status: await ws.memory.providerStatus() });
  });
  api.get("/memory/preferences", async (c) => c.json({ text: await ws.memory.getGlobalPreferences() }));
  api.put("/memory/preferences", async (c) => {
    await ws.memory.setGlobalPreferences((await body(c, z.object({ text: z.string().max(20000) }))).text, c.get("actor"));
    return c.json({ ok: true });
  });
  api.post("/memory/sync", async (c) => c.json(await ws.memory.syncProjects()));
  api.post("/memory/install-hooks", async (c) => {
    requireElevation(ws, c);
    return c.json({ output: await ws.memory.installHooks(c.get("actor")) });
  });
  api.post("/memory/import-claude", async (c) => {
    const input = await body(c, z.object({
      target: z.union([z.object({ kind: z.literal("project"), projectId: z.string().uuid() }), z.object({ kind: z.literal("global") }), z.object({ kind: z.literal("general") })]),
      /** Claude Code's encoded folder name, e.g. "-Volumes-SSD-Work-app". */
      source: z.string().min(1).max(200).regex(/^[\w.\- ]+$/),
      documents: z.array(z.object({ name: z.string().min(1).max(200).regex(/^[\w.\- ]+\.md$/i), content: z.string().max(200_000) })).min(1).max(100),
    }));
    if (input.target.kind === "global") return c.json(await ws.memory.importGlobalPreferences(input.documents, c.get("actor")));
    if (input.target.kind === "general") return c.json(await ws.memory.importClaudeMemories(null, input.source, input.documents, c.get("actor")));
    const project = ws.projects.get(input.target.projectId);
    if (!project) throw new HttpError(404, "not_found", "Unknown project");
    if (project.memoryOptOut) throw new HttpError(409, "opted_out", `Memory is disabled for ${project.name}`);
    return c.json(await ws.memory.importClaudeMemories(project, input.source, input.documents, c.get("actor")));
  });
  api.post("/memory/import-documents", async (c) => {
    const input = await body(c, z.object({
      projectId: z.uuid().nullable(),
      format: z.enum(NOTE_SOURCES),
      source: z.string().refine(isNoteSourceName, "Invalid source name"),
      documents: z.array(z.object({
        name: z.string().max(1200),
        content: z.string().max(MAX_NOTE_BYTES).refine((text) => Buffer.byteLength(text) <= MAX_NOTE_BYTES, "Note exceeds the byte limit"),
      })).min(1).max(MAX_IMPORT_BATCH_FILES),
    }).refine((value) => value.documents.every(({ name }) => isNotePath(value.format, name)), "Invalid note path or file type"));
    if (input.projectId === null) return c.json(await ws.memory.importDocuments(null, input.format, input.source, input.documents, c.get("actor")));
    const project = ws.projects.get(input.projectId);
    if (!project) throw new HttpError(404, "not_found", "Unknown project");
    if (project.memoryOptOut) throw new HttpError(409, "opted_out", "Memory is disabled for this project");
    return c.json(await ws.memory.importDocuments(project, input.format, input.source, input.documents, c.get("actor")));
  });
  api.post("/memory/import", async (c) => {
    const { projectId, path: p } = await body(c, z.object({ projectId: z.string().uuid(), path: z.string().min(1).max(4096) }));
    const project = ws.projects.get(projectId);
    if (!project) throw new HttpError(404, "not_found", "Unknown project");
    if (project.memoryOptOut) throw new HttpError(409, "opted_out", "Memory is disabled for this project");
    const dir = await resolveExistingInside([...ws.cfg().workspaceRoots, path.join(ws.paths.home, "notes"), path.join(ws.paths.home, "Documents")], p);
    if (!dir) throw new HttpError(400, "outside_roots", "Import path must be inside a workspace root, ~/notes or ~/Documents");
    return c.json(await ws.memory.importMarkdown(project, dir, c.get("actor")));
  });

  // ---------- services ----------
  api.get("/services", async (c) => c.json({ services: await ws.services.list(), helper: await ws.helper.available() }));
  api.post("/services/:id", async (c) => {
    requireElevation(ws, c);
    const id = param(c, "id");
    const { action } = await body(c, ServiceActionInput);
    try {
      await ws.services.act(id, action);
      ws.journal.audit(c.get("actor"), `service.${action}`, id, "ok");
    } catch (e) {
      ws.journal.audit(c.get("actor"), `service.${action}`, id, "error", (e as Error).message);
      throw e;
    }
    ws.journal.record("service", `${action} ${id}`, { actor: c.get("actor") });
    return c.json({ ok: true });
  });
  api.get("/services/:id/logs", async (c) => c.json({ logs: await ws.services.logs(param(c, "id"), Number(c.req.query("lines") ?? 200)) }));

  // ---------- previews ----------
  api.get("/previews", async (c) => c.json(await ws.previews.list()));
  api.post("/previews/:port", async (c) => {
    requireElevation(ws, c);
    const { shared } = await body(c, z.object({ shared: z.boolean() }));
    await ws.previews.share(Number(param(c, "port", z.string().regex(/^\d{2,5}$/))), shared, c.get("actor"));
    return c.json(await ws.previews.list());
  });

  // ---------- backups ----------
  api.get("/backups", async (c) => {
    const dests = await Promise.all(
      ws.cfg().backup.destinations.map(async (d) => ({ ...d, hasPassword: await ws.backups.hasPassword(d.id), running: ws.backups.isRunning(d.id), lastSuccess: ws.backups.lastSuccess(d.id) })),
    );
    return c.json({ destinations: dests, runs: ws.backups.runs(50), restic: await ws.backups.resticVersion(), settings: { includeProjects: ws.cfg().backup.includeProjects, includeAgentContexts: ws.cfg().backup.includeAgentContexts, extraPaths: ws.cfg().backup.extraPaths, excludes: ws.cfg().backup.excludes } });
  });
  api.put("/backups/destinations", async (c) => {
    requireElevation(ws, c);
    const { secrets, ...dest } = await body(c, DestinationInput);
    const err = validateRepository(dest);
    if (err) throw new HttpError(400, "invalid_repository", err);
    await ws.backups.writeSecrets(dest.id, secrets);
    await ws.config.update((cfg) => {
      cfg.backup.destinations = [...cfg.backup.destinations.filter((d) => d.id !== dest.id), dest];
    });
    const timer = await ws.helper.call(dest.enabled ? ["backup-timer", "install", dest.id, dest.schedule] : ["backup-timer", "remove", dest.id]).catch((e: Error) => ({ code: 1, stderr: e.message, stdout: "", timedOut: false }));
    ws.journal.audit(c.get("actor"), "backup.destination.save", dest.id, "ok", timer.code === 0 ? "timer updated" : `timer not updated: ${timer.stderr.trim()}`);
    return c.json({ ok: true, timer: timer.code === 0 ? "updated" : `not updated: ${timer.stderr.trim()}` });
  });
  api.delete("/backups/destinations/:id", async (c) => {
    requireElevation(ws, c);
    const id = param(c, "id");
    await ws.config.update((cfg) => {
      cfg.backup.destinations = cfg.backup.destinations.filter((d) => d.id !== id);
    });
    await ws.helper.call(["backup-timer", "remove", id]).catch(() => {});
    ws.journal.audit(c.get("actor"), "backup.destination.remove", id, "ok", "repository contents are not deleted");
    return c.json({ ok: true, repositoryDeleted: false });
  });
  api.post("/backups/:id/init", async (c) => c.json({ result: await ws.backups.init(param(c, "id")) }));
  api.post("/backups/:id/run", (c) => {
    const id = param(c, "id");
    if (!ws.cfg().backup.destinations.some((d) => d.id === id)) throw new HttpError(404, "not_found", "Unknown backup destination");
    if (ws.backups.isRunning(id)) throw new HttpError(409, "running", "A backup is already running for this destination");
    void ws.backups.backup(id, c.get("actor")).then(() => hub.kick()).catch(() => hub.kick());
    return c.json({ started: true }, 202);
  });
  api.post("/backups/:id/check", async (c) => c.json({ run: await ws.backups.check(param(c, "id"), c.get("actor")) }));
  api.get("/backups/:id/snapshots", async (c) => c.json({ snapshots: await ws.backups.snapshots(param(c, "id")) }));
  api.post("/backups/:id/restore", async (c) => {
    requireElevation(ws, c);
    const { snapshot, target, verify } = await body(c, z.object({ snapshot: z.string().max(64), target: z.string().max(4096), verify: z.boolean().default(true) }));
    const t = resolveInside([ws.paths.home], target);
    const parent = t && await resolveExistingInside([ws.paths.home], path.dirname(t));
    if (!t || !parent) throw new HttpError(400, "outside_home", "Restore target must be a new directory with an existing parent inside the home directory");
    return c.json({ run: await ws.backups.restore(param(c, "id", SafeId), snapshot, path.join(parent, path.basename(t)), c.get("actor"), verify) });
  });

  // ---------- MCP ----------
  api.get("/mcp", async (c) => c.json({ integrations: await ws.mcp.list(), catalogSize: MCP_CATALOG.length }));
  api.get("/mcp/servers", async (c) => c.json({ servers: await ws.mcp.servers({ refresh: c.req.query("refresh") === "1" }) }));
  api.post("/mcp/servers", async (c) => {
    requireElevation(ws, c);
    const input = await body(c, CustomMcpBody);
    const r = await ws.mcp.addCustom(input);
    ws.journal.audit(c.get("actor"), "mcp.add", input.name, "ok", JSON.stringify({ transport: input.transport, agents: input.agents, env: Object.keys(input.env), headers: Object.keys(input.headers), result: r }));
    return c.json({ result: r });
  });
  api.post("/mcp/servers/:name/codex-login", async (c) => {
    requireElevation(ws, c);
    return c.json(await ws.mcp.startCodexLogin(param(c, "name", McpName)));
  });
  api.post("/mcp/servers/:name/codex-login/complete", async (c) => {
    requireElevation(ws, c);
    const name = param(c, "name", McpName);
    const { callbackUrl } = await body(c, z.object({ callbackUrl: z.string().max(8000).regex(/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/[^\s]*$/, "paste the full address that starts with http://127.0.0.1 or http://localhost") }));
    const r = await ws.mcp.completeCodexLogin(name, callbackUrl);
    ws.journal.audit(c.get("actor"), "mcp.login", name, r.ok ? "ok" : "error", r.message);
    return c.json(r);
  });
  api.delete("/mcp/servers/:name/codex-login", (c) => {
    ws.mcp.cancelCodexLogin(param(c, "name", McpName));
    return c.json({ ok: true });
  });
  api.delete("/mcp/servers/:name", async (c) => {
    requireElevation(ws, c);
    const name = param(c, "name", McpName);
    const r = await ws.mcp.removeCustom(name);
    ws.journal.audit(c.get("actor"), "mcp.remove", name, "ok", JSON.stringify(r));
    return c.json({ result: r });
  });
  api.post("/mcp/:id/:action", async (c) => {
    requireElevation(ws, c);
    const id = param(c, "id");
    const action = param(c, "action", z.enum(["enable", "disable"]));
    const r = action === "enable" ? await ws.mcp.enable(id) : await ws.mcp.disable(id);
    ws.journal.audit(c.get("actor"), `mcp.${action}`, id, "ok", JSON.stringify(r));
    return c.json({ result: r });
  });

  // ---------- activity / notifications / audit ----------
  api.get("/activity", (c) => c.json({ events: ws.journal.activity(Math.min(Number(c.req.query("limit") ?? 100), 500), c.req.query("before") ? Number(c.req.query("before")) : undefined, c.req.query("kind") || undefined) }));
  api.get("/notifications", (c) => c.json({ notifications: ws.journal.notifications(100), unread: ws.journal.unreadCount() }));
  api.post("/notifications/read", async (c) => {
    const { id } = await body(c, z.object({ id: z.number().int().optional() }));
    ws.journal.markRead(id);
    hub.kick();
    return c.json({ ok: true });
  });
  api.get("/audit", (c) => {
    requireElevation(ws, c);
    return c.json({ entries: ws.journal.auditLog(500) });
  });

  // ---------- settings & updates ----------
  api.get("/settings", async (c) => {
    const cfg = ws.cfg();
    return c.json({ config: cfg, release: await ws.release(), paths: { config: ws.paths.configFile, state: ws.paths.stateDir, logs: ws.paths.logDir } });
  });
  api.patch("/settings", async (c) => {
    requireElevation(ws, c);
    const patch = await body(c, SettingsPatch);
    const next = await ws.config.update((cfg) => {
      for (const [k, v] of Object.entries(patch)) {
        const key = k as keyof typeof cfg;
        (cfg as Record<string, unknown>)[key] = Array.isArray(v) ? v : { ...(cfg[key] as object), ...(v as object) };
      }
      return ConfigSchema.parse(cfg);
    });
    ws.journal.setMuted(next.notifications.muted);
    ws.journal.audit(c.get("actor"), "settings.update", Object.keys(patch).join(","), "ok");
    if (patch.memory || patch.workspaceRoots) await ws.memory.syncProjects().catch(() => {});
    return c.json({ config: next });
  });
  api.get("/update", async (c) => c.json(await ws.checkUpdate()));
  api.get("/license", async (c) => c.text(await readFile(new URL("../../../LICENSE", import.meta.url), "utf8")));

  // ---------- agent hooks (local socket only) ----------
  api.post("/internal/hook", async (c) => {
    if (c.env.transport !== "unix") throw new HttpError(404, "not_found", "Not found");
    const e = await body(c, HookEvent);
    ws.sessions.recordAgentEvent(e);
    hub.kick();
    return c.json({ ok: true });
  });

  app.route("/api/v1", api);
  app.all("/api/*", () => {
    throw new HttpError(404, "not_found", "Unknown API endpoint");
  });
  return app;
}
