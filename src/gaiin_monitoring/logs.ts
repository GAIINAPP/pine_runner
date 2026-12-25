/**
 * WARN-and-above log records shipped to PostHog Logs as OTLP/JSON.
 * The TS twin of python/gaiin_monitoring/_logs.py; the request body is the same.
 *
 * `emit` never blocks and never throws: a full queue, the rate cap and any
 * failure just drop the record. The shipper never logs anything itself, so its
 * own failures can never be shipped (no recursion).
 */

import { isSensitiveKey, scrubText } from "./scrub";

export type LogLevel = "warn" | "error" | "fatal";

export const CLOSE_TIMEOUT_MS = 2000;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 8192;
const SCOPE = "gaiin_monitoring";
// Attributes sent as given: the person link must match the PostHog distinct id.
const UNSCRUBBED_ATTRIBUTES: ReadonlySet<string> = new Set(["posthogDistinctId"]);
const SEVERITY: Readonly<Record<LogLevel, readonly [number, string]>> = {
  warn: [13, "WARN"],
  error: [17, "ERROR"],
  fatal: [21, "FATAL"],
};

/** Allows `perMinute` takes per minute, with a full bucket to start. `clock` is in ms. */
export class TokenBucket {
  private readonly capacity: number;
  private readonly ratePerMs: number;
  private tokens: number;
  private last: number;

  constructor(
    perMinute: number,
    private readonly clock: () => number = Date.now,
  ) {
    this.capacity = perMinute;
    this.ratePerMs = perMinute / 60_000;
    this.tokens = perMinute;
    this.last = clock();
  }

