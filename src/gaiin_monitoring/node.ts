/**
 * Server client for Next.js server code and Bun services: posthog-node for
 * events and exceptions, the LogShipper for WARN+ console output.
 *
 * Unset POSTHOG_PROJECT_KEY (or GAIIN_ENV not dev/prod) means monitoring is off
 * and every function here is a no-op. Capture never blocks and never throws into
 * the service; an event that cannot be scrubbed is dropped, never sent raw.
 *
 * Flushing at exit: once `initServer` succeeds, the client flushes and stops
 * (at most 2 s) when the event loop empties (`beforeExit`) and on SIGTERM. With
 * no SIGTERM listener of the app's own (signal-exit's do not count), the process
 * then ends as an unhandled SIGTERM would. With one, the app owns the exit: we
 * only flush (a listener that exits at once cuts the flush short).
 * An explicit `process.exit()` skips both, so a script that exits that way
 * must `await shutdownServer()` first. A crash from an uncaught exception or
 * unhandled rejection is flushed by `installProcessHandlers`.
 *
 * `initServer({ ..., dropExceptionMessages: true })` keeps each exception's
 * type and stack frames but sends its message as `[dropped]`, in `$exception`
 * events and in forwarded console errors. For services whose exception
 * messages can carry user chat text or model input.
 */

import { inspect } from "node:util";

import { PostHog } from "posthog-node";

import { LogShipper, TokenBucket } from "./logs";
import type { LogLevel } from "./logs";
import { isSensitiveKey, normalizeRoute, scrubProps } from "./scrub";

export const DEFAULT_HOST = "https://eu.i.posthog.com";
export const SHUTDOWN_TIMEOUT_MS = 2000;
export const DROPPED = "[dropped]";
const EXCEPTIONS_PER_MINUTE = 30;
const EVENTS_PER_MINUTE = 600;
const PROCESS_ROUTE = "process";
// What posthog-node prints itself; never forwarded, so an SDK failure cannot loop.
const SDK_CONSOLE_NOISE = /^(?:\[PostHog\]|\[FEATURE FLAGS\]|Error while flushing PostHog|Failed to gzip)/;

export interface ServerSettings {
  service: string;
  env: "dev" | "prod";
  key: string;
  host: string;
}

/** The part of posthog-node this module uses. Tests swap in a fake. */
export interface ServerClient {
  capture(m: { distinctId: string; event: string; properties: Record<string, unknown> }): void;
  captureException(error: unknown, o: { distinctId: string; properties: Record<string, unknown> }): void;
  flush(): Promise<void>;
  shutdown(timeoutMs?: number): Promise<void>;
}

export interface ErrorContext {
  route: string;
  method?: string;
  status?: number;
  userId?: string | null;
  requestId?: string;
  upstream?: string;
  where?: string;
}

/** The event as posthog-node's `beforeSend` hook sees it. */
export interface HookEvent {
  event: string;
  properties?: Record<string, any>;
}

interface State {
  settings: ServerSettings | null;
  client: ServerClient | null;
  shipper: LogShipper | null;
  dropExceptionMessages: boolean;
  exceptionBucket: TokenBucket;
  eventBucket: TokenBucket;
}

function freshState(): State {
  return {
    settings: null,
    client: null,
    shipper: null,
    dropExceptionMessages: false,
    exceptionBucket: new TokenBucket(EXCEPTIONS_PER_MINUTE),
    eventBucket: new TokenBucket(EVENTS_PER_MINUTE),
  };
}

let state: State = freshState();
let clientForTests: ServerClient | null = null;
let shutdownPromise: Promise<void> | null = null;

export function settingsFromEnv(
  defaultService: string,
  env: Record<string, string | undefined>,
): ServerSettings | null {
  const key = (env["POSTHOG_PROJECT_KEY"] ?? "").trim();
  const gaiinEnv = (env["GAIIN_ENV"] ?? "").trim();
  if (key === "" || (gaiinEnv !== "dev" && gaiinEnv !== "prod")) return null;
  const service = (env["MONITORING_SERVICE"] ?? "").trim() || defaultService;
  let host = (env["POSTHOG_HOST"] ?? "").trim() || DEFAULT_HOST;
  while (host.endsWith("/")) host = host.slice(0, -1);
  return { service, env: gaiinEnv, key, host };
}

