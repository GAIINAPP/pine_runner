/**
 * Scrubbing: sensitive keys are dropped, secret-looking text is redacted.
 * The TS twin of python/gaiin_monitoring/_scrub.py; keep the two in step.
 *
 * As a fail-safe, `scrubProps` also runs `scrubText` on every string value, so a
 * long digit run (12 to 19 digits) is redacted wherever it appears. Send numeric
 * ids and timestamps as numbers, not strings.
 *
 * Text also loses email addresses (`[email]`) and Indian mobile numbers
 * (`[phone]`): ten digits starting 6 to 9, written whole, 5-5, 3-3-4 or 4-3-3
 * with single spaces or hyphens, optionally after `+91`, `91` or `0`. A digit
 * run glued to a letter, `_`, `.` or `-` is not a phone number, so UUIDs,
 * timestamps, decimals and order ids keep their digits. Any other bare 10-digit
 * number starting 6 to 9 in text is redacted too (a byte size, a volume, an id
 * in a path): send such values as numbers, which are never scrubbed. The email
 * trait the browser's identifyUser sends uses `scrubSecretsOnly` instead.
 *
 * Keys with a whole segment of `body`, `headers`, `query` or `cookie(s)` are
 * dropped, so name metrics `payload_bytes`, `response_bytes`, `query_ms` and so on.
 *
 * Every pattern runs in linear time on hostile input. Known differences from Python:
 * - No regex literal uses lookbehind: Safari before 16.4 cannot parse one, and this
 *   file is shared with the browser. The named-secret pattern builds its
 *   lookbehind at run time and has an exact fallback; the bare-JWT pattern
 *   captures its start character instead (same result).
 * - JS `\w`, `\b` and `\d` are ASCII, Python's are Unicode. So TS redacts a
 *   little more after a non-ASCII letter (`étoken=x`, `éeyJ…`) and a little less
 *   for non-ASCII digit runs, `phc_` followed by non-ASCII word characters and
 *   case-folded names (`paſſword=`). None of these is a realistic secret shape.
 */

export const REDACTED = "[redacted]";
export const EMAIL = "[email]";
export const PHONE = "[phone]";

const SENSITIVE_SEGMENTS: ReadonlySet<string> = new Set([
  "token",
  "secret",
  "password",
  "key",
  "authorization",
  "otp",
  "pan",
  "aadhaar",
  "upi",
  "card",
  // HTTP request material that is never sent: headers, cookies, query strings, bodies.
  "cookie",
  "cookies",
  "headers",
  "body",
  "query",
  "querystring",
]);

const CAMEL_1 = /([a-z0-9])([A-Z])/g;
const CAMEL_2 = /([A-Z]+)([A-Z][a-z])/g;
const SPLIT = /[_\-.\s]+/;

// The named-secret pattern, after its "not after [\w-]" start condition.
// Optional quotes around name and value; a name may carry an identifier prefix
// (access_token, client-secret, jwtToken); `authorization` may be followed by a
// scheme word (Kite: `token key:secret`, or `Basic`/`Bearer`). Bare `code` takes
// no prefix, so `status_code=404` survives.
const NAMED_BODY =
  String.raw`["']?([a-z0-9_-]*(?:token|secret|password|(?:api|secret|private)[_-]?key` +
  String.raw`|authorization|otp)|code)["']?\s*(?:=|:|%3d)\s*` +
  String.raw`(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?` +
  String.raw`|(?:(?:token|bearer|basic)\s+)?[^\s&,;"']+)`;

// Primary form: a lookbehind, exactly as in Python. It is built at run time, so
// an engine without lookbehind (Safari before 16.4) throws here, not at parse
// time, and gets the fallback below.
function buildLookbehind(): RegExp | null {
  try {
    return new RegExp(String.raw`(?<![\w-])` + NAMED_BODY, "gi");
  } catch {
    return null;
  }
}
const NAMED_LOOKBEHIND = buildLookbehind();

// Fallback form: the start character is captured as group 1 instead.
const NAMED_PREFIXED_SOURCE = String.raw`(^|[^\w-])` + NAMED_BODY;

/**
 * The named-secret pass without lookbehind, with the same result as the
 * lookbehind pass. The text is never rescanned: after each match the search
 * resumes on its last character, so that character can serve as the start
 * character of a glued next name (`password="x"token="y"`), and nothing after
 * a match is ever consumed.
 */
function redactNamedWithoutLookbehind(s: string): string {
  const re = new RegExp(NAMED_PREFIXED_SOURCE, "gi");
  let out = "";
  let last = 0;
  for (let m = re.exec(s); m !== null; m = re.exec(s)) {
    const nameStart = m.index + (m[1] ?? "").length;
    out += s.slice(last, nameStart) + `${m[2] ?? ""}=${REDACTED}`;
    last = m.index + m[0].length;
    re.lastIndex = last - 1;
  }
  return out + s.slice(last);
}

