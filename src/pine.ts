// Execute Pine Script over supplied OHLCV candles via PineTS and return the
// plotted series in a chart-ready shape. This module is the only place that
// touches the AGPL PineTS runtime; everything the caller sees is plain JSON.
import { PineTS } from "pinets";
import { gathered, heikinAshi, withCloseTimes, type InputCandle, type Kline } from "./candles.ts";

export type { InputCandle } from "./candles.ts";

export interface PlotPoint {
  /** UNIX SECONDS (lightweight-charts UTCTimestamp). */
  time: number;
  value: number;
  /** Per-bar colour when the plot's `color=` varies (e.g. SuperTrend); null
   *  when the bar carried no colour. The UI segments the line by this. */
  color?: string | null;
}

export interface PlotSeries {
  name: string;
  /** Hex colour Pine assigned (e.g. "#2196F3"), or null to let the UI pick. */
  color: string | null;
  data: PlotPoint[];
}

/** One closed or still-open position from the broker emulator. */
export interface BacktestTrade {
  /** UNIX SECONDS, like PlotPoint.time. */
  entry_time: number;
  entry_price: number;
  exit_time: number | null;
  exit_price: number | null;
  /** SIGNED, as Pine returns it: positive is long, negative is short. */
  size: number;
  profit: number | null;
  status: "open" | "closed";
}

/**
 * What the broker emulator did, present only when the script declared
 * `strategy(...)`. An indicator has no trades and gets no such block.
 *
 * `orders_filled` is the first thing a caller should read. PineTS rejects an
 * order it cannot fund WITHOUT a warning, so a script can run cleanly, plot
 * correctly and take no trades at all. Zero here means the run proved nothing,
 * and reporting its (empty) metrics as a backtest would be a lie.
 */
export interface BacktestResult {
  title: string;
  initial_capital: number;
  orders_filled: number;
  trades_closed: number;
  trades_open: number;
  wins: number;
  losses: number;
  net_profit: number;
  net_profit_pct: number;
  gross_profit: number;
  gross_loss: number;
  max_drawdown: number;
  max_drawdown_pct: number;
  sharpe: number | null;
  buy_and_hold_pct: number | null;
  equity: number;
  trades: BacktestTrade[];
  /** True when `trades` was capped; the counts above still cover every trade. */
  trades_truncated: boolean;
}

export interface RunResult {
  ok: boolean;
  /** True => plots belong on the price pane; false => their own oscillator pane. */
  overlay: boolean;
  plots: PlotSeries[];
  warnings: string[];
  /** Present only for a `strategy(...)` script. */
  strategy?: BacktestResult;
  error?: string;
}

const MAX_CANDLES = 6000;
const MAX_TRADES_RETURNED = 500;

/**
 * What the script is told about its instrument.
 *
 * PineTS reads this from the data provider's `getSymbolInfo`. Handed a bare
 * array of candles it has none, and then `syminfo.mintick`, which ordinary
 * generated Pine uses to put a stop one tick below a low, throws
 * "undefined is not an object" and takes the whole run with it. The timezone
 * matters just as much and fails more quietly: `hour`, `dayofweek` and every
 * session built-in are computed in it, so a strategy that squares off at 15:15
 * reads the clock in the wrong place when it is wrong.
 *
 * The defaults describe an NSE equity, because that is what this service is
 * asked about; a caller that knows better passes its own.
 */
export interface Market {
  /** "RELIANCE", or "NSE:RELIANCE": whatever the chart would call it. */
  symbol?: string;
  /** Pine timeframe string: "5", "60", "1D". Inferred from the candles if absent. */
  timeframe?: string;
  /** IANA zone the instrument trades in. */
  timezone?: string;
  /** Smallest price increment. */
  mintick?: number;
  /** Trading session, Pine's own spelling: "0915-1530". */
  session?: string;
  currency?: string;
}

const NSE: Required<Market> = {
  symbol: "NSE:UNKNOWN",
  timeframe: "1D",
  timezone: "Asia/Kolkata",
  mintick: 0.05,
  session: "0915-1530",
  currency: "INR",
};

/** Pine's timeframe string for a spacing in seconds, as TradingView spells it. */
function timeframeOf(candles: InputCandle[]): string | undefined {
  if (candles.length < 3) return undefined;
  const gaps: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const d = candles[i]!.time - candles[i - 1]!.time;
    if (d > 0) gaps.push(d);
  }
  if (gaps.length === 0) return undefined;
  gaps.sort((a, b) => a - b);
  // The median, not the mean: an overnight or weekend gap is many times a bar
  // and would drag any average far past the real spacing.
  const secs = gaps[Math.floor(gaps.length / 2)]!;
  if (secs % 604800 === 0) return `${secs / 604800}W`;
  if (secs % 86400 === 0) return `${secs / 86400}D`;
  if (secs % 60 === 0) return String(secs / 60);
  return undefined;
}

