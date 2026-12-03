import { run, runOk } from "./exec.ts";

export interface TmuxPane {
  session: string;
  sessionId: string;
  created: number; // unix seconds
  attached: number;
  activity: number; // unix seconds of last activity
  windowIndex: number;
  paneIndex: number;
  active: boolean;
  pid: number;
  command: string;
  path: string;
  dead: boolean;
  deadStatus: number | null;
  rdSessionId: string | null; // value of the @rootdeck_id session option
}

const SEP = "\x1f";
const FORMAT = [
  "#{session_name}",
  "#{session_id}",
  "#{session_created}",
  "#{session_attached}",
  "#{session_activity}",
  "#{window_index}",
  "#{pane_index}",
  "#{pane_active}",
  "#{pane_pid}",
  "#{pane_current_command}",
  "#{pane_current_path}",
  "#{pane_dead}",
  "#{pane_dead_status}",
  "#{@rootdeck_id}",
].join(SEP);

export function parsePanes(out: string): TmuxPane[] {
  return out
    .split("\n")
    .flatMap((line) => {
      // tmux 3.4 writes control bytes using vis(3). Newer builds can return the byte itself.
      const separator = line.includes(SEP) ? SEP : "\\037";
      const fields = line.split(separator);
      if (fields.length < FORMAT.split(SEP).length) return [];
      const f = [...fields.slice(0, 10), fields.slice(10, -3).join(separator), ...fields.slice(-3)];
      if (![2, 3, 4, 5, 6, 8].every((index) => /^\d+$/.test(f[index] ?? ""))) return [];
      return [{
        session: f[0]!,
        sessionId: f[1]!,
        created: Number(f[2]),
        attached: Number(f[3]),
        activity: Number(f[4]),
        windowIndex: Number(f[5]),
        paneIndex: Number(f[6]),
        active: f[7] === "1",
        pid: Number(f[8]),
        command: f[9] ?? "",
        path: f[10] ?? "",
        dead: f[11] === "1",
        deadStatus: f[12] ? Number(f[12]) : null,
        rdSessionId: f[13] ? f[13] : null,
      }];
    });
}

/** Thin wrapper over the tmux CLI. All arguments go through execFile (no shell). */
export class Tmux {
  private bin: string;
  constructor(bin = "tmux") {
    this.bin = bin;
  }

  async available(): Promise<boolean> {
    return (await run(this.bin, ["-V"], { timeoutMs: 3000 })).code === 0;
  }

  async version(): Promise<string | null> {
    const r = await run(this.bin, ["-V"], { timeoutMs: 3000 });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  async panes(): Promise<TmuxPane[]> {
    const r = await run(this.bin, ["list-panes", "-a", "-F", FORMAT], { timeoutMs: 5000 });
    // "no server running" is not an error for us: it simply means no sessions.
    if (r.code !== 0) return [];
    return parsePanes(r.stdout);
  }

  async hasSession(name: string): Promise<boolean> {
    return (await run(this.bin, ["has-session", "-t", `=${name}`], { timeoutMs: 3000 })).code === 0;
  }

  /**
   * Create a detached session running argv directly (tmux execs multiple
   * arguments without a shell). remain-on-exit keeps the pane so we can read
   * the exit status and show the final output.
   */
  async newSession(opts: { name: string; cwd: string; argv: string[]; env: Record<string, string>; rdId: string; cols?: number; rows?: number }) {
    const args = ["new-session", "-d", "-P", "-F", "#{session_id}", "-s", opts.name, "-c", opts.cwd, "-x", String(opts.cols ?? 200), "-y", String(opts.rows ?? 50)];
    for (const [k, v] of Object.entries(opts.env)) args.push("-e", `${k}=${v}`);
    // Set remain-on-exit before launching commands that can exit immediately.
    const sessionId = (await runOk(this.bin, [...args, "--", "sleep", "60"], { timeoutMs: 10_000 })).trim();
    try {
      await runOk(this.bin, ["set-option", "-t", sessionId, "@rootdeck_id", opts.rdId], { timeoutMs: 5000 });
      await runOk(this.bin, ["set-option", "-w", "-t", `${sessionId}:`, "remain-on-exit", "on"], { timeoutMs: 5000 });
      await runOk(this.bin, ["respawn-pane", "-k", "-t", `${sessionId}:`, "--", ...opts.argv], { timeoutMs: 5000 });
    } catch (error) {
      await this.kill(opts.name);
      throw error;
    }
  }

  async rename(oldName: string, newName: string) {
    await runOk(this.bin, ["rename-session", "-t", `=${oldName}`, newName], { timeoutMs: 5000 });
  }

  async kill(name: string) {
    await run(this.bin, ["kill-session", "-t", `=${name}`], { timeoutMs: 5000 });
  }

  /** Send an interrupt (C-c) to the active pane: the polite first step of stopping an agent. */
  async interrupt(name: string) {
    await run(this.bin, ["send-keys", "-t", `=${name}:`, "C-c"], { timeoutMs: 5000 });
  }

  /** Type literal text (-l: no key-name lookup) and optionally press Enter. */
  async sendText(name: string, text: string, enter: boolean) {
    if (text.length) await runOk(this.bin, ["send-keys", "-t", `=${name}:`, "-l", "--", text], { timeoutMs: 5000 });
    if (enter) await runOk(this.bin, ["send-keys", "-t", `=${name}:`, "Enter"], { timeoutMs: 5000 });
  }

  async capture(name: string, lines = 200): Promise<string> {
    const r = await run(this.bin, ["capture-pane", "-p", "-J", "-t", `=${name}:`, "-S", `-${Math.min(lines, 5000)}`], { timeoutMs: 5000 });
    return r.code === 0 ? r.stdout : "";
  }

  /** argv for attaching a client in a PTY (used by the browser terminal). */
  attachArgv(name: string): string[] {
    return [this.bin, "attach-session", "-t", `=${name}`];
  }
}
