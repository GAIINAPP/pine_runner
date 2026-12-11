import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sa from './service-auth.ts';
import { handle, assertServiceAuthReady } from './index';

const HERE = dirname(fileURLToPath(import.meta.url));
const RAW = readFileSync(resolve(HERE, '../../tests/vectors/service_auth.json'));
const V = JSON.parse(RAW.toString('utf8')) as {
  now: number;
  secrets: Record<string, string>;
  cases: Array<{
    name: string;
    receiver_env: Record<string, string>;
    headers: Record<string, string>[];
    now: number;
    path: string;
    expect: Record<string, unknown>;
    user_id_for?: { claimed: string | null; expect: Record<string, unknown> }[];
    require_caller?: { ids: string[]; expect: 'ok' | Record<string, unknown> }[];
  }>;
};

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function outcome(r: Awaited<ReturnType<typeof sa.authenticate>> | sa.AuthError) {
  if (r instanceof sa.AuthError) return { error: r.code, status: r.status };
  return {
    caller: r.caller,
    legacy: r.legacy,
    trusted_runner: r.trustedRunner,
    user: r.user
      ? { user_id: r.user.userId, org_id: r.user.orgId, plan: r.user.plan, issuer: r.user.issuer, jti: r.user.jti, fuid: r.user.fuid }
      : null,
  };
}

const attempt = <T>(f: () => T): T | sa.AuthError => {
  try {
    return f();
  } catch (e) {
    if (e instanceof sa.AuthError) return e;
    throw e;
  }
};

describe('shared service-auth vectors', () => {
  test("the vectors are SSO's file, byte for byte", () => {
    expect(sha(RAW as unknown as string)).toBe(
      '92713ff144e05b04b985d0c44068bad95c114dec300bb7bfe5d37804c525c280',
    );
    expect(V.cases.length).toBe(64);
  });

  test('every case gives the expected outcome', async () => {
    let userIdFor = 0;
    let requireCaller = 0;
    for (const c of V.cases) {
      sa.resetReplayCacheForTests();
      const cfg = sa.loadServiceAuthConfig(c.receiver_env);
      let last: Awaited<ReturnType<typeof sa.authenticate>> | sa.AuthError | null = null;
      for (let i = 0; i < c.headers.length; i++) {
        try {
          last = await sa.authenticate(new Headers(c.headers[i]), cfg, c.now, c.path);
        } catch (e) {
          if (!(e instanceof sa.AuthError)) throw e;
          last = e;
        }
        if (i < c.headers.length - 1) expect(last instanceof sa.AuthError).toBe(false);
      }
      expect({ name: c.name, got: outcome(last!) }).toEqual({ name: c.name, got: c.expect } as any);
      if (last instanceof sa.AuthError) continue;
      const authn = last!;
      for (const u of c.user_id_for ?? []) {
        userIdFor++;
        const got = attempt(() => sa.userIdFor(authn, u.claimed));
        expect(got instanceof sa.AuthError ? { error: got.code, status: got.status } : { user_id: got }).toEqual(u.expect as any);
      }
      for (const r of c.require_caller ?? []) {
        requireCaller++;
        const got = attempt(() => sa.requireCaller(authn, ...r.ids));
        expect(got instanceof sa.AuthError ? { error: got.code, status: got.status } : 'ok').toEqual(r.expect as any);
      }
    }
    expect(userIdFor).toBeGreaterThanOrEqual(10);
    expect(requireCaller).toBeGreaterThanOrEqual(5);
  });
});

// ---- the service's own guard ----
const KEYS = ['SERVICE_ID', 'SERVICE_SECRET', 'ALLOWED_CALLERS', 'LEGACY_INTERNAL_AUTH', 'SAMWISE_INTERNAL_SECRET', 'INTERNAL_API_SECRET', 'USER_TOKEN_PUBLIC_KEY', 'TRUSTED_RUNNERS'];
const SAVED = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
});
function setEnv(env: Record<string, string>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
}
const callers = (...ids: string[]) => ids.map((id) => `${id}:${sha(V.secrets[id]!)}`).join(',');
const ENDPOINT = 'http://localhost/run';
const post = (headers: Record<string, string> = {}) =>
  new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({}),
  });
