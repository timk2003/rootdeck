/**
 * Local development entry point: runs the daemon against a throw-away state
 * directory in ./.dev instead of the system paths.
 *   pnpm dev:daemon            # API on http://127.0.0.1:7600
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");
const dev = path.join(root, ".dev");
mkdirSync(path.join(dev, "state"), { recursive: true });
process.env.ROOTDECK_CONFIG ??= path.join(dev, "config.json");
process.env.ROOTDECK_STATE_DIR ??= path.join(dev, "state");
process.env.ROOTDECK_SOCKET ??= path.join(dev, "rootdeck.sock");
process.env.ROOTDECK_LOG_DIR ??= path.join(dev, "log");
process.env.ROOTDECK_APP_DIR ??= path.join(dev, "app");
process.env.ROOTDECK_DASHBOARD_DIR ??= path.join(root, "apps/dashboard/out");
if (!existsSync(process.env.ROOTDECK_CONFIG)) {
  const home = os.homedir();
  writeFileSync(
    process.env.ROOTDECK_CONFIG,
    JSON.stringify({ user: os.userInfo().username.replace(/[^a-z0-9_-]/g, "") || "dev", home, workspaceRoots: [path.join(home, "workspace")] }, null, 2),
  );
}
await import("./main.ts");