/** Scrub and rate-limit an event. Returns null (drops it) on overflow or any error. */
function beforeSend(event: HookEvent | null): HookEvent | null {
  try {
    if (event === null) return null;
    const bucket = event.event === "$exception" ? state.exceptionBucket : state.eventBucket;
    if (!bucket.take()) return null;
    if (event.properties !== undefined) event.properties = scrubProps(event.properties);
    if (state.dropExceptionMessages && event.event === "$exception") {
      // Type and frames stay; the message may carry user text.
      const list: unknown = event.properties?.["$exception_list"];
      if (Array.isArray(list)) {
        list.forEach((item: unknown) => {
          if (typeof item !== "object" || item === null) return;
          const e = item as Record<string, unknown>;
          e["value"] = DROPPED;
          // A thrown non-Error object gets its `name` property as type; it may be user data.
          const mechanism = e["mechanism"] as { synthetic?: unknown } | undefined;
          if (mechanism?.synthetic === true) e["type"] = "Error";
        });
      }
    }
    return event;
  } catch {
    // Never send what we could not scrub.
    return null;
  }
}

export const __beforeSendForTests = beforeSend;

function makeClient(s: ServerSettings): ServerClient {
  const ph = new PostHog(s.key, {
    host: s.host,
    flushAt: 20,
    flushInterval: 5000,
    maxQueueSize: 1000,
    requestTimeout: 5000,
    disableGeoip: true,
    beforeSend,
  });
  // With a listener, posthog-node reports dropped or failed sends here instead of on the console.
  ph.on("error", () => undefined);
  return {
    capture: (m) => ph.capture(m),
    captureException: (error, o) => ph.captureException(error, o),
    flush: () => ph.flush(),
    shutdown: (ms) => ph.shutdown(ms),
  };
}

export function initServer(o: {
  service: string;
  env?: Record<string, string | undefined>;
  /** Send exception messages as `[dropped]`, keeping type and stack frames. Default false. */
  dropExceptionMessages?: boolean;
}): boolean {
  if (state.client !== null) return true;
  try {
    const settings = settingsFromEnv(o.service, o.env ?? process.env);
    if (settings === null) return false;
    const client = clientForTests ?? makeClient(settings);
    let shipper: LogShipper | null = null;
    try {
      shipper = new LogShipper({
        endpoint: `${settings.host}/i/v1/logs`,
        token: settings.key,
        service: settings.service,
        env: settings.env,
      });
    } catch {
      shipper = null;
    }
    state.settings = settings;
    state.client = client;
    state.shipper = shipper;
    state.dropExceptionMessages = o.dropExceptionMessages === true;
    shutdownPromise = null;
    installExitFlush();
    return true;
  } catch {
    state = freshState();
    return false;
  }
}

function ids(
  distinctId: string | null | undefined,
  properties: Record<string, unknown> | undefined,
  settings: ServerSettings,
): [string, Record<string, unknown>] {
  const props: Record<string, unknown> = { ...properties, service: settings.service, env: settings.env };
  if (distinctId) return [distinctId, props];
  props["$process_person_profile"] = false;
  return [`service:${settings.service}`, props];
}

function contextProps(ctx: ErrorContext): Record<string, unknown> {
  const props: Record<string, unknown> = { route: ctx.route };
  if (ctx.method !== undefined) props["method"] = ctx.method;
  if (ctx.status !== undefined) props["status"] = ctx.status;
  if (ctx.requestId !== undefined) props["request_id"] = ctx.requestId;
  if (ctx.upstream !== undefined) props["upstream"] = ctx.upstream;
  if (ctx.where !== undefined) props["where"] = ctx.where;
  return props;
}

export function captureServerEvent(
  event: string,
  distinctId: string | null,
  properties?: Record<string, unknown>,
): void {
  const { client, settings } = state;
  if (client === null || settings === null) return;
  try {
    const [who, props] = ids(distinctId, properties, settings);
    client.capture({ distinctId: who, event, properties: props });
  } catch {
    // Drop on failure.
  }
}

