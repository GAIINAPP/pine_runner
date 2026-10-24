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

test("an order for the whole account is rejected, and the emptiness is flagged", async () => {
  // The trap this contract's `orders_filled` exists for. Identical scripts:
  // 100% of equity fills nothing, 10% fills several, and PineTS warns about
  // neither, so an unflagged report would read as a flat but valid backtest.
  const whole = await runPine(
    strategySrc("initial_capital=100000, default_qty_type=strategy.percent_of_equity, default_qty_value=100"),
    bars(),
  );
  expect(whole.ok).toBe(true);
  expect(whole.strategy!.orders_filled).toBe(0);
  expect(whole.warnings.some((w) => w.includes("placed no orders"))).toBe(true);

  const tenth = await runPine(
    strategySrc("initial_capital=100000, default_qty_type=strategy.percent_of_equity, default_qty_value=10"),
    bars(),
  );
  expect(tenth.strategy!.orders_filled).toBeGreaterThan(0);

  // and the same full-equity size funds itself once the margin requirement is
  // the zero TradingView scripts assume
  const margined = await runPine(
    strategySrc("initial_capital=100000, default_qty_type=strategy.percent_of_equity, " +
                "default_qty_value=100, margin_long=0, margin_short=0"),
    bars(),
  );
  expect(margined.strategy!.orders_filled).toBeGreaterThan(0);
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

test("warns that process_orders_on_close is ignored by this runtime", async () => {
  // Measured: a signal at bar_index 10 fills at bar 11's open with the flag
  // and without it. The flag is parsed and never read, so a caller reading
  // the script would believe something untrue about every entry price.
  const candles = Array.from({ length: 20 }, (_, i) => ({
    time: 1700000000 + i * 86400,
    open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 10,
  }));
  const source = `//@version=6
strategy("t", overlay=true, process_orders_on_close=true, initial_capital=100000, default_qty_type=strategy.fixed, default_qty_value=1, margin_long=0, margin_short=0)
if bar_index == 10
    strategy.entry("L", strategy.long)
`;
  const out = await runPine(source, candles);
  expect(out.ok).toBe(true);
  expect(out.strategy?.orders_filled).toBe(1);
  // The fill is the next bar's open, not bar 10's close of 110.5.
  expect(out.strategy?.trades[0]?.entry_price).toBe(111);
  expect(out.warnings.some((w) => w.includes("ignores process_orders_on_close"))).toBe(true);
});