/**
 * A provider over candles already in hand. PineTS asks it for the chart's own
 * candles and for whatever `request.security` names; what these candles can't
 * make is noted in `missing` and comes back empty, so the script sees na.
 */
function providerFor(candles: Kline[], market: Required<Market>, missing: Set<string>) {
  const ticker = market.symbol.split(":").at(-1)!;
  const info: Record<string, unknown> = {
    ticker,
    tickerid: market.symbol,
    main_tickerid: market.symbol,
    prefix: market.symbol.includes(":") ? market.symbol.split(":")[0]! : "",
    description: market.symbol,
    type: "stock",
    currency: market.currency,
    basecurrency: market.currency,
    timezone: market.timezone,
    session: market.session,
    mintick: market.mintick,
    minmove: 1,
    pricescale: Math.round(1 / market.mintick),
    pointvalue: 1,
    mincontract: 1,
    volumetype: "base",
    country: "",
    root: "",
    isin: "",
    industry: "",
    sector: "",
    current_contract: "",
    expiration_date: 0,
  };
  return {
    getMarketData: async (tickerId: string, timeframe: string) => {
      const [name, style] = String(tickerId).split(";") as [string, string?];
      if (name.split(":").at(-1) !== ticker) {
        missing.add(`${name}'s candles`);
        return [];
      }
      const found = gathered(candles, market.timeframe, String(timeframe), market);
      if (!found) {
        missing.add(`candles of timeframe "${timeframe}"`);
        return [];
      }
      return style === "heikinashi" ? heikinAshi(found) : found;
    },
    getSymbolInfo: async () => info,
    configure: () => {},
  };
}
const DEFAULT_TIMEOUT_MS = 12_000;

/**
 * Pine's `indicator(...)` defaults to overlay=false (its own pane) and
 * `strategy(...)` defaults to overlay=true (on price). An explicit
 * `overlay=true|false` argument, when present, wins.
 */