export function captureServerError(err: unknown, ctx: ErrorContext): void {
  const { client, settings } = state;
  if (client === null || settings === null) return;
  try {
    const [who, props] = ids(ctx.userId, contextProps(ctx), settings);
    // The message and every other string are scrubbed in beforeSend.
    client.captureException(err, { distinctId: who, properties: props });
  } catch {
    // Drop on failure.
  }
}

export function capture5xx(ctx: ErrorContext & { status: number }): void {
  try {
    captureServerEvent("http_5xx", ctx.userId ?? null, contextProps(ctx));
  } catch {
    // Drop on failure.
  }
}

function requestContext(req: Request, routeOf: ((req: Request) => string) | undefined, status: number): ErrorContext & { status: number } {
  let route = "unknown";
  try {
    route = routeOf !== undefined ? routeOf(req) : normalizeRoute(new URL(req.url).pathname);
  } catch {
    // Keep "unknown".
  }
  const ctx: ErrorContext & { status: number } = { route, method: req.method, status };
  const requestId = req.headers.get("x-request-id");
  if (requestId) ctx.requestId = requestId;
  return ctx;
}

function internalError(): Response {
  return new Response(JSON.stringify({ status: "error", error: "Internal error." }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Wrap a fetch-style handler: a throw is captured and answered with a JSON 500;
 * a response with status 500 or more is reported as `http_5xx`. 4xx is not an error.
 */
export function wrapFetchHandler<A extends unknown[]>(
  h: (req: Request, ...rest: A) => Response | Promise<Response>,
  routeOf?: (req: Request) => string,
): (req: Request, ...rest: A) => Promise<Response> {
  return async (req: Request, ...rest: A): Promise<Response> => {
    let res: Response;
    try {
      res = await h(req, ...rest);
    } catch (err) {
      try {
        captureServerError(err, requestContext(req, routeOf, 500));
      } catch {
        // Monitoring never changes the answer.
      }
      return internalError();
    }
    try {
      if (state.client !== null && res.status >= 500) capture5xx(requestContext(req, routeOf, res.status));
    } catch {
      // Monitoring never changes the answer.
    }
    return res;
  };
}

/**
 * Resolve when `p` settles or after `ms`, whichever comes first. The timer is
 * referenced on purpose: a caller awaiting a flush or shutdown must get control
 * back even when nothing else keeps the event loop alive.
 */
function within(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      () => {
        clearTimeout(t);
        resolve();
      },
    );
  });
}

