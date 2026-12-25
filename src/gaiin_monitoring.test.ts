import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { __setClientForTests, initServer, shutdownServer, wrapFetchHandler } from './gaiin_monitoring/node.ts';
import { handle } from './service/index.ts';
import { forwardConsoleOutsideRequests, printThrows } from './service/monitoring-output.ts';

const SECRET = 'legacy-secret-for-monitoring-tests';
const SAVED = process.env.SAMWISE_INTERNAL_SECRET;
beforeAll(() => {
  process.env.SAMWISE_INTERNAL_SECRET = SECRET;
});
afterAll(() => {
  if (SAVED === undefined) delete process.env.SAMWISE_INTERNAL_SECRET;
  else process.env.SAMWISE_INTERNAL_SECRET = SAVED;
});

/** Monitoring on with nothing sent: the shipped log bodies and the printed lines. */
async function monitored(work: () => Promise<void>): Promise<{ shipped: string; printed: string }> {
  const original = { fetch: globalThis.fetch, warn: console.warn, error: console.error };
  const shipped: string[] = [];
  const printed: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    shipped.push(String(init?.body));
    return new Response('{}');
  }) as unknown as typeof fetch;
  console.warn = console.error = (...args: unknown[]) => void printed.push(args.join(' '));
  try {
    __setClientForTests({ capture() {}, captureException() {}, async flush() {}, async shutdown() {} });
    initServer({ service: 'pine-runner', env: { GAIIN_ENV: 'dev', POSTHOG_PROJECT_KEY: 'phc_test' } });
    forwardConsoleOutsideRequests();
    await work();
    await shutdownServer();
  } finally {
    __setClientForTests(null);
    Object.assign(console, { warn: original.warn, error: original.error });
    globalThis.fetch = original.fetch;
  }
  return { shipped: shipped.join('\n'), printed: printed.join('\n') };
}

describe('monitoring', () => {
  test('vendors v0.1.1', () => {
    expect(readFileSync('src/gaiin_monitoring/VERSION', 'utf8').trim()).toBe('v0.1.1');
  });

  test('is off without a project key', () => {
    expect(initServer({ service: 'pine-runner', env: {} })).toBe(false);
  });

  test('the wrapped handler answers like the handler', async () => {
    const request = () => new Request('http://x/nope', { headers: { 'x-internal-auth': SECRET } });
    const response = await wrapFetchHandler(handle)(request());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(await (await handle(request())).json());
  });

  // PineTS prints a script's own log.error()/log.warning() text to the console: the
  // user's strategy would be shipped word for word.
  test('console output from a Pine script is printed, not shipped', async () => {
    const source = [
      '//@version=6',
      'indicator("x")',
      'if barstate.islast',
      '    log.error("STRATEGY-MARKER")',
      'if barstate.islast',
      '    log.warning("RULE-MARKER")',
      'plot(close)',
    ].join('\n');
    const candles = [1, 2, 3].map((i) => ({ time: i * 86400, open: 1, high: 2, low: 1, close: 1, volume: 1 }));
    const { shipped, printed } = await monitored(async () => {
      const response = await handle(
        new Request('http://x/run', {
          method: 'POST',
          headers: { 'x-internal-auth': SECRET },
          body: JSON.stringify({ source, candles }),
        }),
      );
      expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
      console.warn('OUTSIDE-MARKER');
    });
    expect(printed).toContain('STRATEGY-MARKER');
    expect(printed).toContain('RULE-MARKER');
    expect(shipped).toContain('OUTSIDE-MARKER');
    expect(shipped).not.toContain('STRATEGY-MARKER');
    expect(shipped).not.toContain('RULE-MARKER');
  });

  test('a thrown request is still printed on the server', async () => {
    const { printed } = await monitored(async () => {
      const write = process.stderr.write;
      let stderr = '';
      process.stderr.write = ((chunk: unknown) => ((stderr += String(chunk)), true)) as typeof write;
      try {
        const broken = printThrows(async () => {
          throw new Error('THROW-MARKER');
        });
        const response = await wrapFetchHandler(broken)(new Request('http://x/healthz'));
        expect(response.status).toBe(500);
      } finally {
        process.stderr.write = write;
      }
      expect(stderr).toContain('THROW-MARKER');
    });
    expect(printed).toBe('');
  });
});
