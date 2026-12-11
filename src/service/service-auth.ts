import { createHash, createPrivateKey, createPublicKey, randomUUID, timingSafeEqual, type KeyObject } from "node:crypto";
import { decodeProtectedHeader, jwtVerify, SignJWT, type JWTPayload } from "jose";

/**
 * Service-to-service auth for GAIIN's backends: who is calling (X-Service-Auth) and which user it acts for
 * (X-User-Context, an Ed25519-signed token). The TypeScript port of SSO's canonical sso/service_auth.py: it passes the
 * same shared vectors (tests/vectors/service_auth.json, copied byte for byte from SSO) and is copied into argus and
 * pine as src/service/service-auth.ts (without the server-only import). A rule changes in SSO first, then here.
 *
 * Environment (loadServiceAuthConfig; the same variables and errors as the Python):
 *   SERVICE_ID              this service's id (web, bot, watcher, harness, sb, parser, analyzer, webtool, argus, pine,
 *                           memory, sso, cron)
 *   SERVICE_SECRET          its own secret (32 random bytes, base64url, no "."); sent as
 *                           X-Service-Auth: <SERVICE_ID>.<SERVICE_SECRET>
 *   ALLOWED_CALLERS         id:sha256hex,...  the callers this service answers, by the SHA-256 of their secrets
 *   USER_TOKEN_PUBLIC_KEY   kid:base64url(raw 32-byte key),...  the callers allowed to present a user
 *   USER_TOKEN_SIGNING_KEY  base64url raw 32-byte Ed25519 seed (minters only)
 *   LEGACY_INTERNAL_AUTH    accept (default) | off: whether a legacy header still gets in, each with its own secrets
 *                           only: X-Internal-Auth with SAMWISE_INTERNAL_SECRET or INTERNAL_API_SECRET, X-Memory-Auth
 *                           with MEMORY_SERVICE_SECRET
 *   TRUSTED_RUNNERS         callers that may name a user without a token (default watcher,bot)
 * Outbound, serviceHeaders also sends X-Internal-Auth while SAMWISE_INTERNAL_SECRET is set (callers send the old and
 * new headers until every receiver is off; removing the variable is what stops it).
 *
 * A malformed value throws ServiceAuthConfigError naming the variable. Secrets, seeds and tokens are never logged or
 * put in an error message.
 */

export type ServiceId = "sso" | "harness" | "sb" | "watcher" | "parser" | "analyzer" | "argus" | "pine" | "memory" | "webtool";

/** The user a call acts for: `userId` is the account's "User".id, `orgId` the host organisation's id, `plan` its
 *  plan code there, `fuid` the Firebase uid (for stores still keyed by it). */
export interface UserClaims {
  userId: string;
  orgId: string;
  plan: string;
  fuid?: string;
}

export interface ServiceAuthConfig {
  /** "" when unset. */
  serviceId: string;
  /** caller id -> SHA-256 digest of its secret (32 bytes). */
  allowed: Map<string, Buffer>;
  publicKeys: Map<string, KeyObject>;
  signingKey: KeyObject | null;
  secret: string | null;
  legacy: "accept" | "off";
  /** lower-case legacy header -> its set secrets (LEGACY_PAIRS). */
  legacySecrets: Map<string, string[]>;
  trustedRunners: Set<string>;
  /** SAMWISE_INTERNAL_SECRET, sent as X-Internal-Auth by serviceHeaders while set; null when unset. */
  legacyOutbound: string | null;
}

export interface UserContext {
  userId: string;
  orgId: string;
  plan: string;
  issuer: string;
  jti: string;
  fuid: string | null;
}

/** caller: the verified service id (null on the legacy path). trustedRunner: the caller is in TRUSTED_RUNNERS, so it
 *  may name a user without a token (userIdFor). */
export interface Authn {
  caller: string | null;
  user: UserContext | null;
  legacy: boolean;
  trustedRunner: boolean;
}

/** A refusal: 401 service_auth_invalid, 401 user_context_required or 403 caller_not_allowed. */
export class AuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "AuthError";
  }
}