function settle(f: () => Promise<unknown> | undefined): Promise<unknown> {
  try {
    return Promise.resolve(f()).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

function flushWithin(ms: number): Promise<void> {
  const { client, shipper } = state;
  return within(Promise.all([settle(() => client?.flush()), settle(() => shipper?.flush())]), ms);
}

// ---- Process handlers --------------------------------------------------------

const capturedByUs = new WeakSet<object>();
interface ProcessHandlers {
  monitor: (err: unknown, origin: string) => void;
  uncaught: ((err: unknown) => void) | null;
  rejection: (reason: unknown) => void;
}
let processHandlers: ProcessHandlers | null = null;
let exiting = false;

function remember(x: unknown): void {
  if (typeof x === "object" && x !== null) capturedByUs.add(x);
}

function asUncaught(reason: unknown): unknown {
  if (reason instanceof Error) return reason;
  // Node's own wording when it turns a non-Error rejection into an uncaught exception.
  let text: string;
  try {
    text = String(reason);
  } catch {
    text = typeof reason;
  }
  const err = new Error(
    "This error originated either by throwing inside of an async function without a catch block, " +
      `or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason "${text}".`,
  );
  (err as Error & { code?: string }).code = "ERR_UNHANDLED_REJECTION";
  remember(err);
  return err;
}

function isBun(): boolean {
  return (process.versions as Record<string, string | undefined>)["bun"] !== undefined;
}

function describeFatal(error: unknown): string {
  try {
    // inspect keeps `[cause]` chains and own properties (`code`, `errno`, `syscall`).
    const text = error instanceof Error ? inspect(error) : `Uncaught ${inspect(error)}`;
    return isBun() ? text : `${text}\n\nNode.js ${process.version}`;
  } catch {
    try {
      if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
      return `Uncaught ${String(error)}`;
    } catch {
      return "Uncaught exception";
    }
  }
}

/** Print the error with its stack, as the runtime would, then exit with 1. */
function printAndExit(error: unknown): void {
  const exit = (): void => process.exit(1);
  // If stderr never drains (a closed pipe), exit anyway.
  const fallback = setTimeout(exit, 500);
  try {
    process.stderr.write(`${describeFatal(error)}\n`, () => {
      clearTimeout(fallback);
      exit();
    });
  } catch {
    clearTimeout(fallback);
    exit();
  }
}

/**
 * Flush for at most 2 s, then finish as the runtime would have, with our own
 * `uncaughtException` listener out of the way. If `appListenersDecide` and the
 * app has an `uncaughtException` listener by then, the error is rethrown for it
 * to decide.
 * Otherwise the stack is printed and the process exits with 1. (Rethrowing in
 * that case would also crash, but Bun then reports the rethrow site instead of
 * the original stack.)
 */
function flushThenFinish(error: unknown, appListenersDecide: boolean): void {
  exiting = true;
  // flushWithin's timer is referenced, so the process lives until we finish.
  void flushWithin(SHUTDOWN_TIMEOUT_MS).then(() => {
    const ours = processHandlers?.uncaught;
    if (ours) {
      process.off("uncaughtException", ours);
      if (processHandlers) processHandlers.uncaught = null;
    }
    if (appListenersDecide && process.listenerCount("uncaughtException") > 0) {
      setTimeout(() => {
        exiting = false;
        throw error;
      }, 0);
      return;
    }
    printAndExit(error);
  });
}

/**
 * Capture uncaught exceptions and unhandled rejections without changing what
 * the runtime decides about them.
 *
 * - Every uncaught exception is captured by an `uncaughtExceptionMonitor`
 *   listener (once; the monitor runs before any `uncaughtException` listener).
 * - When the app has no `uncaughtException` listener at install time, ours is
 *   added so the capture can be delivered before the crash: it flushes for at
 *   most 2 s, then prints the stack and exits with 1, as the runtime would.
 *   If the app adds its own listener later, ours steps aside and the app's
 *   listener decides, as it would without monitoring.
 * - An unhandled rejection is captured. If no other `unhandledRejection`
 *   listener exists (the runtime default would crash), the same flush and
 *   finish ends the process as the default would: on Node an app
 *   `uncaughtException` listener gets the error, else (and always on Bun) the
 *   stack is printed and the exit code is 1.
 *   With another `unhandledRejection` listener, nothing more happens.
 */
export function installProcessHandlers(): void {
  if (processHandlers !== null || state.client === null) return;
  const monitor = (err: unknown, origin: string): void => {
    if (typeof err === "object" && err !== null && capturedByUs.has(err)) return;
    remember(err);
    captureServerError(err, { route: PROCESS_ROUTE, where: origin });
  };
  const uncaught = (err: unknown): void => {
    // Captured by the monitor already. Another listener means the app decides.
    if (exiting || process.listenerCount("uncaughtException") > 1) return;
    flushThenFinish(err, true);
  };
  const rejection = (reason: unknown): void => {
    try {
      captureServerError(reason, { route: PROCESS_ROUTE, where: "unhandledRejection" });
      remember(reason);
    } catch {
      // Fall through to the default behaviour.
    }
    if (exiting || process.listenerCount("unhandledRejection") > 1) return;
    // Node hands an unhandled rejection to `uncaughtException` listeners; Bun crashes regardless.
    flushThenFinish(asUncaught(reason), !isBun());
  };
  const appHasUncaughtListener = process.listenerCount("uncaughtException") > 0;
  process.on("uncaughtExceptionMonitor", monitor);
  if (!appHasUncaughtListener) process.on("uncaughtException", uncaught);
  process.on("unhandledRejection", rejection);
  processHandlers = { monitor, uncaught: appHasUncaughtListener ? null : uncaught, rejection };
}

// ---- Flush at exit ------------------------------------------------------------

interface ExitHandlers {
  beforeExit: () => void;
  sigterm: () => void;
}
let exitHandlers: ExitHandlers | null = null;

/**
 * How many SIGTERM listeners belong to signal-exit (v4 on globalThis, v3 on
 * process): one per loaded instance. Such a listener acts only when it is
 * alone, so it does not count as the app owning the exit.
 */
function signalExitListeners(): number {
  let n = 0;
  try {
    const v4 = (globalThis as unknown as Record<symbol, { count?: unknown } | undefined>)[Symbol.for("signal-exit emitter")];
    if (typeof v4?.count === "number") n += v4.count;
    const v3 = (process as unknown as { __signal_exit_emitter__?: { count?: unknown } }).__signal_exit_emitter__;
    if (typeof v3?.count === "number") n += v3.count;
  } catch {
    // Count none.
  }
  return n;
}

/**
 * Flush and stop when the event loop empties and on SIGTERM. Our SIGTERM
 * listener is prepended, so it runs first and sees every other listener
 * (a `once` listener is still registered then). After the flush (at most 2 s)
 * it removes itself, and:
 * - if the app had a SIGTERM listener of its own, the app owns the exit: we
 *   only flushed, and never re-send the signal (that would kill a `once`
 *   listener's drain, or force out a listener that treats a second signal as
 *   "exit now");
 * - otherwise (no listener, or only signal-exit's) we re-send SIGTERM, so the
 *   default action or signal-exit ends the process as without monitoring.
 */
function installExitFlush(): void {
  if (exitHandlers !== null) return;
  try {
    // A second beforeExit after the flush finds the same settled promise and adds no work.
    const beforeExit = (): void => void shutdownServer();
    const sigterm = (): void => {
      let appOwnsExit = true;
      try {
        const others = process.listeners("SIGTERM").filter((l) => l !== sigterm).length;
        appOwnsExit = others > signalExitListeners();
      } catch {
        // Unknown: leave the exit to the app.
      }
      void shutdownServer().then(() => {
        try {
          process.off("SIGTERM", sigterm);
          if (exitHandlers !== null && exitHandlers.sigterm === sigterm) exitHandlers = null;
          if (!appOwnsExit) process.kill(process.pid, "SIGTERM");
        } catch {
          // Never throw from a signal listener.
        }
      });
    };
    process.on("beforeExit", beforeExit);
    process.prependListener("SIGTERM", sigterm);
    exitHandlers = { beforeExit, sigterm };
  } catch {
    // No process events (an unusual runtime): explicit shutdownServer only.
  }
}

// ---- Console forwarding ------------------------------------------------------

let consoleOriginals: { warn: typeof console.warn; error: typeof console.error } | null = null;
let forwarding = false;

const LOG_MAX_DEPTH = 8;
const LOG_MAX_ENTRIES = 100;

/**
 * A console argument made safe to stringify: sensitive keys dropped (the same
 * rule as scrubProps), depth and width bounded, cycles cut. Strings are
 * text-scrubbed later by the shipper.
 */
function scrubForLog(v: unknown, depth: number, ancestors: Set<object>): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v === null || typeof v !== "object") return v;
  if (ancestors.has(v)) return "[circular]";
  if (depth >= LOG_MAX_DEPTH) return "[truncated]";
  if (v instanceof Error) return state.dropExceptionMessages ? `${v.name}: ${DROPPED}` : `${v.name}: ${v.message}`;
  ancestors.add(v);
  try {
    const toJSON = (v as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return scrubForLog(toJSON.call(v), depth + 1, ancestors);
    if (Array.isArray(v)) {
      const items: unknown[] = v.slice(0, LOG_MAX_ENTRIES).map((i: unknown) => scrubForLog(i, depth + 1, ancestors));
      if (v.length > LOG_MAX_ENTRIES) items.push(`[${v.length - LOG_MAX_ENTRIES} more]`);
      return items;
    }
    const entries = Object.entries(v);
    const out: Record<string, unknown> = {};
    for (const [k, val] of entries.slice(0, LOG_MAX_ENTRIES)) {
      if (k === "__proto__" || (!k.startsWith("$") && isSensitiveKey(k))) continue;
      out[k] = scrubForLog(val, depth + 1, ancestors);
    }
    if (entries.length > LOG_MAX_ENTRIES) out["_truncated"] = `${entries.length - LOG_MAX_ENTRIES} more keys`;
    return out;
  } finally {
    ancestors.delete(v);
  }
}

// A V8 or JavaScriptCore stack frame line: `    at fn (file:line:col)`, or a
// frame with no file: `    at new Promise (<anonymous>)`, `    at Array.map (native)`.
const STACK_FRAME = /^\s+at (?:.*:\d+(?::\d+)?\)?|.*\((?:<anonymous>|native)\))$/;

