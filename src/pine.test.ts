// What PineTS does, pinned. Three of these are not opinions about our code:
// they are behaviours of the runtime that cost real debugging to find, and a
// version bump that changes any of them should fail here rather than in a
// strategy report.
//
//   bun test
import { expect, test } from "bun:test";
import { runPine, type InputCandle } from "./pine.ts";

/** Deterministic bars with a slow swing, so RSI actually crosses. */
function bars(n = 400, step = 86400): InputCandle[] {
  const out: InputCandle[] = [];
  for (let i = 0; i < n; i++) {
    const base = 100 + 20 * Math.sin(i / 18) + i * 0.02;
    const wob = ((i * 7919) % 13) / 13 - 0.5;
    const open = base + wob;
    const close = base + 0.6 * Math.sin(i / 3) + wob;
    out.push({
      time: 1700000000 + i * step,
      open, close,
      high: Math.max(open, close) + 0.5,
      low: Math.min(open, close) - 0.5,
      volume: 1000 + ((i * 31) % 500),
    });
  }
  return out;
}

const RSI_BODY = `
r = ta.rsi(close, 14)
if ta.crossover(r, 35)
    strategy.entry("L", strategy.long)
if ta.crossunder(r, 65)
    strategy.close("L")
plot(r, "rsi")`;

function strategySrc(args: string): string {
  return `//@version=6\nstrategy("t", ${args})\n${RSI_BODY}`;
}

test("an indicator gets plots and no strategy block", async () => {
  const r = await runPine(
    `//@version=6\nindicator("EMA", overlay=true)\nplot(ta.ema(close, 21), "EMA")`,
    bars(),
  );
  expect(r.ok).toBe(true);
  expect(r.strategy).toBeUndefined();
  expect(r.plots.map((p) => p.name)).toContain("EMA");
});

test("a strategy gets a ledger of trades", async () => {
  const r = await runPine(
    strategySrc("initial_capital=100000, default_qty_type=strategy.fixed, default_qty_value=10"),
    bars(),
  );
  expect(r.ok).toBe(true);
  const s = r.strategy!;
  expect(s.orders_filled).toBeGreaterThan(0);
  expect(s.trades_closed).toBe(s.trades.filter((t) => t.status === "closed").length);
  expect(s.wins + s.losses).toBeLessThanOrEqual(s.trades_closed);
  // seconds, like every other time in this contract
  expect(s.trades[0]!.entry_time).toBeLessThan(2_000_000_000);
  expect(s.trades[0]!.entry_time).toBeGreaterThan(1_000_000_000);
  expect(s.net_profit_pct).toBeCloseTo((s.net_profit / s.initial_capital) * 100, 6);
});

test("syminfo exists, so a stop one tick below a low does not take the run down", async () => {
  // `low - syminfo.mintick` is ordinary generated Pine. Handed a bare array of
  // candles PineTS has no symbol at all and it threw "undefined is not an
  // object", losing the whole script.
  const r = await runPine(
    `//@version=6\nstrategy("t", initial_capital=100000)\n` +
      `if ta.crossover(ta.rsi(close, 14), 35)\n` +
      `    strategy.entry("L", strategy.long)\n` +
      `    strategy.exit("x", from_entry="L", stop=low - syminfo.mintick, limit=close * 1.02)\n` +
      `plot(syminfo.mintick, "tick")`,
    bars(),
    { market: { symbol: "NSE:RELIANCE", mintick: 0.05 } },
  );
  expect(r.ok).toBe(true);
  expect(r.error).toBeUndefined();
  expect(r.plots.find((p) => p.name === "tick")!.data[0]!.value).toBeCloseTo(0.05, 6);
  expect(r.strategy!.orders_filled).toBeGreaterThan(0);
});

test("an order for the whole account is refused when the price gaps up, and that is said", async () => {
  // As on TradingView: the size comes from the signal candle's close, so a
  // higher open costs more than the account has.
  const signal = (args: string) => `//@version=6\nstrategy("t", initial_capital=100000, ${args})\nif bar_index == 10\n    strategy.entry("L", strategy.long)\n`;
  const whole = "default_qty_type=strategy.percent_of_equity, default_qty_value=100";
  const refused = await runPine(signal(whole), weekdays({ gap: 2 }));
  expect(refused.strategy!.orders_filled).toBe(0);
  expect(refused.warnings.some((w) => w.includes("placed no orders"))).toBe(true);
  expect(refused.warnings.some((w) => w.includes("for the whole account"))).toBe(true);

  for (const args of [whole.replace("100", "95"), `${whole}, margin_long=0, margin_short=0`]) {
    const filled = await runPine(signal(args), weekdays({ gap: 2 }));
    expect(filled.strategy!.orders_filled).toBe(1);
    expect(filled.warnings).toEqual([]);
  }
});

