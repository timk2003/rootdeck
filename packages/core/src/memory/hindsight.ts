/**
 * Minimal typed client for the self-hosted Hindsight REST API.
 * Endpoints verified against hindsight-clients/go/api/openapi.yaml (Hindsight v1.3).
 */
export interface HindsightBank {
  bank_id: string;
  name: string | null;
  fact_count: number;
  created_at: string | null;
  last_write_at: string | null;
  last_document_at: string | null;
}

export interface HindsightBankStats {
  bank_id: string;
  total_nodes: number;
  total_links: number;
  total_documents: number;
  total_observations?: number;
  pending_operations: number;
  failed_operations: number;
  pending_consolidation?: number;
  failed_consolidation?: number;
  last_consolidated_at?: string | null;
  last_memory_write_at?: string | null;
  nodes_by_fact_type?: Record<string, number>;
}

export interface HindsightMemory {
  id: string;
  text: string;
  context?: string | null;
  fact_type?: string | null;
  type?: string | null;
  document_id?: string | null;
  mentioned_at?: string | null;
  tags?: string[] | null;
  metadata?: Record<string, string> | null;
  proof_count?: number | null;
}

export interface HindsightOperation {
  id: string;
  operation_type?: string | null;
  task_type?: string | null;
  status: string;
  error_message?: string | null;
  created_at?: string | null;
  completed_at?: string | null;
  retry_count?: number | null;
  document_id?: string | null;
}

export class HindsightError extends Error {
  public status: number;
  constructor(
    message: string,
    status: number,
  ) {
    super(message);
    this.status = status;
  }
}

/** Default Memory Defense policy applied to every workstation-managed bank. */
export const DEFAULT_MEMORY_DEFENSE = { enabled: true, rules: [{ on: "sensitive_data", action: "redact" }] };

export class HindsightClient {
  private baseUrl: string;
  private token: string | null;
  private timeoutMs: number;
  constructor(
    baseUrl: string,
    token: string | null = null,
    timeoutMs = 15_000,
  ) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  private async req<T>(method: string, path: string, body?: unknown, query?: Record<string, string | number | undefined>): Promise<T> {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as { detail?: unknown };
        if (j.detail) msg = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail).slice(0, 300);
      } catch {
        /* not json */
      }
      throw new HindsightError(`Hindsight ${method} ${path} → ${res.status}: ${msg}`, res.status);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  private b(bank: string) {
    return encodeURIComponent(bank);
  }

  async health(): Promise<{ ok: boolean; version: string | null; detail?: string }> {
    try {
      await this.req("GET", "/health/ready");
      let version: string | null = null;
      try {
        const v = await this.req<Record<string, unknown>>("GET", "/version");
        version = typeof v?.version === "string" ? v.version : typeof v?.api_version === "string" ? (v.api_version as string) : null;
      } catch {
        /* version endpoint optional */
      }
      return { ok: true, version };
    } catch (e) {
      return { ok: false, version: null, detail: (e as Error).message };
    }
  }

  async listBanks(q?: string, limit = 200): Promise<HindsightBank[]> {
    const r = await this.req<{ banks: HindsightBank[] }>("GET", "/v1/default/banks", undefined, { q, limit });
    return r.banks ?? [];
  }

  bankStats(bank: string) {
    return this.req<HindsightBankStats>("GET", `/v1/default/banks/${this.b(bank)}/stats`);
  }

  async recall(bank: string, query: string, maxTokens = 2048): Promise<HindsightMemory[]> {
    const r = await this.req<{ results: HindsightMemory[] }>("POST", `/v1/default/banks/${this.b(bank)}/memories/recall`, { query, max_tokens: maxTokens, budget: "mid" });
    return r.results ?? [];
  }

  retain(bank: string, content: string, context?: string, documentId?: string, metadata?: Record<string, string>) {
    return this.req<unknown>("POST", `/v1/default/banks/${this.b(bank)}/memories`, {
      items: [{ content, context: context ?? null, document_id: documentId ?? null, metadata: metadata ?? null, timestamp: new Date().toISOString() }],
      async: true,
    });
  }

  async listMemories(bank: string, opts: { q?: string; type?: string; limit?: number; offset?: number } = {}) {
    return this.req<{ items: HindsightMemory[]; total: number; limit: number; offset: number }>("GET", `/v1/default/banks/${this.b(bank)}/memories/list`, undefined, {
      q: opts.q,
      type: opts.type,
      limit: opts.limit ?? 50,
      offset: opts.offset ?? 0,
    });
  }

  updateMemory(bank: string, memoryId: string, patch: { text?: string; context?: string | null }) {
    return this.req<HindsightMemory>("PATCH", `/v1/default/banks/${this.b(bank)}/memories/${encodeURIComponent(memoryId)}`, patch);
  }

  /** Deletion granularity in Hindsight is the source document (and everything extracted from it). */
  deleteDocument(bank: string, documentId: string) {
    return this.req<{ success: boolean; deleted_count?: number }>("DELETE", `/v1/default/banks/${this.b(bank)}/documents/${encodeURIComponent(documentId)}`);
  }

  async operations(bank: string, status?: string, limit = 50): Promise<HindsightOperation[]> {
    const r = await this.req<{ operations: HindsightOperation[] }>("GET", `/v1/default/banks/${this.b(bank)}/operations`, undefined, { status, limit });
    return r.operations ?? [];
  }

  retryOperation(bank: string, opId: string) {
    return this.req<unknown>("POST", `/v1/default/banks/${this.b(bank)}/operations/${encodeURIComponent(opId)}/retry`);
  }

  getConfig(bank: string) {
    return this.req<Record<string, unknown>>("GET", `/v1/default/banks/${this.b(bank)}/config`);
  }

  patchConfig(bank: string, updates: Record<string, unknown>) {
    return this.req<Record<string, unknown>>("PATCH", `/v1/default/banks/${this.b(bank)}/config`, { updates });
  }

  /** Full bank transfer export (memories, documents, config) for backup/migration. */
  async exportBank(bank: string): Promise<ArrayBuffer> {
    const url = new URL(`/v1/default/banks/${this.b(bank)}/transfer/export`, this.baseUrl);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const res = await fetch(url, { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new HindsightError(`export failed: ${res.status} ${(await res.text()).slice(0, 200)}`, res.status);
    return res.arrayBuffer();
  }

  llmStats(bank: string, period = "day") {
    return this.req<{ buckets?: unknown[]; retention_days?: number }>("GET", `/v1/default/banks/${this.b(bank)}/llm-requests/stats`, undefined, { period });
  }
}
