import { mkdtemp, mkdir, writeFile, realpath } from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startDaemon, type RunningDaemon } from "../src/server.ts";

let d: RunningDaemon;
let base: string;
let dashboard: string;
const PW = "a very long test password";
const INLINE = "self.__boot=1";

beforeAll(async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "rd-daemon-")));
  const ws = path.join(dir, "workspace");
  await mkdir(ws);
  await writeFile(path.join(dir, "config.json"), JSON.stringify({ home: dir, workspaceRoots: [ws] }));
  dashboard = path.join(dir, "dashboard");
  await mkdir(dashboard);
  await writeFile(path.join(dashboard, "index.html"), `<!doctype html><html><body>hi<script>${INLINE}</script><script src="/a.js"></script></body></html>`);
  process.env.ROOTDECK_CONFIG = path.join(dir, "config.json");
  process.env.ROOTDECK_STATE_DIR = path.join(dir, "state");
  process.env.ROOTDECK_SOCKET = path.join(dir, "rd.sock");
  process.env.ROOTDECK_APP_DIR = path.join(dir, "app");
  process.env.HOME = dir;
  d = await startDaemon({ port: 0, dashboardDir: dashboard, quiet: true });
  base = `http://127.0.0.1:${d.port}`;
  await d.ws.auth.setPassword(PW);
});

afterAll(async () => {
  await d?.stop();
});

async function login(): Promise<{ cookie: string; csrf: string }> {
  const r = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ password: PW }) });
  expect(r.status).toBe(200);
  const cookie = r.headers.get("set-cookie")!.split(";")[0]!;
  return { cookie, csrf: ((await r.json()) as { csrf: string }).csrf };
}

function viaSocket(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: process.env.ROOTDECK_SOCKET, path: p, method, headers: { "content-type": "application/json" } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: data ? JSON.parse(data) : null }));
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

describe("authentication boundary", () => {
  it("serves health without auth but nothing else", async () => {
    expect((await fetch(`${base}/api/v1/health`)).status).toBe(200);
    for (const p of ["/api/v1/overview", "/api/v1/sessions", "/api/v1/settings", "/api/v1/events", "/api/v1/audit"]) {
      const r = await fetch(base + p);
      expect(r.status, p).toBe(401);
    }
  });

  it("rejects wrong passwords and issues HttpOnly SameSite=Strict cookies", async () => {
    const bad = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ password: "nope" }) });
    expect(bad.status).toBe(401);
    const r = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ password: PW }) });
    const sc = r.headers.get("set-cookie")!;
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/SameSite=Strict/i);
  });

  it("requires CSRF token and same origin for mutations", async () => {
    const { cookie, csrf } = await login();
    const body = JSON.stringify({ text: "x" });
    const h = { "content-type": "application/json", cookie };
    expect((await fetch(`${base}/api/v1/memory/preferences`, { method: "PUT", headers: { ...h, origin: base }, body })).status).toBe(403); // no token
    expect((await fetch(`${base}/api/v1/memory/preferences`, { method: "PUT", headers: { ...h, origin: "https://evil.example", "x-csrf-token": csrf }, body })).status).toBe(403);
    const ok = await fetch(`${base}/api/v1/memory/preferences`, { method: "PUT", headers: { ...h, origin: base, "x-csrf-token": csrf }, body });
    expect(ok.status).toBe(200);
  });

  it("validates input and returns structured errors", async () => {
    const { cookie, csrf } = await login();
    const r = await fetch(`${base}/api/v1/projects/register`, { method: "POST", headers: { "content-type": "application/json", cookie, origin: base, "x-csrf-token": csrf }, body: JSON.stringify({ path: "/etc" }) });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { message: string } }).error.message).toMatch(/workspace root/);
    const z = await fetch(`${base}/api/v1/sessions`, { method: "POST", headers: { "content-type": "application/json", cookie, origin: base, "x-csrf-token": csrf }, body: JSON.stringify({ agent: "rm -rf" }) });
    expect(z.status).toBe(400);
  });

  it("logout revokes the session", async () => {
    const { cookie, csrf } = await login();
    await fetch(`${base}/api/v1/auth/logout`, { method: "POST", headers: { cookie, origin: base, "x-csrf-token": csrf } });
    expect((await fetch(`${base}/api/v1/overview`, { headers: { cookie } })).status).toBe(401);
  });
});

describe("local socket", () => {
  it("accepts agent hook events only on the Unix socket", async () => {
    const r = await viaSocket("POST", "/api/v1/internal/hook", { agent: "claude-code", event: "Stop", cwd: "/tmp" });
    expect(r.status).toBe(200);
    const { cookie, csrf } = await login();
    const tcp = await fetch(`${base}/api/v1/internal/hook`, { method: "POST", headers: { "content-type": "application/json", cookie, origin: base, "x-csrf-token": csrf }, body: JSON.stringify({ agent: "claude-code", event: "Stop" }) });
    expect(tcp.status).toBe(404);
  });
  it("serves the CLI without a browser session", async () => {
    const r = await viaSocket("GET", "/api/v1/settings");
    expect(r.status).toBe(200);
    expect(r.json.config.workspaceRoots).toHaveLength(1);
  });
});

describe("browser terminal upgrade", () => {
  const tryWs = (url: string, headers: Record<string, string>) =>
    new Promise<number>((resolve) => {
      const w = new WebSocket(url, { headers });
      w.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      w.on("open", () => {
        w.close();
        resolve(101);
      });
      w.on("error", () => resolve(-1));
    });
  it("refuses wrong origin, missing cookie and missing ticket", async () => {
    const { cookie } = await login();
    const url = `ws://127.0.0.1:${d.port}/api/v1/terminal/ws?session=x&ticket=y`;
    expect(await tryWs(url, { origin: "https://evil.example", cookie })).toBe(403);
    expect(await tryWs(url, { origin: base })).toBe(401);
    expect(await tryWs(url, { origin: base, cookie })).toBe(401);
  });
});

describe("dashboard hosting", () => {
  it("sets a CSP with hashes for inline scripts and blocks traversal", async () => {
    const r = await fetch(`${base}/`);
    expect(r.status).toBe(200);
    const csp = r.headers.get("content-security-policy")!;
    const h = createHash("sha256").update(INLINE).digest("base64");
    expect(csp).toContain(`'sha256-${h}'`);
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain("frame-ancestors 'none'");
    for (const p of ["/../config.json", "/%2e%2e/config.json", "/..%2fconfig.json"]) {
      const t = await fetch(base + p);
      expect(await t.text(), p).not.toContain("workspaceRoots");
    }
  });
});