function redactNamed(s: string): string {
  return NAMED_LOOKBEHIND !== null
    ? s.replace(NAMED_LOOKBEHIND, `$1=${REDACTED}`)
    : redactNamedWithoutLookbehind(s);
}

const PATTERNS_BEFORE_NAMED: ReadonlyArray<readonly [RegExp, string]> = [
  [/bearer\s+\S+/gi, REDACTED],
  [/(^|[^\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+/g, `$1${REDACTED}`],
  [/\bph[cx]_\w+/g, REDACTED],
  [/\bgsso\.\S+/g, REDACTED],
  // Card numbers written in groups: 4-4-4-(1 to 4)[-(1 to 3)], so 13 to 19
  // digits, or Amex/Diners 4-6-(4 or 5); each gap one space or dash. Before the
  // named pass, so `token=4111 1111 1111 1111` loses the whole number.
  [/\b\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{1,4}(?:[ -]\d{1,3})?\b|\b\d{4}[ -]\d{6}[ -]\d{4,5}\b/g, REDACTED],
];

// Start characters are captured, not looked behind, with the same classes as Python.
// Contact details: emails before phones, so `9876543210@gmail.com` is one email.
const CONTACT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // The start must not follow a local-part character: unanchored, a long run
  // without `@` is quadratic.
  [/(^|[^A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, `$1${EMAIL}`],
  // Before the 12 to 19 digit rule, so `919876543210` is a phone.
  [
    /(^|[^A-Za-z0-9_.-])(?:(?:\+91|91|0)[ -]?)?[6-9](?:[0-9]{9}|[0-9]{4}[ -][0-9]{5}|[0-9]{2}[ -][0-9]{3}[ -][0-9]{4}|[0-9]{3}[ -][0-9]{3}[ -][0-9]{3})(?![A-Za-z0-9_-]|\.[0-9])/g,
    `$1${PHONE}`,
  ],
];

// A 12 to 19 digit run next to `-` or a word character is not a card number (it
// may be the last segment of a UUID).
const LONG_DIGITS: readonly [RegExp, string] = [/(^|[^\w-])\d{12,19}(?![\w-])/g, `$1${REDACTED}`];

function scrubWith(s: string, named: (t: string) => string, contacts: boolean): string {
  let out = s;
  for (const [pattern, replacement] of PATTERNS_BEFORE_NAMED) out = out.replace(pattern, replacement);
  out = named(out);
  if (contacts) for (const [pattern, replacement] of CONTACT_PATTERNS) out = out.replace(pattern, replacement);
  return out.replace(LONG_DIGITS[0], LONG_DIGITS[1]);
}

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DIGITS = /^\d+$/;
const LONG = /^[A-Za-z0-9_-]{16,}$/;

/**
 * True when any whole word segment of the key is a sensitive word.
 *
 * Segments split on `_`, `-`, `.` and camelCase, so `api_key`, `accessToken` and
 * `PAN` match while `company`, `group_id`, `input_tokens` and `span` do not.
 */
export function isSensitiveKey(key: string): boolean {
  const spaced = key.replace(CAMEL_1, "$1_$2").replace(CAMEL_2, "$1_$2");
  return spaced.split(SPLIT).some((seg) => seg !== "" && SENSITIVE_SEGMENTS.has(seg.toLowerCase()));
}

export function scrubText(s: string): string {
  return scrubWith(s, redactNamed, true);
}

/**
 * scrubText without the email and phone rules: secrets only. For the person
 * property the browser's identifyUser sets on purpose (the email trait).
 */
export function scrubSecretsOnly(s: string): string {
  return scrubWith(s, redactNamed, false);
}

/** For tests: scrubText as an engine without lookbehind runs it. */
export function __scrubTextWithoutLookbehind(s: string): string {
  return scrubWith(s, redactNamedWithoutLookbehind, true);
}

function scrubValue(v: unknown): unknown {
  if (typeof v === "string") return scrubText(v);
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(scrubValue);
  const toJSON = (v as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === "function") return scrubValue(toJSON.call(v));
  return scrubProps(v as Record<string, unknown>);
}

export function scrubProps(p: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (k === "__proto__") continue;
    // PostHog's own `$` properties (e.g. `$group_key`) are not secrets; values still scrubbed.
    if (!k.startsWith("$") && isSensitiveKey(k)) continue;
    out[k] = scrubValue(v);
  }
  return out;
}

export function stripUrl(u: string): string {
  const cuts = [u.indexOf("?"), u.indexOf("#")].filter((i) => i >= 0);
  return cuts.length > 0 ? u.slice(0, Math.min(...cuts)) : u;
}

export function normalizeRoute(path: string): string {
  return path
    .split("/")
    .map((p) => (p !== "" && (UUID.test(p) || DIGITS.test(p) || LONG.test(p)) ? ":id" : p))
    .join("/");
}
