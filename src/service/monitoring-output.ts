/**
 * What this service prints while monitoring is on.
 *
 * `installConsoleForwarding` ships console.warn/error. PineTS prints a script's
 * own log.warning()/log.error() text there, which is the user's strategy.
 * So output made while a request is being answered stays on this server's
 * stdout/stderr and is not shipped. Output from outside a request is shipped.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";

import { installConsoleForwarding } from "../gaiin_monitoring/node.ts";

const inRequest = new AsyncLocalStorage<true>();

/** Run `work`, and everything it starts, with its console output kept local. */
export function keepOutputLocal<T>(work: () => T): T {
  return inRequest.run(true, work);
}

/** Use in place of `installConsoleForwarding`. */
export function forwardConsoleOutsideRequests(): void {
  const printed = { warn: console.warn, error: console.error };
  installConsoleForwarding();
  const forwarded = { warn: console.warn, error: console.error };
  if (forwarded.warn === printed.warn) return; // Monitoring is off.
  console.warn = (...args: unknown[]): void => (inRequest.getStore() ? printed : forwarded).warn(...args);
  console.error = (...args: unknown[]): void => (inRequest.getStore() ? printed : forwarded).error(...args);
}

/**
 * `wrapFetchHandler` answers a throw with a 500 and prints nothing, so print it
 * here first (straight to stderr, which is not forwarded).
 */
export function printThrows(handle: (request: Request) => Promise<Response>): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      return await handle(request);
    } catch (error) {
      process.stderr.write(`${inspect(error)}\n`);
      throw error;
    }
  };
}