/** A malformed service-auth variable (the message names it, never its value). */
export class ServiceAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceAuthConfigError";
  }
}

export const TOKEN_LIFETIME_S = 120;
export const LEEWAY_S = 5;
export const REPLAY_WINDOW_S = 125;
const LEGACY_LOG_EVERY_MS = 60_000;
/** Each legacy header and the variables holding the secrets it may carry (never another header's). */
export const LEGACY_PAIRS: Record<string, readonly string[]> = {
  "x-internal-auth": ["SAMWISE_INTERNAL_SECRET", "INTERNAL_API_SECRET"],
  "x-memory-auth": ["MEMORY_SERVICE_SECRET"],
};
const LEGACY_VARS = Object.values(LEGACY_PAIRS).flat();
const CONFIG_VARS = [
  "SERVICE_ID",
  "SERVICE_SECRET",
  "ALLOWED_CALLERS",
  "USER_TOKEN_PUBLIC_KEY",
  "USER_TOKEN_SIGNING_KEY",
  "LEGACY_INTERNAL_AUTH",
  "TRUSTED_RUNNERS",
  ...LEGACY_VARS,
];
/** Receivers that hold no user-token public keys (the key matrix): a token sent there is refused, so none is sent. */
const NO_USER_TOKENS: ReadonlySet<ServiceId> = new Set<ServiceId>(["analyzer", "webtool", "argus", "pine"]);

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const SECRET = /^[A-Za-z0-9_-]{43,}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;
// DER prefixes that wrap a raw Ed25519 seed (PKCS#8) and a raw public key (SPKI).
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

// ---------- configuration ----------

/** A raw 32-byte key from base64url (padding optional); null when it isn't one. */
function raw32(value: string): Buffer | null {
  if (!B64URL.test(value)) return null;
  const data = value.replace(/=+$/, "");
  if (data.length % 4 === 1) return null;
  const bytes = Buffer.from(data, "base64url");
  return bytes.length === 32 ? bytes : null;
}

function entries(value: string): string[] {
  return value
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
}

/** `a:b` split at the first ":" (Python's str.partition). */
function partition(value: string, sep: string): [string, boolean, string] {
  const i = value.indexOf(sep);
  return i < 0 ? [value, false, ""] : [value.slice(0, i), true, value.slice(i + sep.length)];
}

