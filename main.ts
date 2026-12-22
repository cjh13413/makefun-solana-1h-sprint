// Bot: dip-buy (RSI oversold + 6h drop), long only, deterministic.
// Strategy in one sentence: buy only a sharp dip when RSI is deeply oversold
// (a beaten-down asset that usually bounces within hours); sell the whole
// position at +5% take-profit, -2.5% stop-loss, after 24 bars, or when
// EMA(21) crosses back above EMA(8). The EMA trend entry was tested and
// switched off: it lost money in local grading.
// Rules (all read from closes already seen, never future bars, no randomness,
// no clock, no network):
//   - Dip entry: 6h return <= -2% AND Wilder RSI(14) <= 30, on a symbol not held.
//   - Trend entry: off (USE_EMA_ENTRY = false).
//   - Exit (whole position): value >= 105% of cost, or <= 97.5% of cost,
//     or held >= 24 bars, or EMA(21) crosses above EMA(8).
//   - Stake: equity / 4 per buy (the 25% weight cap), capped by cash left in the reply.
//   - Orders: sells first, then buys in universe order, at most max_orders_per_bar.
//   - Slippage cap 100 bps per order, as in the house baselines.
// Indicators are seeded during warm-up batches too (orders are suppressed there),
// exactly like the house baselines, so the first tradable bar already has history.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts` with
// this directory mounted at /bot; vendor/makefun-bars.ts is a byte-identical copy
// of the kit's sdk/makefun-bars.ts.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const RSI_BARS = 14;
const RSI_ENTRY_MAX = 30;
const DROP_LOOKBACK = 6;
const DROP_MAX = -0.02; // 6h return at or below -2%
const FAST_BARS = 8;
const SLOW_BARS = 21;
/** Take-profit +5%: worth 21/20 of its cost. */
const ROI = [21n, 20n] as const;
/** Stop-loss -2.5%: worth 39/40 of its cost. */
const STOP = [39n, 40n] as const;
const MAX_HOLD_BARS = 24;
const MAX_SLIPPAGE_BPS = 100;
const USE_EMA_ENTRY = false;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  closes: number[];
  fast: Ema;
  slow: Ema;
  /** fast - slow after the symbol's bar before this one, once both are set. */
  gap: number | null;
  /** The same after this bar. */
  now: number | null;
  /** Wilder RSI state. */
  first: number[];
  gain: number | null;
  loss: number | null;
  last: number | null;
}

const series = new Map<string, Series>();
/** Decision-bar seq at which each held symbol was bought. */
const entrySeq = new Map<string, number>();

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      closes: [],
      fast: { span: FAST_BARS, warm: [], value: null },
      slow: { span: SLOW_BARS, warm: [], value: null },
      gap: null,
      now: null,
      first: [],
      gain: null,
      loss: null,
      last: null,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  s.closes.push(c);
  stepEma(s.fast, c);
  stepEma(s.slow, c);
  s.gap = s.now;
  s.now = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;
  if (s.last !== null) {
    const change = c - s.last;
    if (s.gain === null || s.loss === null) {
      s.first.push(change);
      if (s.first.length === RSI_BARS) {
        s.gain = s.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_BARS;
        s.loss = s.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_BARS;
      }
    } else {
      const up = change > 0 ? change : 0;
      const down = change < 0 ? -change : 0;
      s.gain = (s.gain * (RSI_BARS - 1) + up) / RSI_BARS;
      s.loss = (s.loss * (RSI_BARS - 1) + down) / RSI_BARS;
    }
  }
  s.last = c;
  return s;
}

function rsi(s: Series): number | null {
  if (s.gain === null || s.loss === null) return null;
  const moved = s.gain + s.loss;
  return moved === 0 ? 50 : (100 * s.gain) / moved;
}

function sixHourReturn(s: Series): number | null {
  const n = s.closes.length;
  if (n <= DROP_LOOKBACK) return null;
  const then = s.closes[n - 1 - DROP_LOOKBACK];
  const now = s.closes[n - 1];
  return then === 0 ? null : now / then - 1;
}

function exits(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }, seq: number, downCross: boolean): boolean {
  if (downCross) return true;
  const heldSince = entrySeq.get(symbol);
  if (heldSince !== undefined && seq - heldSince >= MAX_HOLD_BARS) return true;
  const value = state.value(symbol, held.qty);
  return value * ROI[1] >= held.cost * ROI[0] || value * STOP[1] <= held.cost * STOP[0];
}

await runBars({
  onBatch(state, batch) {
    const crossUp = new Set<string>();
    const downCross = new Set<string>();
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const s = push(bar);
      fresh.add(bar.symbol);
      if (s.gap === null || s.now === null) continue;
      if (s.now > 0 && s.gap <= 0) crossUp.add(bar.symbol);
      if (s.now < 0 && s.gap >= 0) downCross.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (exits(state, symbol, held, batch.seq, downCross.has(symbol))) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }
      const dip =
        (() => {
          const r = sixHourReturn(s);
          const rsiV = rsi(s);
          return r !== null && rsiV !== null && r <= DROP_MAX && rsiV <= RSI_ENTRY_MAX;
        })();
      if (dip || (USE_EMA_ENTRY && crossUp.has(symbol))) entries.push(symbol);
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const stake = state.equity / 4n;
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let slice = stake < byWeight ? stake : byWeight;
    let cash = state.cash;
    for (const symbol of entries) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      const amount = cash < slice ? cash : slice;
      if (amount === 0n || amount < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      entrySeq.set(symbol, batch.seq);
      cash -= amount;
    }
    return orders;
  },
});