/** The error's type and stack frames, without its message (which may span lines). */
function errorWithoutMessage(e: Error): string {
  const frames = typeof e.stack === "string" ? e.stack.split("\n").filter((l) => STACK_FRAME.test(l)) : [];
  return [`${e.name}: ${DROPPED}`, ...frames].join("\n");
}

function formatArg(a: unknown): string {
  if (typeof a === "string") return a;
  if (a instanceof Error) {
    return state.dropExceptionMessages ? errorWithoutMessage(a) : (a.stack ?? `${a.name}: ${a.message}`);
  }
  try {
    return JSON.stringify(scrubForLog(a, 0, new Set<object>())) ?? String(a);
  } catch {
    // Never the raw object: its keys were not checked.
    return "[unserializable]";
  }
}

function forward(level: LogLevel, args: unknown[]): void {
  const shipper = state.shipper;
  if (shipper === null || forwarding) return;
  forwarding = true;
  try {
    const text = args.map(formatArg).join(" ");
    if (!SDK_CONSOLE_NOISE.test(text)) shipper.emit(level, text, { logger: "console" });
  } catch {
    // Never break console output.
  } finally {
    forwarding = false;
  }
}

/** `console.warn` and `console.error` keep printing; a scrubbed copy goes to PostHog Logs. */
export function installConsoleForwarding(): void {
  if (consoleOriginals !== null || state.shipper === null) return;
  const originals = { warn: console.warn, error: console.error };
  consoleOriginals = originals;
  console.warn = (...args: unknown[]): void => {
    originals.warn.apply(console, args);
    forward("warn", args);
  };
  console.error = (...args: unknown[]): void => {
    originals.error.apply(console, args);
    forward("error", args);
  };
}