export function loadServiceAuthConfig(env: Record<string, string | undefined> = process.env): ServiceAuthConfig {
  const get = (name: string) => (env[name] ?? "").trim();

  const serviceId = get("SERVICE_ID");
  if (serviceId && !ID.test(serviceId))
    throw new ServiceAuthConfigError("SERVICE_ID must be a service id (lower-case letters, digits and -), such as sb or web.");

  const secret = get("SERVICE_SECRET") || null;
  if (secret !== null && !SECRET.test(secret))
    throw new ServiceAuthConfigError("SERVICE_SECRET must be at least 32 random bytes in base64url (no '.').");

  const allowed = new Map<string, Buffer>();
  entries(get("ALLOWED_CALLERS")).forEach((entry, i) => {
    const [cid, sep, rest] = partition(entry, ":");
    const id = cid.trim();
    const digest = rest.trim().toLowerCase();
    if (!sep || !ID.test(id) || !HEX64.test(digest) || allowed.has(id))
      throw new ServiceAuthConfigError(
        `ALLOWED_CALLERS entry ${i + 1} must be <service-id>:<sha256 hex of its secret>, each id once.`
      );
    allowed.set(id, Buffer.from(digest, "hex"));
  });

  const publicKeys = new Map<string, KeyObject>();
  entries(get("USER_TOKEN_PUBLIC_KEY")).forEach((entry, i) => {
    const [k, sep, rest] = partition(entry, ":");
    const kid = k.trim();
    let key: KeyObject | null = null;
    if (sep && ID.test(kid) && !publicKeys.has(kid)) {
      const bytes = raw32(rest.trim());
      try {
        key = bytes ? createPublicKey({ key: Buffer.concat([SPKI_ED25519, bytes]), format: "der", type: "spki" }) : null;
      } catch {
        key = null;
      }
    }
    if (!key)
      throw new ServiceAuthConfigError(
        `USER_TOKEN_PUBLIC_KEY entry ${i + 1} must be <service-id>:<base64url raw 32-byte Ed25519 public key>, each id once.`
      );
    publicKeys.set(kid, key);
  });

  let signingKey: KeyObject | null = null;
  const seed = get("USER_TOKEN_SIGNING_KEY");
  if (seed) {
    const bytes = raw32(seed);
    try {
      signingKey = bytes
        ? createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, bytes]), format: "der", type: "pkcs8" })
        : null;
    } catch {
      signingKey = null;
    }
    if (!signingKey) throw new ServiceAuthConfigError("USER_TOKEN_SIGNING_KEY must be a base64url raw 32-byte Ed25519 seed.");
  }

  const legacy = get("LEGACY_INTERNAL_AUTH").toLowerCase() || "accept";
  if (legacy !== "accept" && legacy !== "off") throw new ServiceAuthConfigError("LEGACY_INTERNAL_AUTH must be accept or off.");

  const runners = env.TRUSTED_RUNNERS;
  const trustedRunners = new Set(entries(runners !== undefined ? runners : "watcher,bot"));
  if (Array.from(trustedRunners).some((r) => !ID.test(r)))
    throw new ServiceAuthConfigError("TRUSTED_RUNNERS must be a comma-separated list of service ids.");

  if (!serviceId && (secret || allowed.size || publicKeys.size || signingKey))
    throw new ServiceAuthConfigError(
      "SERVICE_ID is required with SERVICE_SECRET, ALLOWED_CALLERS, USER_TOKEN_PUBLIC_KEY or USER_TOKEN_SIGNING_KEY."
    );

  const legacySecrets = new Map<string, string[]>();
  for (const [header, names] of Object.entries(LEGACY_PAIRS)) {
    const found = names.map((k) => env[k]).filter((v): v is string => Boolean(v));
    if (found.length) legacySecrets.set(header, found);
  }
  return {
    serviceId,
    allowed,
    publicKeys,
    signingKey,
    secret,
    legacy,
    legacySecrets,
    trustedRunners,
    legacyOutbound: env.SAMWISE_INTERNAL_SECRET || null,
  };
}

let cached: { key: string; cfg: ServiceAuthConfig } | null = null;

/** This process's configuration (process.env), parsed once and again only when one of its variables changes. */
export function serviceAuthConfig(): ServiceAuthConfig {
  const key = JSON.stringify(CONFIG_VARS.map((k) => process.env[k] ?? null));
  if (!cached || cached.key !== key) cached = { key, cfg: loadServiceAuthConfig(process.env) };
  return cached.cfg;
}

// ---------- outbound ----------

/** A user-context token for one receiver (`audience`), valid for 120 s, signed with this service's key. */
export async function mintUserToken(
  audience: ServiceId,
  user: UserClaims,
  opts: { now?: number; jti?: string; cfg?: ServiceAuthConfig } = {}
): Promise<string> {
  const cfg = opts.cfg ?? serviceAuthConfig();
  if (!cfg.signingKey || !cfg.serviceId)
    throw new ServiceAuthConfigError("USER_TOKEN_SIGNING_KEY (and SERVICE_ID) are required to mint a user token.");
  const iat = Math.floor(opts.now ?? Date.now() / 1000);
  const claims: JWTPayload & Record<string, unknown> = {
    iss: cfg.serviceId,
    sub: user.userId,
    org: user.orgId,
    plan: user.plan,
    aud: audience,
    jti: opts.jti ?? randomUUID(),
    iat,
    exp: iat + TOKEN_LIFETIME_S,
  };
  if (user.fuid) claims.fuid = user.fuid;
  return new SignJWT(claims).setProtectedHeader({ alg: "EdDSA", kid: cfg.serviceId, typ: "JWT" }).sign(cfg.signingKey);
}

