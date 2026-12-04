import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { startDaemon } from "../../packages/daemon/src/server.ts";
import { Workstation } from "../../packages/core/src/index.ts";

const directory = await mkdtemp("/tmp/rd-e2e-");
const workspace = path.join(directory, "workspace");
await mkdir(workspace, { mode: 0o700 });
const bin = path.join(directory, "bin");
await mkdir(bin, { mode: 0o700 });
for (const command of ["tmux", "git", "restic"]) {
  const resolved = spawnSync("which", [command], { encoding: "utf8" }).stdout.trim();
  if (resolved) await symlink(resolved, path.join(bin, command));
}
Object.assign(process.env, {
  ROOTDECK_HOME: directory,
  ROOTDECK_STATE_DIR: path.join(directory, "state"),
  ROOTDECK_CONFIG: path.join(directory, "config.json"),
  ROOTDECK_SOCKET: path.join(directory, "cli.sock"),
  TMUX_TMPDIR: directory,
  CODEX_HOME: path.join(directory, ".codex"),
  CLAUDE_CONFIG_DIR: path.join(directory, ".claude"),
  PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
});
// A local stand-in for the Hindsight boundary. No provider accounts or keys are used.
const hindsight = createServer(async (request, response) => {
  if (request.method === "GET" && ["/health/ready", "/version"].includes(request.url)) {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "test" }));
    return;
  }
  if (request.method !== "POST" || !/^\/v1\/default\/banks\/[^/]+\/memories$/.test(request.url)) {
    response.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const chunk of request) body += chunk;
  const { items, async: queued } = JSON.parse(body);
  const note = items?.[0];
  const bank = decodeURIComponent(request.url.split("/")[4]);
  const general = bank === "rootdeck::general";
  const expected = general
    ? { "Shared Vault/Research/Notes.md": "# Research", "Shared Vault/References/Notes.md": "# References" }
    : { "Test Vault/Work/Überblick.md": "# Overview\n\nKeep the review notes here." };
  const accepted = queued && note?.metadata?.source in expected &&
    note.content === expected[note.metadata.source] &&
    /^browser-import:obsidian:[a-f0-9]{64}$/.test(note.document_id);
  response.writeHead(accepted ? 200 : 400, { "content-type": "application/json" }).end(JSON.stringify({ queued: accepted }));
});
await new Promise((resolve) => hindsight.listen(0, "127.0.0.1", resolve));
await writeFile(process.env.ROOTDECK_CONFIG, JSON.stringify({
  home: directory,
  workspaceRoots: [workspace],
  daemon: { port: 17600 },
  memory: { enabled: true, apiUrl: `http://127.0.0.1:${hindsight.address().port}` },
}), { mode: 0o600 });
const work = await Workstation.open();
await mkdir(work.paths.secretsDir, { mode: 0o700, recursive: true });
await writeFile(path.join(work.paths.secretsDir, "memory.env"),
  "HINDSIGHT_API_LLM_PROVIDER=ollama\nHINDSIGHT_API_LLM_BASE_URL=http://127.0.0.1:11434\n", { mode: 0o600 });
await work.auth.setPassword("rootdeck-local-browser-test");
work.close();
const daemon = await startDaemon({ dashboardDir: "apps/dashboard/out" });
async function stop() {
  spawnSync("tmux", ["kill-server"]);
  hindsight.closeAllConnections();
  hindsight.close();
  daemon.tcp.closeAllConnections();
  await daemon.stop();
  await rm(directory, { recursive: true, force: true });
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
