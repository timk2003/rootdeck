import { execFile, spawn } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  input?: string;
  maxBuffer?: number;
}

/**
 * Run a binary WITHOUT a shell. Arguments are passed as an array so user
 * supplied values can never be interpreted as shell syntax. This is the only
 * process-execution primitive the daemon uses.
 */
export function run(file: string, args: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args as string[],
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 15_000,
        env: opts.env ?? process.env,
        maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
        encoding: "utf8",
        shell: false,
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        let code = 0;
        if (e) code = typeof e.code === "number" ? e.code : e.code === "ENOENT" ? 127 : 1;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? (e?.message ?? ""), timedOut: Boolean(e?.killed) });
      },
    );
    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    }
  });
}

/** Like run() but throws on non-zero exit. */
export async function runOk(file: string, args: readonly string[], opts: ExecOptions = {}): Promise<string> {
  const r = await run(file, args, opts);
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n");
    throw new CommandError(`${file} ${args[0] ?? ""} failed (exit ${r.code}): ${msg}`, r);
  }
  return r.stdout;
}

export class CommandError extends Error {
  public result: ExecResult;
  constructor(
    message: string,
    result: ExecResult,
  ) {
    super(message);
    this.result = result;
  }
}

/** Long-running command with streamed output lines (used by backups). */
export function runStreaming(
  file: string,
  args: readonly string[],
  onLine: (line: string, stream: "stdout" | "stderr") => void,
  opts: ExecOptions = {},
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(file, args as string[], { cwd: opts.cwd, env: opts.env ?? process.env, shell: false, timeout: opts.timeoutMs });
    const pump = (stream: "stdout" | "stderr") => {
      let buf = "";
      return (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          onLine(buf.slice(0, i), stream);
          buf = buf.slice(i + 1);
        }
      };
    };
    child.stdout.on("data", pump("stdout"));
    child.stderr.on("data", pump("stderr"));
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
    if (opts.input !== undefined) child.stdin.end(opts.input);
  });
}

const whichCache = new Map<string, string | null>();
/** Locate a binary on PATH plus well-known per-user install locations. */
export async function which(bin: string, extraDirs: string[] = []): Promise<string | null> {
  const key = bin + "\0" + extraDirs.join(":");
  if (whichCache.has(key)) return whichCache.get(key)!;
  const { access, constants } = await import("node:fs/promises");
  const path = await import("node:path");
  const dirs = [...extraDirs, ...(process.env.PATH ?? "").split(":")].filter(Boolean);
  for (const d of dirs) {
    const p = path.join(d, bin);
    try {
      await access(p, constants.X_OK);
      whichCache.set(key, p);
      return p;
    } catch {
      /* next */
    }
  }
  whichCache.set(key, null);
  return null;
}
export function clearWhichCache() {
  whichCache.clear();
}