// ---- Shutdown ----------------------------------------------------------------

/**
 * Flush and stop, waiting at most SHUTDOWN_TIMEOUT_MS even if the host never
 * answers. Later calls return the same promise, so a SIGTERM handler that runs
 * while a job's shutdown is flushing waits for that flush (at most the same 2 s).
 */
export function shutdownServer(): Promise<void> {
  if (shutdownPromise !== null) return shutdownPromise;
  const { client, shipper } = state;
  if (client === null) return Promise.resolve();
  state.client = null;
  state.settings = null;
  state.shipper = null;
  shutdownPromise = within(
    Promise.all([settle(() => client.shutdown(SHUTDOWN_TIMEOUT_MS)), settle(() => shipper?.close())]),
    SHUTDOWN_TIMEOUT_MS,
  );
  return shutdownPromise;
}

/**
 * For tests only: drop all state without waiting, undo console forwarding,
 * process handlers and the exit flush, and make the next `initServer` use `fake` (null: the real
 * posthog-node client).
 */
export function __setClientForTests(fake: ServerClient | null): void {
  if (consoleOriginals !== null) {
    console.warn = consoleOriginals.warn;
    console.error = consoleOriginals.error;
    consoleOriginals = null;
  }
  if (processHandlers !== null) {
    process.off("uncaughtExceptionMonitor", processHandlers.monitor);
    if (processHandlers.uncaught) process.off("uncaughtException", processHandlers.uncaught);
    process.off("unhandledRejection", processHandlers.rejection);
    processHandlers = null;
  }
  if (exitHandlers !== null) {
    process.off("beforeExit", exitHandlers.beforeExit);
    process.off("SIGTERM", exitHandlers.sigterm);
    exitHandlers = null;
  }
  const { client, shipper } = state;
  void settle(() => client?.shutdown(0));
  void settle(() => shipper?.close());
  state = freshState();
  shutdownPromise = null;
  clientForTests = fake;
  exiting = false;
}