/**
 * Headers for one call to `audience`: X-Service-Auth when this service has a credential; X-User-Context, a token minted
 * for `audience` now (tokens are single-use: call this for every request, retries included), when acting for `user`
 * and the receiver holds user-token keys (not analyzer, webtool, argus or pine); and X-Internal-Auth while
 * SAMWISE_INTERNAL_SECRET is set. Before the cut-over (only the legacy secret configured) no token is minted; a
 * credential without a signing key throws, rather than send the call without its user.
 */
export async function serviceHeaders(
  audience: ServiceId,
  user?: UserClaims,
  cfg: ServiceAuthConfig = serviceAuthConfig()
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (cfg.serviceId && cfg.secret) out["X-Service-Auth"] = `${cfg.serviceId}.${cfg.secret}`;
  if (user && !NO_USER_TOKENS.has(audience) && (cfg.signingKey || cfg.secret)) {
    out["X-User-Context"] = await mintUserToken(audience, user, { cfg });
  }
  if (cfg.legacyOutbound) out["X-Internal-Auth"] = cfg.legacyOutbound;
  return out;
}

/** Whether today's identity headers (X-User-Id, X-User-Email, X-Gaiin-Org) still go out: exactly while
 *  SAMWISE_INTERNAL_SECRET is set. */
export function legacyIdentityEnabled(cfg: ServiceAuthConfig = serviceAuthConfig()): boolean {
  return Boolean(cfg.legacyOutbound);
}

// ---------- inbound ----------

/** jti values seen by this process, each kept until its token can no longer verify (at least 125 s). */
class Replay {
  private seen = new Map<string, number>();
  private nextPrune = 0;

  firstUse(key: string, now: number, until: number): boolean {
    if (now >= this.nextPrune || now < this.nextPrune - 3600) {
      this.seen.forEach((t, k) => {
        if (t <= now) this.seen.delete(k);
      });
      this.nextPrune = now + 5;
    }
    if ((this.seen.get(key) ?? 0) > now) return false;
    this.seen.set(key, until);
    return true;
  }
}

/** legacy_auth path=<path>, at most once a minute per path. */
class LegacyLog {
  private last = new Map<string, number>();

  note(path: string): void {
    const t = performance.now();
    const prev = this.last.get(path);
    if (prev !== undefined && t - prev < LEGACY_LOG_EVERY_MS) return;
    if (this.last.size > 4096)
      this.last.forEach((s, p) => {
        if (t - s >= LEGACY_LOG_EVERY_MS) this.last.delete(p);
      });
    this.last.set(path, t);
    console.info(`legacy_auth path=${path}`);
  }
}

let replay = new Replay();
let legacyLog = new LegacyLog();

/** Also resets the legacy-log throttle. */
export function resetReplayCacheForTests(): void {
  replay = new Replay();
  legacyLog = new LegacyLog();
}

const serviceInvalid = () => new AuthError(401, "service_auth_invalid", "Send a valid X-Service-Auth.");
const userInvalid = () => new AuthError(401, "user_context_required", "Send a valid X-User-Context for this service.");
const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

function verifiedCaller(cfg: ServiceAuthConfig, presented: string): string | null {
  const [sid, sep, secret] = partition(presented.trim(), ".");
  const expected = sep && secret ? cfg.allowed.get(sid) : undefined;
  if (!expected) return null;
  return timingSafeEqual(digest(secret), expected) ? sid : null;
}

/** A legacy header carrying one of its own secrets (constant time; empty values never match). */
function legacyOk(cfg: ServiceAuthConfig, headers: Headers): boolean {
  if (cfg.legacy !== "accept") return false;
  let ok = false;
  cfg.legacySecrets.forEach((secrets, name) => {
    const provided = headers.get(name);
    if (provided) for (const s of secrets) ok = timingSafeEqual(digest(provided), digest(s)) || ok;
  });
  return ok;
}

const isTime = (v: unknown): v is number => typeof v === "number";
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The token's user, when it was minted by the verified caller (kid == iss == caller) for this service (aud ==
 *  SERVICE_ID, a string), is within its 120 s life (5 s leeway on iat, nbf and exp) and has not been seen before. */