  take(): boolean {
    const now = this.clock();
    this.tokens = Math.min(this.capacity, this.tokens + Math.max(0, now - this.last) * this.ratePerMs);
    this.last = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

/** Keep a timer from holding the process open, in Node and Bun alike. */
export function unrefTimer(t: unknown): void {
  const unref = (t as { unref?: unknown } | null)?.unref;
  if (typeof unref === "function") unref.call(t);
}

interface Attribute {
  key: string;
  value: { stringValue: string };
}

interface LogRecord {
  timeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: { stringValue: string };
  attributes: Attribute[];
}

export interface LogShipperOptions {
  /** Full URL, `{host}/i/v1/logs`. */
  endpoint: string;
  /** The `phc_` project key. */
  token: string;
  service: string;
  env: "dev" | "prod";
  /** Records allowed per minute; the rest are counted and reported as one record. Default 120. */
  perMinute?: number;
  /** Interval between background flushes. Default 5000. */
  flushMs?: number;
  /** Defaults to the global `fetch`, looked up at send time. */
  fetchImpl?: typeof fetch;
  /** Records per request. Default 50. */
  batch?: number;
  /** Records held while the host is slow; beyond this they are dropped. Default 1000. */
  queueSize?: number;
}

function attr(key: string, value: string): Attribute {
  return { key, value: { stringValue: value } };
}

function nowUnixNano(): string {
  return `${Date.now()}000000`;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function truncate(text: string): string {
  const raw = encoder.encode(text);
  if (raw.length <= MAX_BODY_BYTES) return text;
  // A cut multi-byte character decodes to U+FFFD; drop it, as Python's errors="ignore" does.
  return decoder.decode(raw.subarray(0, MAX_BODY_BYTES)).replace(/\uFFFD+$/, "");
}

export class LogShipper {
  /** Records dropped by the rate cap or a full queue, since creation. */
  droppedTotal = 0;
  /** Requests that failed or were answered with a non-2xx status. */
  failures = 0;

  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly resource: Attribute[];
  private readonly bucket: TokenBucket;
  private readonly batch: number;
  private readonly queueSize: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly inFlight = new Set<AbortController>();
  private queue: LogRecord[] = [];
  private dropped = 0;
  private sending: Promise<void> = Promise.resolve();
  private busy = false;
  private closed = false;
  private stopped = false;

  constructor(o: LogShipperOptions) {
    this.endpoint = o.endpoint;
    this.headers = { "Content-Type": "application/json", Authorization: `Bearer ${o.token}` };
    this.resource = [attr("service.name", o.service), attr("deployment.environment", o.env)];
    this.bucket = new TokenBucket(o.perMinute ?? 120);
    this.batch = o.batch ?? 50;
    this.queueSize = o.queueSize ?? 1000;
    this.fetchImpl = o.fetchImpl;
    this.timer = setInterval(() => {
      if (!this.busy && (this.queue.length > 0 || this.dropped > 0)) void this.flush();
    }, o.flushMs ?? 5000);
    unrefTimer(this.timer);
  }

  emit(level: LogLevel, message: string, attrs?: Record<string, string>): void {
    try {
      if (this.closed) return;
      if (!this.bucket.take()) {
        this.drop();
        return;
      }
      const [severityNumber, severityText] = SEVERITY[level];
      const attributes: Attribute[] = [];
      for (const [k, v] of Object.entries(attrs ?? {})) {
        if (UNSCRUBBED_ATTRIBUTES.has(k)) attributes.push(attr(k, String(v)));
        else if (!isSensitiveKey(k)) attributes.push(attr(k, scrubText(String(v))));
      }
      const record: LogRecord = {
        timeUnixNano: nowUnixNano(),
        severityNumber,
        severityText,
        body: { stringValue: truncate(scrubText(String(message))) },
        attributes,
      };
      if (this.queue.length >= this.queueSize) this.drop();
      else this.queue.push(record);
    } catch {
      // Never throw into the service, never log (no recursion).
    }
  }

  /** Send everything queued, in batches. Failures are counted, never thrown. */
  flush(): Promise<void> {
    const run = this.sending.then(() => this.drain());
    this.sending = run;
    return run;
  }

  /**
   * Flush and stop, waiting at most CLOSE_TIMEOUT_MS even if the host never
   * answers; requests still open then are aborted. A second call returns at once.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    // Referenced: whoever awaits close() gets control back within the cap.
    const timedOut = new Promise<void>((resolve) => {
      deadline = setTimeout(resolve, CLOSE_TIMEOUT_MS);
    });
    await Promise.race([this.flush(), timedOut]);
    clearTimeout(deadline);
    this.stopped = true;
    this.queue = [];
    // forEach, not for-of: the frontend's tsconfig has no target, and ES5 cannot iterate a Set.
    this.inFlight.forEach((c) => c.abort());
  }

  private drop(): void {
    this.dropped += 1;
    this.droppedTotal += 1;
  }

  private async drain(): Promise<void> {
    this.busy = true;
    try {
      while (!this.stopped) {
        const items = this.queue.splice(0, this.batch);
        if (this.dropped > 0) {
          items.push({
            timeUnixNano: nowUnixNano(),
            severityNumber: 13,
            severityText: "WARN",
            body: { stringValue: `gaiin_monitoring dropped ${this.dropped} log records` },
            attributes: [attr("logger", SCOPE)],
          });
          this.dropped = 0;
        }
        if (items.length === 0) return;
        await this.send(items);
      }
    } finally {
      this.busy = false;
    }
  }

  private async send(items: LogRecord[]): Promise<void> {
    const doc = {
      resourceLogs: [
        {
          resource: { attributes: this.resource },
          scopeLogs: [{ scope: { name: SCOPE }, logRecords: items }],
        },
      ],
    };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    unrefTimer(timeout);
    this.inFlight.add(controller);
    try {
      const doFetch = this.fetchImpl ?? globalThis.fetch;
      const res = await doFetch(this.endpoint, {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(doc),
        signal: controller.signal,
      });
      if (!res.ok) this.failures += 1;
      // Release the connection; the answer itself is not needed.
      await res.body?.cancel().catch(() => undefined);
    } catch {
      this.failures += 1;
    } finally {
      clearTimeout(timeout);
      this.inFlight.delete(controller);
    }
  }
}
