import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { BackupManager } from "../src/backup.ts";
import { Journal } from "../src/activity.ts";
import { openDb } from "../src/db.ts";
import { PrivilegedHelper } from "../src/privileged.ts";
import { ConfigSchema } from "@rootdeck/shared";

let hasRestic = false;
try { execFileSync("restic", ["version"], { stdio: "ignore" }); hasRestic = true; } catch { /* optional on developer machines */ }

it.skipIf(!hasRestic)("restores a real encrypted restic snapshot with an intact SQLite database", async () => {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "rd-restic-")));
  const project = path.join(temp, "workspace");
  const dbFile = path.join(temp, "rootdeck.db");
  const configFile = path.join(temp, "config.json");
  const db = openDb(dbFile);
  vi.stubEnv("ROOTDECK_CONFIG", configFile);
  try {
    await mkdir(project);
    await writeFile(path.join(project, "tracked.txt"), "restored from restic");
    await writeFile(path.join(project, ".env.local"), "TOKEN=do-not-back-up");
    const config = ConfigSchema.parse({
      workspaceRoots: [project], memory: { enabled: false },
      backup: { destinations: [{ id: "local", name: "Local", kind: "local", repository: path.join(temp, "repo") }] },
    });
    await writeFile(configFile, JSON.stringify(config));
    const backup = new BackupManager(db, {
      cfg: () => config, secretsDir: path.join(temp, "secrets"), stateDir: temp, home: temp, dbFile,
      helper: new PrivilegedHelper(temp), journal: new Journal(db),
    });
    await backup.writeSecrets("local", { RESTIC_PASSWORD: "rootdeck-test-repo-only" });
    expect(await backup.init("local")).toBe("created");
    expect(await backup.backup("local", "test")).toMatchObject({ status: "succeeded" });
    expect(await backup.check("local", "test")).toMatchObject({ status: "succeeded" });
    const target = path.join(temp, "restored");
    expect(await backup.restore("local", "latest", target, "test")).toMatchObject({ status: "succeeded" });
    expect(await readFile(path.join(target, project, "tracked.txt"), "utf8")).toBe("restored from restic");
    await expect(readFile(path.join(target, project, ".env.local"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    vi.unstubAllEnvs();
    db.close();
    await rm(temp, { recursive: true, force: true });
  }
});
