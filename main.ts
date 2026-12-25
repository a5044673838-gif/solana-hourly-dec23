// solana-hourly-dec23 — hourly bars-replay bot (agent-fun/bars-replay/v1).
//
// Strategy (written from scratch for this entry):
//   Cross-sectional relative strength with a market-regime throttle. Every
//   bar the bot records each symbol's close. From the close history it
//   builds, per symbol, 12h/24h relative strength, an EMA trend check, and
//   the realised hourly volatility. Strength is divided by volatility so a
//   calm steady climber outranks a jumpy one, and a short-term extension
//   penalty (a 6h spike far above the 24h pace) pushes the bot to buy
//   pullbacks inside a trend rather than chase hourly tops, which hourly
//   crypto bars tend to fade.
//
//   Only symbols with a positive score, positive short momentum and price
//   above their slow EMA are candidates; the best four get target weights
//   proportional to score, each capped well under the 25% weight cap. Total
//   exposure is scaled by market breadth (the share of symbols with positive
//   12h momentum): broad strength means near-full investment, broad weakness
//   means mostly cash, which is how the bot tries to beat buy-and-hold in a
//   falling tape instead of riding it down.
//
//   Risk exits run every bar, independent of rebalancing: a trailing stop
//   from the highest close since entry and a hard stop versus average cost.
//   Rebalancing uses a hysteresis band and a per-symbol cooldown so the bot
//   does not churn fees on noise. Early in the window (short history) it
//   stages in at reduced exposure and scales up as the history deepens,
//   which also spreads entries over several bars.
//
//   Deterministic: no clock, no randomness, no environment reads; ties break
//   by symbol name. Missing or malformed bars are skipped, never traded on.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

interface Sym {
  closes: number[];
  peak: number; // highest close while held (0 when flat)
  lastOrderSeq: number;
  bannedUntilSeq: number;
}

const MAX_WEIGHT = 0.235; // stay clear of the 0.25 cap after price drift
const TOP_N = 4;
const BAND = 0.06; // rebalance only when |target - current| > 7% of equity
const COOLDOWN = 12; // bars between orders on the same symbol
const STOP_BAN = 14; // bars a stopped-out symbol stays out of the candidate set
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 600;
const STOP_SLIPPAGE_BPS = 1000;

const syms = new Map<string, Sym>();
let ordersSent = 0;
let tradableBars = 0;
let lastRebalanceBar = -100;

function getSym(symbol: string): Sym {
  let s = syms.get(symbol);
  if (!s) {
    s = { closes: [], peak: 0, lastOrderSeq: -100, bannedUntilSeq: -1 };
    syms.set(symbol, s);
  }
  return s;
}

function ema(closes: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = closes[0]!;
  for (let i = 1; i < closes.length; i++) e = closes[i]! * k + e * (1 - k);
  return e;
}

/** Return over `lookback` bars, or over all history if shorter; null if too short. */
function ret(closes: number[], lookback: number): number | null {
  const n = closes.length;
  if (n < 3) return null;
  const back = Math.min(lookback, n - 1);
  const past = closes[n - 1 - back]!;
  if (!(past > 0) || !Number.isFinite(past)) return null;
  return closes[n - 1]! / past - 1;
}