const call = (headers?: Record<string, string>) => handle(post(headers));

describe('pine route guard', () => {
  test('no header: 401', async () => {
    setEnv({ SERVICE_ID: 'pine', ALLOWED_CALLERS: callers('web') });
    expect((await call()).status).toBe(401);
  });

  test('allowed caller reaches the route (400 for the empty body)', async () => {
    setEnv({ SERVICE_ID: 'pine', ALLOWED_CALLERS: callers('web', 'parser') });
    expect((await call({ 'x-service-auth': `web.${V.secrets.web}` })).status).toBe(400);
    expect((await call({ 'x-service-auth': `parser.${V.secrets.parser}` })).status).toBe(400);
  });

  test('a known service that is not allowed here is refused (403)', async () => {
    setEnv({ SERVICE_ID: 'pine', ALLOWED_CALLERS: callers('web', 'harness') });
    expect((await call({ 'x-service-auth': `harness.${V.secrets.harness}` })).status).toBe(403);
  });

  test('an unknown caller or a wrong secret is refused', async () => {
    setEnv({ SERVICE_ID: 'pine', ALLOWED_CALLERS: callers('web') });
    expect((await call({ 'x-service-auth': `parser.${V.secrets.parser}` })).status).toBe(401);
    expect((await call({ 'x-service-auth': `web.${V.secrets.parser}` })).status).toBe(401);
  });

  test('legacy accept: X-Internal-Auth still works; a wrong one does not', async () => {
    setEnv({ SAMWISE_INTERNAL_SECRET: 'old-secret' });
    expect((await call({ 'x-internal-auth': 'old-secret' })).status).toBe(400);
    expect((await call({ 'x-internal-auth': 'nope' })).status).toBe(401);
  });

  test('legacy off: X-Internal-Auth is refused', async () => {
    setEnv({ SERVICE_ID: 'pine', ALLOWED_CALLERS: callers('web'), SAMWISE_INTERNAL_SECRET: 'old-secret', LEGACY_INTERNAL_AUTH: 'off' });
    expect((await call({ 'x-internal-auth': 'old-secret' })).status).toBe(401);
    expect((await call({ 'x-service-auth': `web.${V.secrets.web}` })).status).toBe(400);
  });

  test('unconfigured fails closed, with or without a header', async () => {
    setEnv({});
    expect((await call()).status).toBe(401);
    expect((await call({ 'x-internal-auth': '' })).status).toBe(401);
  });

  test('unknown paths need auth too', async () => {
    setEnv({});
    expect((await handle(new Request('http://localhost/nope'))).status).toBe(401);
  });

  test('/healthz, /health and /source stay open', async () => {
    setEnv({});
    for (const p of ['/healthz', '/health', '/source']) {
      expect((await handle(new Request(`http://localhost${p}`))).status).toBe(200);
    }
  });

  test('a malformed configuration refuses the request (never allows it)', async () => {
    setEnv({ SERVICE_ID: 'pine', ALLOWED_CALLERS: 'web:nothex' });
    expect((await call({ 'x-service-auth': `web.${V.secrets.web}` })).status).toBe(503);
  });
});

describe('pine startup check', () => {
  test('legacy off with incomplete config refuses to start', () => {
    expect(() => assertServiceAuthReady({ LEGACY_INTERNAL_AUTH: 'off' })).toThrow();
    expect(() => assertServiceAuthReady({ LEGACY_INTERNAL_AUTH: 'off', SERVICE_ID: 'pine' })).toThrow();
    expect(() => assertServiceAuthReady({ LEGACY_INTERNAL_AUTH: 'off', SERVICE_ID: 'pine', ALLOWED_CALLERS: callers('web') })).not.toThrow();
  });

  test('legacy accept starts with only the legacy secret', () => {
    expect(() => assertServiceAuthReady({ SAMWISE_INTERNAL_SECRET: 'x' })).not.toThrow();
  });

  test('a malformed variable refuses to start', () => {
    expect(() => assertServiceAuthReady({ ALLOWED_CALLERS: 'bad' })).toThrow();
  });
});
