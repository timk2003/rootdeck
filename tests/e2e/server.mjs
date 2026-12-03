import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { startDaemon } from "../../packages/daemon/src/server.ts";
import { Workstation } from "../../packages/core/src/index.ts";

const directory = await mkdtemp("/tmp/rd-e2e-");
const workspace = path.join(directory, "workspace");
await mkdir(workspace, { mode: 0o700 });
Object.assign(process.env, {
  ROOTDECK_HOME: directory,
  ROOTDECK_STATE_DIR: path.join(directory, "state"),
  ROOTDECK_CONFIG: path.join(directory, "config.json"),
  ROOTDECK_SOCKET: path.join(directory, "cli.sock"),
  TMUX_TMPDIR: directory,
});
await writeFile(process.env.ROOTDECK_CONFIG, JSON.stringify({
  home: directory,
  workspaceRoots: [workspace],
  daemon: { port: 17600 },
  memory: { enabled: false },
}), { mode: 0o600 });
const work = await Workstation.open();
await work.auth.setPassword("rootdeck-local-browser-test");
work.close();
const daemon = await startDaemon({ dashboardDir: "apps/dashboard/out" });
async function stop() {
  spawnSync("tmux", ["kill-server"]);
  daemon.tcp.closeAllConnections();
  await daemon.stop();
  await rm(directory, { recursive: true, force: true });
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
