/**
 * Client for the CalPrivacy DROP data broker API, following the official
 * OpenAPI file (DROP Data Broker API 1.3.0):
 * https://dropresources.blob.core.windows.net/apidocs/databroker_api.yaml
 */

export const DROP_BASE_URLS = {
  production: "https://api.drop.privacy.ca.gov",
  sandbox: "https://api.drop.privacy.ca.gov/sandbox",
} as const;
export type DropEnvironment = keyof typeof DROP_BASE_URLS;

export type DownloadResult =
  | { kind: "zip"; bytes: Uint8Array }
  /** 200 with a JSON message: nothing new since the last completed download. */
  | { kind: "no-data" }
  /** 202: the package is still being created. */
  | { kind: "preparing"; retryAfterSeconds?: number };

/** Body of 202 and 400 responses from /data/upload and /data/amend. */
export interface UploadResponse {
  message?: string;
  acceptedCount: number;
  rejectedCount: number;
  accepted: { fileName: string; fileSizeBytes: number }[];
  rejected: { fileName: string; message: string }[];
}

export interface UploadFile {
  name: string;
  content: string;
}

export class DropApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`DROP API returned ${status}: ${messageFrom(body)}`);
    this.name = "DropApiError";
  }
}

/** Error bodies are JSON `{ "message": "..." }`; fall back to the raw text. */
function messageFrom(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // not JSON
  }
  return body.slice(0, 300);
}

export const MAX_FILES_PER_REQUEST = 10;
export const MAX_BYTES_PER_REQUEST = 100 * 1024 * 1024;
/** Used after HTTP 429 when the response has no usable Retry-After header. */
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 30;
const MAX_RATE_LIMIT_WAIT_SECONDS = 300;

export interface DropClientOptions {
  apiKey: string;
  environment?: DropEnvironment;
  /** Overrides the address for `environment`, e.g. a local mock DROP server. */
  baseUrl?: string;
  /** Retries after HTTP 429. Default 5. */
  maxRateLimitRetries?: number;
  /** Per-request timeout. Default 5 minutes (downloads can be large). */
  timeoutMs?: number;
  /** Overrides for tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class DropClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: DropClientOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? DROP_BASE_URLS[opts.environment ?? "sandbox"]).replace(/\/+$/, "");
    this.maxRetries = opts.maxRateLimitRetries ?? 5;
    this.timeoutMs = opts.timeoutMs ?? 5 * 60_000;
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * GET /data/download. Throws DropApiError for everything else, including 409
   * when the previous batch still has unreported work items.
   */
  async download(): Promise<DownloadResult> {
    const res = await this.request("/data/download", {
      method: "GET",
      headers: { Accept: "application/zip, application/json" },
    });
    if (res.status === 202) return { kind: "preparing", retryAfterSeconds: retryAfterSeconds(res) };
    if (res.status !== 200) throw new DropApiError(res.status, await res.text());

    // A 200 is either the ZIP or a JSON "no new data" message. Decide by the
    // bytes (every ZIP starts with "PK"), not only by the content type.
    const bytes = new Uint8Array(await res.arrayBuffer());
    const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    return isZip ? { kind: "zip", bytes } : { kind: "no-data" };
  }

  /** POST /data/upload for work items not yet reported. */
  upload(files: UploadFile[]): Promise<UploadResponse> {
    return this.postFiles("/data/upload", files);
  }

  /** POST /data/amend for work items already reported via /data/upload. */
  amend(files: UploadFile[]): Promise<UploadResponse> {
    return this.postFiles("/data/amend", files);
  }

  private async postFiles(path: string, files: UploadFile[]): Promise<UploadResponse> {
    if (files.length === 0) throw new Error("No files to send");
    if (files.length > MAX_FILES_PER_REQUEST) {
      throw new Error(`At most ${MAX_FILES_PER_REQUEST} files per request (got ${files.length})`);
    }
    const totalBytes = files.reduce((n, f) => n + Buffer.byteLength(f.content, "utf8"), 0);
    if (totalBytes > MAX_BYTES_PER_REQUEST) throw new Error(`Request exceeds 100 MB (${totalBytes} bytes)`);

    const form = new FormData();
    for (const f of files) form.append("files", new Blob([f.content], { type: "text/csv" }), f.name);

    const res = await this.request(path, { method: "POST", body: form });
    const text = await res.text();
    // 202: at least one file accepted. 400: none accepted, with the reason per
    // file in the same body shape. Both are results the caller should see.
    if (res.status === 202 || res.status === 400) {
      const body = parseUploadResponse(text);
      if (body) return body;
    }
    throw new DropApiError(res.status, text);
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(this.baseUrl + path, {
        ...init,
        headers: { ...init.headers, "X-API-KEY": this.apiKey },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status !== 429 || attempt >= this.maxRetries) return res;
      const wait = Math.min(retryAfterSeconds(res) ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS, MAX_RATE_LIMIT_WAIT_SECONDS);
      await this.sleep(wait * 1000);
    }
  }
}

function retryAfterSeconds(res: Response): number | undefined {
  const seconds = Number(res.headers.get("retry-after"));
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
}

function parseUploadResponse(text: string): UploadResponse | null {
  let body: Partial<UploadResponse>;
  try {
    body = JSON.parse(text) as Partial<UploadResponse>;
  } catch {
    return null;
  }
  if (!Array.isArray(body.accepted) && !Array.isArray(body.rejected)) return null;
  const accepted = body.accepted ?? [];
  const rejected = body.rejected ?? [];
  return {
    message: body.message,
    acceptedCount: body.acceptedCount ?? accepted.length,
    rejectedCount: body.rejectedCount ?? rejected.length,
    accepted,
    rejected,
  };
}
