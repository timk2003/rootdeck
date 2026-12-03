import { chmod, lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { getRequestListener } from "@hono/node-server";
import { VERSION, Workstation } from "@rootdeck/core";
import { buildApi } from "./api.ts";
import { Hub } from "./hub.ts";
import { StaticSite } from "./static.ts";
import { TerminalServer } from "./terminal.ts";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

async function socketInUse(p: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(p);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

/** Ingest agent hook events that were spooled while the daemon was down. */
async function drainSpool(ws: Workstation) {
  const files = (await readdir(ws.paths.spoolDir).catch(() => [] as string[])).filter((f) => f.endsWith(".jsonl"));
  for (const f of files) {
    const src = path.join(ws.paths.spoolDir, f);
    const tmp = src + ".processing";
    try {
      await rename(src, tmp);
    } catch {
      continue;
    }
    for (const line of (await readFile(tmp, "utf8").catch(() => "")).split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (typeof e.agent === "string" && typeof e.event === "string" && /^[A-Za-z]{1,40}$/.test(e.event)) ws.sessions.recordAgentEvent(e);
      } catch {
        /* skip corrupt line */
      }
    }
    await rm(tmp, { force: true });
  }
}

export interface RunningDaemon {
  ws: Workstation;
  tcp: Server;
  unix: Server | null;
  port: number;
  stop(): Promise<void>;
}

export async function startDaemon(opts: { port?: number; listen?: string; withSocket?: boolean; dashboardDir?: string; quiet?: boolean } = {}): Promise<RunningDaemon> {
  const ws = await Workstation.open();
  const cfg = ws.cfg();
  const listen = opts.listen ?? cfg.daemon.listen;
  if (!LOOPBACK.has(listen) && process.env.ROOTDECK_ALLOW_NON_LOOPBACK !== "1") {
    throw new Error(`Refusing to listen on ${listen}: the dashboard is private by default and is published through Tailscale Serve. Set ROOTDECK_ALLOW_NON_LOOPBACK=1 to override.`);
  }
  await mkdir(ws.paths.spoolDir, { recursive: true, mode: 0o700 });
  await mkdir(ws.paths.statuslineDir, { recursive: true, mode: 0o700 });
  await mkdir(ws.paths.secretsDir, { recursive: true, mode: 0o700 });

  const hub = new Hub(ws);
  const app = buildApi(ws, hub);
  const site = new StaticSite(path.resolve(opts.dashboardDir ?? process.env.ROOTDECK_DASHBOARD_DIR ?? path.join(ws.paths.appDir, "dashboard")));
  app.get("*", async (c) => (await site.serve(c)) ?? c.text("Dashboard not built. Run `pnpm --filter @rootdeck/dashboard build`.", 404));

  const terminals = new TerminalServer(ws);
  const tcpListener = getRequestListener((req, env) => app.fetch(req, { ...env, transport: "tcp" }));
  const unixListener = getRequestListener((req, env) => app.fetch(req, { ...env, transport: "unix" }));

  const tcp = createServer(tcpListener);
  tcp.headersTimeout = 20_000;
  tcp.requestTimeout = 120_000;
  tcp.on("upgrade", (req, socket, head) => void terminals.handleUpgrade(req, socket, head).catch(() => socket.destroy()));
  const port = await new Promise<number>((resolve, reject) => {
    tcp.once("error", reject);
    tcp.listen(opts.port ?? cfg.daemon.port, listen, () => {
      const a = tcp.address();
      resolve(typeof a === "object" && a ? a.port : 0);
    });
  });

  let unix: Server | null = null;
  if (opts.withSocket !== false) {
    const sock = ws.paths.socket;
    await mkdir(path.dirname(sock), { recursive: true });
    const st = await lstat(sock).catch(() => null);
    if (st) {
      if (!st.isSocket()) throw new Error(`${sock} exists and is not a socket`);
      if (await socketInUse(sock)) throw new Error(`another daemon is already listening on ${sock}`);
      await rm(sock);
    }
    unix = createServer(unixListener);
    await new Promise<void>((resolve, reject) => {
      unix!.once("error", reject);
      // Created with a restrictive umask so there is no window with a world-accessible socket.
      const old = process.umask(0o177);
      unix!.listen(sock, () => {
        process.umask(old);
        resolve();
      });
    });
    await chmod(sock, 0o600);
  }

  ws.db.prepare("UPDATE backup_runs SET status = 'failed', error = 'Interrupted by daemon restart', finished_at = ? WHERE status = 'running'").run(new Date().toISOString());
  ws.system.start();
  ws.usage.start(60_000);
  hub.start();
  await drainSpool(ws);
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => Promise<unknown> | unknown) => {
    const t = setInterval(() => void Promise.resolve(fn()).catch((e) => console.error("[daemon]", e)), ms);
    t.unref();
    timers.push(t);
  };
  every(30_000, () => drainSpool(ws));
  every(24 * 3600_000, () => ws.journal.prune(90));
  every(12 * 3600_000, () => ws.checkUpdate());
  // Codex reports its limits without using quota, so keep them fresh in the background.
  every(10 * 60_000, () => ws.refreshLimits("codex"));
  setTimeout(() => void ws.refreshLimits("codex").catch(() => {}), 20_000).unref();
  void ws.projects.discover().catch(() => {}).then(() => ws.memory.syncProjects()).catch(() => {});

  ws.journal.record("system", `Daemon ${VERSION} started`, { detail: `listening on ${listen}:${port}` });
  if (!opts.quiet) console.log(`[rootdeck] daemon ${VERSION} listening on http://${listen}:${port}${unix ? ` and ${ws.paths.socket}` : ""}`);

  return {
    ws,
    tcp,
    unix,
    port,
    async stop() {
      for (const t of timers) clearInterval(t);
      hub.stop();
      terminals.closeAll();
      await new Promise<void>((r) => tcp.close(() => r()));
      tcp.closeAllConnections();
      if (unix) {
        await new Promise<void>((r) => unix!.close(() => r()));
        await rm(ws.paths.socket, { force: true });
      }
      ws.close();
    },
  };
}