test("the timeframe comes from the candles when the caller does not say", async () => {
  // It decides `time_close` and every session built-in, and a caller plotting
  // an indicator has no reason to think about it.
  const hourly = await runPine(
    `//@version=6\nindicator("tf")\nplot(timeframe.isminutes ? 1 : 0, "isminutes")`,
    bars(100, 3600),
  );
  expect(hourly.plots.find((p) => p.name === "isminutes")!.data.at(-1)!.value).toBe(1);

  const daily = await runPine(
    `//@version=6\nindicator("tf")\nplot(timeframe.isdaily ? 1 : 0, "isdaily")`,
    bars(100, 86400),
  );
  expect(daily.plots.find((p) => p.name === "isdaily")!.data.at(-1)!.value).toBe(1);
});

test("a script that does not compile comes back as ok:false, not a throw", async () => {
  const r = await runPine(`//@version=6\nindicator("x")\nplot(ta.nosuchthing(close))`, bars(50));
  expect(r.ok).toBe(false);
  expect(r.error).toBeTruthy();
  expect(r.strategy).toBeUndefined();
});

test("no candles is an error about the request, not a crash", async () => {
  const r = await runPine(`//@version=6\nindicator("x")\nplot(close)`, []);
  expect(r.ok).toBe(false);
  expect(r.error).toContain("No candles");
});

/** Weekday candles opening at 9:15 in India from Monday 1 January 2024, each a rupee above the last. */
function weekdays({ n = 60, gap = 0 }: { n?: number; gap?: number } = {}): InputCandle[] {
  const out: InputCandle[] = [];
  for (let time = 1704080700; out.length < n; time += 86400) {
    if ([0, 6].includes(new Date(time * 1000).getUTCDay())) continue;
    const open = 100 + out.length + gap;
    out.push({ time, open, high: open + 3, low: open - 1, close: open + (gap ? -gap : 2), volume: 1000 });
  }
  return out;
}

/** 15 minute candles of `days` weekdays, 9:15 to 15:30, closing at 1, 2, 3... */
function quarterHours(days: number): InputCandle[] {
  let close = 0;
  return weekdays({ n: days }).flatMap((day) => Array.from({ length: 25 }, (_, i) => {
    close += 1;
    return { time: day.time + i * 900, open: close, high: close, low: close, close, volume: 10 };
  }));
}

const ONE_SHARE = "initial_capital=100000, default_qty_type=strategy.fixed, default_qty_value=1, margin_long=0, margin_short=0";
const strategy = (body: string, args = "") => `//@version=6\nstrategy("t", ${ONE_SHARE}${args})\n${body}`;
const indicator = (body: string) => `//@version=6\nindicator("t")\n${body}`;
const BUY_ON_10 = `if bar_index == 10\n    strategy.entry("L", strategy.long)\n`;
const values = async (source: string, candles: InputCandle[] = weekdays()) => {
  const r = await runPine(source, candles, { market: { symbol: "NSE:SBIN" } });
  expect(r.error).toBeUndefined();
  return r.plots[0]?.data.map((p) => p.value) ?? [];
};
const total = (v: number[]) => v.reduce((a, b) => a + b, 0);
const trades = async (source: string, candles: InputCandle[] = weekdays()) => {
  const r = await runPine(source, candles, { market: { symbol: "NSE:SBIN" } });
  expect(r.error).toBeUndefined();
  return r.strategy!.trades.map((t) => [t.entry_price, t.exit_price]);
};

// Each of these gave a wrong result on PineTS 0.9.34 without saying so.
test("an order fills at the signal candle's close when the script asks for it", async () => {
  const body = `${BUY_ON_10}if bar_index == 12\n    strategy.close("L")\n`;
  expect(await trades(strategy(body))).toEqual([[111, 113]]);
  expect(await trades(strategy(body, ", process_orders_on_close=true"))).toEqual([[112, 114]]);
});

