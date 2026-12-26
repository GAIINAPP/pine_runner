#!/usr/bin/env bun
/**
 * pine-runner — executes Pine Script over supplied OHLCV candles and returns
 * the plotted series as JSON. Wraps PineTS (AGPL-3.0). Because this program
 * links PineTS, it is itself AGPL-3.0 and its source is offered to network
 * users (see SOURCE_URL / the X-Source-Repository header); callers talk to it
 * only over this HTTP boundary, so nothing on the other side is affected.
 */
import {
  AuthError,
  authenticate,
  loadServiceAuthConfig,
  requireCaller,
  ServiceAuthConfigError,
  serviceAuthConfig,
} from "./service-auth.ts";
import { runPine, type InputCandle, type Market } from "../pine.ts";
import { initServer, installProcessHandlers, wrapFetchHandler } from "../gaiin_monitoring/node.ts";
import { forwardConsoleOutsideRequests, keepOutputLocal, printThrows } from "./monitoring-output.ts";

const SERVICE_NAME = "pine-runner";
const DEFAULT_PORT = 8088;
const SOURCE_URL =
  process.env.SOURCE_URL?.trim() || "https://github.com/GAIINAPP/pine_runner";

/** The route names monitoring reports; any other path is `unmatched`, so no raw path is sent. */
const ROUTES = ["/healthz", "/health", "/source", "/run"];

function routeOf(request: Request): string {
  const { pathname } = new URL(request.url);
  return ROUTES.includes(pathname) ? pathname : "unmatched";
}

function port(): number {
  const p = Number.parseInt(process.env.PORT ?? "", 10);
  return Number.isFinite(p) && p > 0 ? p : DEFAULT_PORT;
}

function json(payload: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // AGPL §13: point network users at the corresponding source.
      "x-source-repository": SOURCE_URL,
      ...init.headers,
    },
  });
}

/** Callers that may use this service (the key matrix): the web app and the strategy parser. */
export const ALLOWED_CALLER_IDS = ["web", "parser"] as const;

/**
 * Throws when the service-auth variables are malformed, or when LEGACY_INTERNAL_AUTH=off and this
 * service has no SERVICE_ID or no ALLOWED_CALLERS. While legacy is accepted, only the legacy
 * secret need be set (unconfigured, every route but the open ones is refused).
 */
export function assertServiceAuthReady(env: Record<string, string | undefined> = process.env): void {
  const cfg = loadServiceAuthConfig(env);
  if (cfg.legacy === "off" && (!cfg.serviceId || cfg.allowed.size === 0)) {
    throw new ServiceAuthConfigError("LEGACY_INTERNAL_AUTH=off needs SERVICE_ID and ALLOWED_CALLERS to be set.");
  }
}

/** null when the caller may proceed, else the refusal. Anything that cannot be authenticated is refused. */
async function guard(request: Request, path: string): Promise<Response | null> {
  const refuse = (status: number, error: string) => json({ status: "error", service: SERVICE_NAME, error }, { status });
  try {
    const authn = await authenticate(request.headers, serviceAuthConfig(), Date.now() / 1000, path);
    requireCaller(authn, ...ALLOWED_CALLER_IDS);
    return null;
  } catch (error) {
    if (error instanceof AuthError) return refuse(error.status, error.status === 403 ? "Forbidden" : "Unauthorized");
    // A malformed configuration: refuse rather than let the call through.
    return refuse(503, "Service authentication is not configured correctly.");
  }
}

function validCandles(v: unknown): v is InputCandle[] {
  return (
    Array.isArray(v) &&
    v.every(
      (c) =>
        c &&
        typeof c === "object" &&
        ["time", "open", "high", "low", "close", "volume"].every(
          (k) => typeof (c as Record<string, unknown>)[k] === "number",
        ),
    )
  );
}

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
    return json({ status: "ok", service: SERVICE_NAME, source: SOURCE_URL });
  }
  if (request.method === "GET" && url.pathname === "/source") {
    return json({ service: SERVICE_NAME, source: SOURCE_URL, license: "AGPL-3.0-only" });
  }

  const denied = await guard(request, url.pathname);
  if (denied) return denied;

  if (request.method === "POST" && url.pathname === "/run") {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "Request body must be valid JSON." }, { status: 400 });
    }
    const source = typeof body?.source === "string" ? body.source : "";
    if (!source.trim()) {
      return json({ ok: false, error: 'Field "source" (Pine code) is required.' }, { status: 400 });
    }
    if (!validCandles(body?.candles)) {
      return json(
        { ok: false, error: 'Field "candles" must be an array of {time,open,high,low,close,volume}.' },
        { status: 400 },
      );
    }
    const result = await keepOutputLocal(() =>
      runPine(source, body.candles, {
        timeoutMs: typeof body?.timeoutMs === "number" ? body.timeoutMs : undefined,
        // What the script is told about its instrument. Optional: a caller that
        // only wants an indicator plotted never has to say, and the defaults
        // describe an NSE equity.
        market: (body?.market ?? undefined) as Market | undefined,
      }),
    );
    return json(result, { status: result.ok ? 200 : 200 });
  }

  return json({ status: "error", service: SERVICE_NAME, error: "Not found." }, { status: 404 });
}

if (import.meta.main) {
  // Exception messages are shipped in full (scrubbed for secrets) so errors read as they happened (owner, 2026-12-26).
  initServer({ service: "pine-runner" });
  installProcessHandlers();
  forwardConsoleOutsideRequests();
  assertServiceAuthReady();
  const server = Bun.serve({ hostname: "0.0.0.0", port: port(), fetch: wrapFetchHandler(printThrows(handle), routeOf) });
  console.log(`${SERVICE_NAME} listening on http://${server.hostname}:${server.port} (source: ${SOURCE_URL})`);
}

export { handle };
