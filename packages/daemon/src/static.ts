import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Context } from "hono";
import type { AppEnv } from "./security.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};

/** sha256 CSP sources for every inline <script> in an HTML document. */
export function inlineScriptHashes(html: string): string[] {
  const out = new Set<string>();
  const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const attrs = m[1] ?? "";
    if (/type=["']?application\/(ld\+)?json/i.test(attrs)) continue; // data blocks are not executed
    out.add(`'sha256-${createHash("sha256").update(m[2] ?? "", "utf8").digest("base64")}'`);
  }
  return [...out];
}

export function htmlCsp(hashes: string[]): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(" ")}`.trim(),
    // Tailwind/xterm set inline style attributes; no inline <script> is allowed without a hash.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

interface Cached {
  body: Buffer;
  type: string;
  csp: string | null;
  mtimeMs: number;
}

export class StaticSite {
  private cache = new Map<string, Cached>();

  private root: string;
  constructor(root: string) {
    this.root = root;
  }

  private async load(file: string): Promise<Cached | null> {
    const st = await stat(file).catch(() => null);
    if (!st || !st.isFile()) return null;
    const hit = this.cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit;
    const body = await readFile(file);
    const ext = path.extname(file);
    const type = TYPES[ext] ?? "application/octet-stream";
    const csp = ext === ".html" ? htmlCsp(inlineScriptHashes(body.toString("utf8"))) : null;
    const entry = { body, type, csp, mtimeMs: st.mtimeMs };
    if (body.length < 2_000_000) this.cache.set(file, entry);
    return entry;
  }

  /** Resolve a URL path to a file strictly inside the root. */
  private candidates(urlPath: string): string[] {
    let p: string;
    try {
      p = decodeURIComponent(urlPath);
    } catch {
      return [];
    }
    if (p.includes("\0")) return [];
    const abs = path.resolve(this.root, "." + path.posix.normalize("/" + p));
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) return [];
    return [abs, path.join(abs, "index.html"), abs + ".html"];
  }

  async serve(c: Context<AppEnv>): Promise<Response | null> {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return null;
    for (const f of this.candidates(c.req.path)) {
      const e = await this.load(f);
      if (!e) continue;
      return this.respond(c, e, f);
    }
    const nf = await this.load(path.join(this.root, "404.html"));
    if (nf) return this.respond(c, nf, "404.html", 404);
    return null;
  }

  private respond(c: Context<AppEnv>, e: Cached, file: string, status: 200 | 404 = 200): Response {
    const headers: Record<string, string> = { "content-type": e.type };
    if (e.csp) headers["content-security-policy"] = e.csp;
    headers["cache-control"] = file.includes(`${path.sep}_next${path.sep}static${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache";
    if (c.req.method === "HEAD") return c.body(null, status, headers);
    return c.body(new Uint8Array(e.body), status, headers);
  }
}