test("the account's own numbers can be read anywhere, and one candle back", async () => {
  expect(await trades(strategy(`${BUY_ON_10}if strategy.position_size > 0
    if bar_index - strategy.opentrades.entry_bar_index(0) >= 4
        strategy.close("L")
`))).toEqual([[111, 116]]);
  expect(total(await values(strategy(`${BUY_ON_10}plot(strategy.position_size > 0 and strategy.position_size[1] == 0 ? 1 : 0)`)))).toBe(1);
  expect(total(await values(strategy(`${BUY_ON_10}plot(strategy.opentrades == 0 ? 1 : 0)`)))).toBe(11);
});

test("a waiting stop order is replaced by the next one of its name, and fills at the open after a gap", async () => {
  expect(await trades(strategy(`if bar_index == 10 or bar_index == 11
    strategy.entry("L", strategy.long, stop=120.5)
`, ", pyramiding=5"))).toEqual([[120.5, null]]);
  expect(await trades(strategy(`if bar_index == 10\n    strategy.entry("L", strategy.long, stop=110.5)\n`))).toEqual([[111, null]]);
});

test("a daily chart gives a script its weekly and monthly candles", async () => {
  // Mon 1 to Fri 5 January close at 102 to 106; the week after ends at 111.
  const lastWeek = (what: string) => values(indicator(
    `plot(request.security(syminfo.tickerid, "W", ${what}, lookahead=barmerge.lookahead_on))`));
  expect((await lastWeek("close[1]")).slice(0, 6)).toEqual([106, 106, 106, 106, 106, 111]);
  expect((await lastWeek("ta.sma(close, 1)[1]")).slice(0, 6)).toEqual([106, 106, 106, 106, 106, 111]);
  expect((await lastWeek("high")).slice(0, 6)).toEqual([107, 107, 107, 107, 107, 112]);
  // 23 trading days in January, and the first of February is the 24th.
  expect((await values(indicator(`plot(request.security(syminfo.tickerid, "M", close[1], lookahead=barmerge.lookahead_on))`)))[0]).toBe(124);
});

test("an intraday chart gives a script its daily and hourly candles", async () => {
  const day = await values(indicator(`plot(request.security(syminfo.tickerid, "D", high[1], lookahead=barmerge.lookahead_on))`), quarterHours(3));
  expect([day[0], day[24], day[25]]).toEqual([25, 25, 50]);
  // Hours count from 9:15, so the first ends with its fourth candle.
  const hour = await values(indicator(`plot(request.security(syminfo.tickerid, "60", close, lookahead=barmerge.lookahead_on))`), quarterHours(1));
  expect(hour.slice(0, 5)).toEqual([4, 4, 4, 4, 8]);
});

test("what the candles can't make is empty and is named", async () => {
  for (const [asked, named] of [[`"NSE:NIFTY", "D"`, "NIFTY"], [`syminfo.tickerid, "5"`, `"5"`]] as const) {
    const r = await runPine(indicator(`plot(request.security(${asked}, close))\nplot(close)`), weekdays(), { market: { symbol: "NSE:SBIN" } });
    expect(r.ok).toBe(true);
    expect(r.plots).toHaveLength(1);
    expect(r.warnings.join()).toContain(named);
  }
});

test("Heikin Ashi candles are not the chart's own", async () => {
  const ha = await values(indicator(`plot(request.security(ticker.heikinashi(syminfo.tickerid), timeframe.period, close))`));
  expect(ha.slice(0, 2)).toEqual([(100 + 103 + 99 + 102) / 4, (101 + 104 + 100 + 103) / 4]);
});

test("a candle closes on the minute, and a day with its session", async () => {
  const clock = `plot(hour(time_close, "Asia/Kolkata") * 100 + minute(time_close, "Asia/Kolkata"))`;
  expect(new Set(await values(indicator(clock)))).toEqual(new Set([1530]));
  const intraday = await values(indicator(clock), quarterHours(1));
  expect([intraday[0], intraday[22], intraday[24]]).toEqual([930, 1500, 1530]);
  expect((await values(indicator(`plot(timeframe.period == "1D" ? 1 : 0)`))).at(-1)).toBe(1);
});