function detectOverlay(source: string): boolean {
  const m = source.match(/overlay\s*=\s*(true|false)/i);
  if (m) return m[1]!.toLowerCase() === "true";
  return /\bstrategy\s*\(/.test(source);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Pine execution timed out after ${ms}ms`)),
      ms,
    );
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function isDrawingKey(name: string): boolean {
  return name.startsWith("__") && name.endsWith("__");
}

function num(v: any, fallback: number | null = null): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/**
 * The broker emulator's ledger, flattened to plain JSON. Returns undefined for
 * an indicator, which has no ledger.
 *
 * Only the fields a caller can act on are carried over. PineTS keeps a lot more
 * state (pending orders, per-lot bracket prices, risk rules), and passing it
 * through would make the contract a copy of PineTS's internals, which is
 * exactly what the HTTP boundary exists to avoid.
 */
function backtest(ctx: any): BacktestResult | undefined {
  const s = ctx?.strategy;
  if (!s || !s.config) return undefined;

  const closed: any[] = Array.isArray(s.closedtrades) ? s.closedtrades : [];
  const open: any[] = Array.isArray(s.opentrades) ? s.opentrades : [];
  const all = [...closed, ...open];
  const capital = num(s.initial_capital, 0)!;
  const net = num(s.netprofit, 0)!;

  const trades: BacktestTrade[] = all
    .slice(-MAX_TRADES_RETURNED)
    .map((t) => ({
      // PineTS stores trade times in milliseconds; the rest of this contract
      // is in seconds, so convert rather than hand the caller two units.
      entry_time: Math.floor((num(t?.entry_time, 0) as number) / 1000),
      entry_price: num(t?.entry_price, 0)!,
      exit_time: t?.exit_time == null ? null : Math.floor(num(t.exit_time, 0)! / 1000),
      exit_price: num(t?.exit_price),
      size: num(t?.size, 0)!,
      profit: num(t?.profit),
      status: t?.status === "open" ? "open" : "closed",
    }));

  return {
    title: String(s.config.title ?? ""),
    initial_capital: capital,
    orders_filled: all.length,
    trades_closed: closed.length,
    trades_open: open.length,
    wins: num(s.wintrades, 0)!,
    losses: num(s.losstrades, 0)!,
    net_profit: net,
    net_profit_pct: capital ? (net / capital) * 100 : 0,
    gross_profit: num(s.grossprofit, 0)!,
    gross_loss: num(s.grossloss, 0)!,
    max_drawdown: num(s.max_drawdown, 0)!,
    max_drawdown_pct: num(s.max_drawdown_percent_value, 0)!,
    sharpe: num(s.sharpe_ratio),
    buy_and_hold_pct: num(s.buy_and_hold_per_gain),
    equity: num(s.equity, capital)!,
    trades,
    trades_truncated: all.length > MAX_TRADES_RETURNED,
  };
}

/** Whether a strategy puts all it has into each order, with no margin to fall back on. */
function wholeAccount(config: any): boolean {
  return config.default_qty_type === "percent_of_equity" && Number(config.default_qty_value) >= 100 &&
    config.process_orders_on_close !== true && Number(config.margin_long ?? 100) >= 100;
}

/** Run `source` over `candles`; never throws — failures come back as ok:false. */
export async function runPine(
  source: string,
  candles: InputCandle[],
  opts: { timeoutMs?: number; market?: Market } = {},
): Promise<RunResult> {
  const warnings: string[] = [];

  if (typeof source !== "string" || source.trim().length === 0) {
    return { ok: false, overlay: false, plots: [], warnings, error: "Empty Pine source." };
  }
  if (!Array.isArray(candles) || candles.length === 0) {
    return { ok: false, overlay: false, plots: [], warnings, error: "No candles supplied." };
  }
  if (candles.length > MAX_CANDLES) {
    warnings.push(`Truncated to the last ${MAX_CANDLES} candles.`);
    candles = candles.slice(-MAX_CANDLES);
  }

  const market: Required<Market> = {
    ...NSE,
    timeframe: timeframeOf(candles) ?? NSE.timeframe,
    ...Object.fromEntries(
      Object.entries(opts.market ?? {}).filter(([, v]) => v != null && v !== ""),
    ),
  };

  // PineTS wants oldest→newest, with times in milliseconds.
  const pineCandles = withCloseTimes(candles, market.timeframe, market);
  const missing = new Set<string>();
  let result: any;
  try {
    // The provider form is untyped in pinets, hence the cast.
    const pineTS = new (PineTS as any)(
      providerFor(pineCandles, market, missing), market.symbol, market.timeframe,
      pineCandles.length);
    result = await withTimeout(pineTS.run(source), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  } catch (e) {
    const error = e instanceof Error ? e.message : "Pine execution failed.";
    return { ok: false, overlay: detectOverlay(source), plots: [], warnings, error };
  }

  const plotsObj: Record<string, any> = result?.plots ?? {};
  const plots: PlotSeries[] = [];

  for (const [name, series] of Object.entries(plotsObj)) {
    if (isDrawingKey(name)) continue; // labels/lines/boxes/tables — not line plots
    const raw: any[] = Array.isArray(series?.data) ? series.data : Array.isArray(series) ? series : [];
    if (raw.length === 0) continue;

    let color: string | null = null;
    const byTime = new Map<number, { value: number; color: string | null }>();
    for (const pt of raw) {
      const c = typeof pt?.options?.color === "string" ? pt.options.color : null;
      if (color == null && c) color = c;
      const tMs = typeof pt?.time === "number" ? pt.time : null;
      const v = typeof pt?.value === "number" ? pt.value : null;
      if (tMs == null || v == null || !Number.isFinite(v)) continue;
      byTime.set(Math.floor(tMs / 1000), { value: v, color: c }); // last write wins per bar
    }
    if (byTime.size === 0) continue;

    const data = Array.from(byTime, ([time, o]) => ({
      time,
      value: o.value,
      color: o.color,
    })).sort((a, b) => a.time - b.time);
    plots.push({ name, color, data });
  }

  const rawWarnings = result?.warnings;
  if (Array.isArray(rawWarnings)) {
    for (const w of rawWarnings) {
      const msg = typeof w === "string" ? w : w?.message;
      if (msg) warnings.push(String(msg));
    }
  }

  const strategy = backtest(result);

  if (plots.length === 0 && !warnings.length && !strategy) {
    warnings.push("The script produced no plottable series (only labels/tables/shapes, or all values were na).");
  }
  if (missing.size) {
    warnings.push(
      `The script also asks for ${[...missing].join(" and ")}, which can't be ` +
      "made from the candles of this chart: those values are empty (na) here.");
  }
  if (strategy && wholeAccount(result.strategy.config)) {
    warnings.push(
      "Each order is for the whole account. When the next candle opens above the " +
      "signal candle's close, the money doesn't cover it and the order is refused, " +
      "as on TradingView, so some trades may be missing. A smaller size, such as " +
      "95% of equity, avoids that.");
  }
  if (strategy && strategy.orders_filled === 0) {
    // Said here because the metrics below it are all zero and look like a
    // flat-but-valid backtest. They are not a backtest at all.
    warnings.push("The strategy placed no orders over these candles, so its metrics are empty rather than flat.");
  }

  return { ok: true, overlay: detectOverlay(source), plots, warnings,
           ...(strategy ? { strategy } : {}) };
}