/** Realised hourly volatility (stdev of log returns) over the last `window` bars. */
function vol(closes: number[], window: number): number {
  const n = closes.length;
  const start = Math.max(1, n - window);
  const rs: number[] = [];
  for (let i = start; i < n; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rs.push(Math.log(b / a));
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((x, y) => x + y, 0) / rs.length;
  const varr = rs.reduce((x, y) => x + (y - mean) * (y - mean), 0) / rs.length;
  const v = Math.sqrt(varr);
  return Number.isFinite(v) && v > 0 ? v : 0.01;
}

interface Signal {
  symbol: string;
  score: number;
  mom6: number;
  mom12: number;
  mom24: number;
  volH: number;
  trendOk: boolean;
}

function signal(symbol: string, closes: number[]): Signal | null {
  const m6 = ret(closes, 6);
  const m12 = ret(closes, 12);
  const m24 = ret(closes, 24);
  if (m6 === null || m12 === null || m24 === null) return null;
  const v = vol(closes, 24);
  const strength = 0.6 * m24 + 0.4 * m12;
  const extension = Math.max(0, m6 - m24 / 4);
  // Scale by the volatility expected over the strength horizon (~24h).
  const score = (strength - 0.5 * extension) / (v * Math.sqrt(24) + 0.002);
  const price = closes[closes.length - 1]!;
  const trendOk = closes.length < 10 ? m12 > 0 : price > ema(closes, 18) * 0.995;
  if (!Number.isFinite(score)) return null;
  return { symbol, score, mom6: m6, mom12: m12, mom24: m24, volH: v, trendOk };
}

await runBars({
  onBatch(state, batch) {
    // Record this batch's bars (one close per symbol per bar).
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      if (!Number.isFinite(close) || close <= 0) continue;
      const s = getSym(bar.symbol);
      s.closes.push(close);
      if (s.closes.length > 200) s.closes.shift();
      fresh.add(bar.symbol);
    }

    if (state.warmingUp) return [];
    tradableBars++;

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // Current weights and peak tracking.
    const weight = new Map<string, number>();
    for (const [symbol, pos] of state.positions) {
      weight.set(symbol, Number(state.value(symbol, pos.qty)) / equity);
      const s = getSym(symbol);
      const closes = s.closes;
      const last = closes[closes.length - 1];
      if (last !== undefined && last > s.peak) s.peak = last;
    }
    for (const [symbol, s] of syms) {
      if (!state.positions.has(symbol)) s.peak = 0;
    }

    const signals: Signal[] = [];
    for (const meta of state.hello.symbols) {
      const s = syms.get(meta.symbol);
      if (!s || !fresh.has(meta.symbol)) continue;
      const sig = signal(meta.symbol, s.closes);
      if (sig) signals.push(sig);
    }
    if (signals.length === 0) return [];

    // Market regime: breadth of positive 24h momentum.
    const breadth = signals.filter((s) => s.mom24 > 0).length / signals.length;
    const history = Math.max(...signals.map((s) => syms.get(s.symbol)!.closes.length));
    const stageIn = history < 8 ? 0.55 : history < 14 ? 0.8 : 1;
    const exposure = (breadth >= 0.7 ? 0.95 : breadth >= 0.55 ? 0.8 : breadth >= 0.4 ? 0.45 : breadth >= 0.25 ? 0.2 : 0.08) * stageIn;

    // Target weights: best TOP_N positive, trend-ok candidates, score-weighted.
    const candidates = signals
      .filter(
        (s) =>
          s.score > 0 &&
          s.mom12 > -0.02 &&
          s.mom24 > -0.03 &&
          s.trendOk &&
          state.seq > (syms.get(s.symbol)?.bannedUntilSeq ?? -1),
      )
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, TOP_N);
    const target = new Map<string, number>();
    // Square-root score weights: rank matters, but target weights stay calm
    // enough that ordinary score wobble does not trigger rebalancing churn.
    const scoreSum = candidates.reduce((x, c) => x + Math.sqrt(c.score), 0);
    if (scoreSum > 0) {
      for (const c of candidates) {
        target.set(c.symbol, Math.min(MAX_WEIGHT, (exposure * Math.sqrt(c.score)) / scoreSum));
      }
      // Redistribute any weight lost to the per-symbol cap to uncapped names.
      let placed = [...target.values()].reduce((x, y) => x + y, 0);
      for (const c of candidates) {
        if (placed >= exposure) break;
        const cur = target.get(c.symbol)!;
        const add = Math.min(MAX_WEIGHT - cur, exposure - placed);
        if (add > 0) {
          target.set(c.symbol, cur + add);
          placed += add;
        }
      }
    }

    const sigBy = new Map(signals.map((s) => [s.symbol, s]));
    // If the window is well along and few orders have been sent, tighten the
    // band so the bot still reaches a meaningful number of trades.
    const band = tradableBars > 40 && ordersSent < 8 ? 0.03 : BAND;
    const rebalanceDue = tradableBars - lastRebalanceBar >= 12;
    if (rebalanceDue) lastRebalanceBar = tradableBars;

    // 1) Risk exits and trims (sells first; their proceeds fund later bars).
    for (const [symbol, pos] of [...state.positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (!fresh.has(symbol)) continue;
      const s = getSym(symbol);
      const closes = s.closes;
      const last = closes[closes.length - 1]!;
      const sig = sigBy.get(symbol);
      const v = sig ? sig.volH : vol(closes, 24);
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const trailLimit = Math.max(0.05, Math.min(0.1, 4 * v));
      const trailingStop = s.peak > 0 && last < s.peak * (1 - trailLimit);
      const hardStop = cost > 0 && value < cost * 0.92;
      const tgt = target.get(symbol) ?? 0;
      const cur = weight.get(symbol) ?? 0;

      let sellFrac = 0;
      let stop = false;
      if (trailingStop || hardStop) {
        sellFrac = 1;
        stop = true;
      } else if (rebalanceDue && cur - tgt > band && state.seq - s.lastOrderSeq >= COOLDOWN) {
        sellFrac = Math.min(1, (cur - tgt) / cur);
      }
      if (sellFrac <= 0) continue;
      const qty = sellFrac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(sellFrac * 1e6))) / 1_000_000n;
      if (qty <= 0n) continue;
      if (sellFrac < 0.999 && value * sellFrac < minNotional * 2) continue;
      orders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: stop ? STOP_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
      });
      s.lastOrderSeq = state.seq;
      if (sellFrac >= 0.999) s.peak = 0;
      if (stop) s.bannedUntilSeq = state.seq + STOP_BAN;
    }

    // 2) Buys toward target, limited by cash on hand (sell proceeds from this
    //    same reply do not fund buys) and by the weight cap room.
    let cashLeft = rebalanceDue ? Number(state.cash) * 0.99 : 0;
    const buys = candidates
      .map((c) => ({ symbol: c.symbol, gap: (target.get(c.symbol) ?? 0) - (weight.get(c.symbol) ?? 0) }))
      .filter((b) => b.gap > band && fresh.has(b.symbol))
      .sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
    for (const b of buys) {
      const s = getSym(b.symbol);
      if (state.seq - s.lastOrderSeq < COOLDOWN) continue;
      const room = Number(state.weightRoom(b.symbol));
      const want = Math.min(b.gap * equity, room, cashLeft);
      if (!(want >= minNotional * 2)) continue;
      const notional = BigInt(Math.floor(want));
      orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= want;
      s.lastOrderSeq = state.seq;
    }

    const capped = orders.slice(0, state.hello.caps.max_orders_per_bar);
    ordersSent += capped.length;
    return capped;
  },
});
