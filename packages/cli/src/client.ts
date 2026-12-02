import { request } from "node:http";

export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, DAEMON_UNAVAILABLE: 3, UNHEALTHY: 4, CANCELLED: 5 } as const;

export class DaemonUnavailable extends Error {
  public socket: string;
  constructor(socket: string, cause: string) {
    super(`The workstation daemon is not reachable at ${socket} (${cause}). Check: systemctl status rootdeck`);
    this.socket = socket;
  }
}

export class ApiCallError extends Error {
  public status: number;
  public code: string;
  constructor(
    status: number,
    code: string,
    message: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function socketPath(): string {
  return process.env.ROOTDECK_SOCKET ?? "/run/rootdeck/rootdeck.sock";
}

/** JSON request to the daemon over its Unix socket (no network, no browser session). */
export function call<T = any>(method: string, path: string, body?: unknown, timeoutMs = 120_000): Promise<T> {
  const sock = socketPath();
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      { socketPath: sock, path: `/api/v1${path}`, method, headers: { "content-type": "application/json", ...(payload ? { "content-length": Buffer.byteLength(payload) } : {}) }, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const ct = String(res.headers["content-type"] ?? "");
          let data: any = text;
          if (ct.includes("json") && text) {
            try {
              data = JSON.parse(text);
            } catch {
              /* keep text */
            }
          }
          if ((res.statusCode ?? 500) >= 400) {
            const e = data?.error;
            reject(new ApiCallError(res.statusCode ?? 500, e?.code ?? "error", e?.message ?? (text || `HTTP ${res.statusCode}`)));
          } else resolve(data as T);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e: NodeJS.ErrnoException) => {
      if (["ENOENT", "ECONNREFUSED", "EACCES"].includes(e.code ?? "")) reject(new DaemonUnavailable(sock, e.code === "EACCES" ? "permission denied" : e.code!.toLowerCase()));
      else reject(e);
    });
    if (payload) req.write(payload);
    req.end();
  });
}
