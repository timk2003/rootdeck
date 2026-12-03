import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import path from "node:path";
import { run, type ExecResult } from "./exec.ts";

/**
 * The daemon never runs as root. The few operations that need root go through
 * a single root-owned helper script with a fixed command allowlist, invoked via
 * `sudo -n` (the installer adds one sudoers rule for exactly this file).
 * Every argument is validated again inside the helper.
 */
export type HelperCommand =
  | ["service", "start" | "stop" | "restart" | "status", string]
  | ["pg-dump"]
  | ["backup-timer", "install" | "remove", string, string?]
  | ["serve-status"]
  | ["logs", string, string]
  | ["preview", "on" | "off", string]
  | ["firewall-status"]
  | ["apply-update", string];

export class PrivilegedHelper {
  private appDir: string;
  constructor(appDir: string) {
    this.appDir = appDir;
  }

  get path() {
    return path.join(this.appDir, "libexec", "rootdeck-helper");
  }

  async call(cmd: HelperCommand, timeoutMs = 60_000): Promise<ExecResult> {
    const args: string[] = (cmd as readonly (string | undefined)[]).filter((x): x is string => typeof x === "string");
    for (const a of args) if (!/^[A-Za-z0-9@._:\/*, -]{1,200}$/.test(a)) throw new Error(`refusing helper argument: ${a}`);
    return run("sudo", ["-n", this.path, ...args], { timeoutMs });
  }

  async dumpMemory(target: string): Promise<boolean> {
    const file = await open(target, "wx", 0o600);
    try {
      return await new Promise<boolean>((resolve) => {
        const child = spawn("sudo", ["-n", this.path, "pg-dump"], {
          stdio: ["ignore", file.fd, "ignore"],
          timeout: 30 * 60_000,
        });
        child.once("error", () => resolve(false));
        child.once("close", (code) => resolve(code === 0));
      });
    } finally {
      await file.close();
    }
  }

  async available(): Promise<boolean> {
    const r = await run("sudo", ["-n", "-l", this.path], { timeoutMs: 5000 });
    return r.code === 0;
  }
}
