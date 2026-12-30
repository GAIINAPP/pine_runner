/**
 * Candles as PineTS wants them: each with the time it closes, and gathered into
 * the larger timeframes a script asks for with `request.security`.
 *
 * A caller sends one stock's candles in one timeframe. A script on a daily chart
 * may still ask for the weekly close, and that can be built from what is here.
 * Smaller candles and other symbols can't, and saying so is better than handing
 * back the chart's own candles under another name.
 */

export interface InputCandle {
  time: number; // UNIX seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface Kline {
  openTime: number; // milliseconds, like closeTime
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

export interface Clock {
  timezone: string;
  /** "0915-1530"; anything else (such as "24x7") has no closing time. */
  session: string;
}

const MINUTE = 60_000;
const DAY_MINUTES = 1440;

/** Minutes in a Pine timeframe within the day, or null for a day and longer. */
function minutesOf(timeframe: string): number | null {
  return /^\d+$/.test(timeframe) ? Number(timeframe) : null;
}

/** A Pine timeframe in its full spelling: "D" and "1D" are the same thing. */
function spelled(timeframe: string): string {
  const t = timeframe.trim().toUpperCase();
  return /^[DWM]$/.test(t) ? `1${t}` : t;
}

/** The exchange's own calendar day (days since 1970) and minute of the day. */
function localClock(timezone: string): (ms: number) => { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
  });
  return (ms) => {
    const p: Record<string, number> = {};
    for (const { type, value } of parts.formatToParts(ms)) p[type] = Number(value);
    return { day: Date.UTC(p.year!, p.month! - 1, p.day!) / 86_400_000, minute: p.hour! * 60 + p.minute! };
  };
}

function sessionOf(session: string): { opens: number; closes: number } | null {
  const m = session.match(/^(\d\d)(\d\d)-(\d\d)(\d\d)/);
  if (!m) return null;
  const [opens, closes] = [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])];
  return closes > opens ? { opens, closes } : null;
}

/**
 * The candles with their closing times. Pine's `time_close` is the end of the
 * candle, and of the session for a daily one: a script that squares off "when
 * the 3:00 PM candle starts" compares it with 15:00 exactly.
 */
export function withCloseTimes(candles: InputCandle[], timeframe: string, clock: Clock): Kline[] {
  const at = localClock(clock.timezone);
  const session = sessionOf(clock.session);
  const minutes = minutesOf(timeframe);
  const daily = spelled(timeframe) === "1D";
  return candles.map((c, i) => {
    const openTime = Math.round(c.time * 1000);
    const next = candles[i + 1];
    // A week or a month ends where the next one begins.
    let closeTime = minutes === null && !daily && next ? Math.round(next.time * 1000)
      : openTime + (minutes ?? DAY_MINUTES) * MINUTE;
    if (session && (daily || minutes !== null)) {
      const end = openTime + (session.closes - at(openTime).minute) * MINUTE;
      if (daily) closeTime = end;
      else if (end > openTime) closeTime = Math.min(closeTime, end);
    }
    return { openTime, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, closeTime };
  });
}

/**
 * Which larger candle a moment belongs to, or null when these candles can't make
 * that timeframe. Intraday candles are counted from the session's open, weeks
 * from Monday, as TradingView does.
 */
function groupOf(from: string, to: string, clock: Clock): ((ms: number) => number) | null {
  const at = localClock(clock.timezone);
  const small = minutesOf(from);
  const large = minutesOf(to);
  if (large !== null) {
    if (small === null || large <= small || large % small !== 0) return null;
    const opens = sessionOf(clock.session)?.opens ?? 0;
    return (ms) => { const { day, minute } = at(ms); return day * DAY_MINUTES + Math.floor((minute - opens) / large); };
  }
  const month = (day: number) => { const d = new Date(day * 86_400_000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
  if (to === "1D") return small === null ? null : (ms) => at(ms).day;
  // 1 January 1970 was a Thursday.
  if (to === "1W") return small === null && from !== "1D" ? null : (ms) => Math.floor((at(ms).day + 3) / 7);
  const months = to.match(/^(1|3|6|12)M$/);
  if (months) return small === null && from !== "1D" ? null : (ms) => Math.floor(month(at(ms).day) / Number(months[1]));
  return null;
}

/** `candles` gathered into `to`, or null when they can't be. */
export function gathered(candles: Kline[], from: string, to: string, clock: Clock): Kline[] | null {
  if (spelled(from) === spelled(to)) return candles;
  const group = groupOf(spelled(from), spelled(to), clock);
  if (!group) return null;
  const out: Kline[] = [];
  let current: number | null = null;
  for (const c of candles) {
    const key = group(c.openTime);
    const last = out[out.length - 1];
    if (last && key === current) {
      last.high = Math.max(last.high, c.high);
      last.low = Math.min(last.low, c.low);
      last.close = c.close;
      last.volume += c.volume;
      last.closeTime = c.closeTime;
    } else {
      out.push({ ...c });
      current = key;
    }
  }
  return out;
}

/** The same candles drawn as Heikin Ashi, for `ticker.heikinashi(...)`. */
export function heikinAshi(candles: Kline[]): Kline[] {
  let open = 0;
  let close = 0;
  return candles.map((c, i) => {
    open = i === 0 ? (c.open + c.close) / 2 : (open + close) / 2;
    close = (c.open + c.high + c.low + c.close) / 4;
    return { ...c, open, close, high: Math.max(c.high, open, close), low: Math.min(c.low, open, close) };
  });
}