async function verifyUser(cfg: ServiceAuthConfig, caller: string, token: string, now: number): Promise<UserContext> {
  let claims: JWTPayload;
  try {
    const header = decodeProtectedHeader(token);
    const kid = header.kid;
    const key = typeof kid === "string" ? cfg.publicKeys.get(kid) : undefined;
    if (header.alg !== "EdDSA" || kid !== caller || !key || !cfg.serviceId) throw userInvalid();
    // Signature (EdDSA only), and jose's own time checks with the same leeway; then every rule against `now` below.
    ({ payload: claims } = await jwtVerify(token, key, {
      algorithms: ["EdDSA"],
      audience: cfg.serviceId,
      clockTolerance: LEEWAY_S,
      currentDate: new Date(Math.floor(now) * 1000),
    }));
  } catch {
    throw userInvalid();
  }
  const { iat, exp, nbf } = claims;
  const fuid = (claims as Record<string, unknown>).fuid;
  const c = claims as Record<string, unknown>;
  if (
    c.aud !== cfg.serviceId ||
    c.iss !== caller ||
    !isTime(iat) ||
    !isTime(exp) ||
    !(exp - iat > 0 && exp - iat <= TOKEN_LIFETIME_S) ||
    iat > now + LEEWAY_S ||
    exp + LEEWAY_S <= now ||
    (Object.prototype.hasOwnProperty.call(c, "nbf") && (!isTime(nbf) || nbf > now + LEEWAY_S)) ||
    !nonEmpty(c.sub) ||
    !nonEmpty(c.org) ||
    !nonEmpty(c.plan) ||
    !nonEmpty(c.jti) ||
    (fuid !== undefined && fuid !== null && typeof fuid !== "string")
  )
    throw userInvalid();
  if (!replay.firstUse(`${caller}:${c.jti}`, now, Math.max(now + REPLAY_WINDOW_S, exp + LEEWAY_S))) throw userInvalid();
  return { userId: c.sub, orgId: c.org, plan: c.plan, issuer: caller, jti: c.jti, fuid: (fuid as string | null | undefined) || null };
}

/**
 * Who is calling, and for which user. A valid X-Service-Auth names the caller; a present X-User-Context must then
 * verify. Without a valid X-Service-Auth, a legacy header gets in while LEGACY_INTERNAL_AUTH=accept (so a caller sending
 * both works before this service knows it). Throws AuthError (401 service_auth_invalid or user_context_required).
 */
export async function authenticate(
  headers: Headers,
  cfg: ServiceAuthConfig = serviceAuthConfig(),
  now: number = Date.now() / 1000,
  path = ""
): Promise<Authn> {
  const presented = headers.get("x-service-auth");
  const caller = presented ? verifiedCaller(cfg, presented) : null;
  if (caller === null) {
    if (legacyOk(cfg, headers)) {
      legacyLog.note(path);
      return { caller: null, user: null, legacy: true, trustedRunner: false };
    }
    throw serviceInvalid();
  }
  const token = headers.get("x-user-context");
  const user = token ? await verifyUser(cfg, caller, token.trim(), now) : null;
  return { caller, user, legacy: false, trustedRunner: cfg.trustedRunners.has(caller) };
}

/** Only these callers (the legacy path passes while it is accepted). */
export function requireCaller(authn: Authn, ...ids: string[]): void {
  if (authn.legacy || (authn.caller !== null && ids.includes(authn.caller))) return;
  throw new AuthError(403, "caller_not_allowed", "This service may not call this route.");
}

/** The user a request acts for: the token's sub; else the id the caller names, but only on the legacy path or from a
 *  trusted runner. */
export function userIdFor(authn: Authn, claimed: string | null | undefined): string {
  if (authn.user) return authn.user.userId;
  if ((authn.legacy || authn.trustedRunner) && typeof claimed === "string" && claimed) return claimed;
  throw new AuthError(401, "user_context_required", "Send X-User-Context for the user this call acts for.");
}
