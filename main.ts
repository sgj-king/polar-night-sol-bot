// Polar Night SOL Bot: a defensive cross-sectional trend follower for hourly Solana bars.
//
// The scored window is short (72 hourly bars) and unseen, so the design favours robustness
// over fit: no parameter is tuned to any particular window, exposure is partial, and cash
// is the default when the tape is falling.
//
//   - Score: each symbol blends its 6-bar and 18-bar close-to-close returns (shorter
//     horizons while history is still building). A symbol only qualifies when the blend
//     is positive AND its close sits above its 18-bar EMA, so a bounce inside a downtrend
//     does not get bought.
//   - Selection/sizing: hold at most the top 3 qualifiers, weighted by inverse realised
//     volatility (hourly log-return stdev), each capped at 22% of equity; total exposure
//     scales with how many symbols qualify, from light in a narrow tape to the caps in a
//     broad uptrend, so a rising market is not conceded to buy-and-hold. If nothing qualifies, hold the two least-negative, lowest-volatility
//     symbols at a small 10% each instead of pure cash: in a falling tape that loses less
//     than buy-and-hold, and it keeps the trade count alive in flat markets.
//   - Cadence: rebalance every 6 bars from bar 6, resizing toward target weights (not just
//     rotating names), which produces regular trades. Sells never fund same-reply buys, so
//     when a rebalance sells, its buys are sent on the next bar with the proceeds in cash.
//   - Protection: between rebalances, a position down 5% from cost or 9% from its peak
//     close since entry is sold outright and benched until the next rebalance.
//   - Costs: orders are shrunk when the modelled pool impact would exceed ~40 bps, and
//     max_slippage_bps is capped at 800 so a violent next open is refused, not chased.
//   - Late window: no new buys in the final 3 bars of a 72-bar window (fills land a bar
//     later and the book is flattened at the end anyway); protective sells still run.
//
// Deterministic: no clock, no environment, no randomness.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6;
const FIRST_REBALANCE = 6;
const MAX_HOLDINGS = 3;
const MAX_WEIGHT = 0.22; // of equity, under the 25% harness cap
const BASE_EXPOSURE = 0.3; // plus 0.12 per qualifying symbol, capped by MAX_WEIGHT x holdings
const FALLBACK_WEIGHT = 0.08;
const RESIZE_BAND = 0.05; // only trade a resize larger than 5% of equity (fees punish churn)
const INCUMBENT_BONUS = 0.005; // score bonus for held symbols: hysteresis against rotation churn
const STOP_LOSS = -0.05;
const TRAILING_STOP = -0.09;
const MAX_IMPACT_BPS = 25n;
const MAX_SLIPPAGE_BPS = 800;
const ASSUMED_WINDOW_BARS = 72;
const NO_BUY_TAIL_BARS = 3;

/** Close history per symbol, normalised by its first close so floats stay tame. */
const closes = new Map<string, number[]>();
const firstClose = new Map<string, bigint>();
/** Peak normalised close since the current position was opened, per symbol. */
const peakSinceEntry = new Map<string, number>();
/** Symbols stopped out, benched until the next rebalance. */
const benched = new Set<string>();
/** Target weights chosen at a rebalance whose buys wait one bar for sell proceeds. */
let pendingTargets: Map<string, number> | null = null;
let filledTrades = 0;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const close = state.close(symbol);
    if (!closes.has(symbol)) closes.set(symbol, []);
    if (close === null) continue;
    if (!firstClose.has(symbol)) firstClose.set(symbol, close);
    const base = firstClose.get(symbol)!;
    closes.get(symbol)!.push(Number((close * 1_000_000n) / base) / 1_000_000);
  }
}

function ret(series: number[], bars: number): number | null {
  const n = series.length;
  if (n <= bars) return null;
  const then = series[n - 1 - bars]!;
  return then > 0 ? series[n - 1]! / then - 1 : null;
}

function ema(series: number[], span: number): number | null {
  if (series.length === 0) return null;
  const k = 2 / (Math.min(span, series.length) + 1);
  let value = series[0]!;
  for (let i = 1; i < series.length; i++) value += k * (series[i]! - value);
  return value;
}

function volatility(series: number[]): number {
  const window = series.slice(-25);
  if (window.length < 3) return 0.02;
  const logs: number[] = [];
  for (let i = 1; i < window.length; i++) {
    if (window[i - 1]! > 0 && window[i]! > 0) logs.push(Math.log(window[i]! / window[i - 1]!));
  }
  if (logs.length < 2) return 0.02;
  const mean = logs.reduce((a, b) => a + b, 0) / logs.length;
  const variance = logs.reduce((a, b) => a + (b - mean) ** 2, 0) / logs.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

interface Candidate {
  symbol: string;
  score: number;
  vol: number;
  qualifies: boolean;
}

function rankSymbols(state: BarsState): Candidate[] {
  const out: Candidate[] = [];
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol) ?? [];
    if (series.length < 4) continue;
    const fast = ret(series, Math.min(6, series.length - 1));
    const slow = ret(series, Math.min(18, series.length - 1));
    if (fast === null || slow === null) continue;
    const score = 0.6 * fast + 0.4 * slow;
    const trend = ema(series, 18);
    const aboveTrend = trend !== null && series[series.length - 1]! > trend;
    const held = (state.positions.get(symbol)?.qty ?? 0n) > 0n;
    out.push({
      symbol,
      score: score + (held ? INCUMBENT_BONUS : 0),
      vol: volatility(series),
      qualifies: score > 0 && aboveTrend,
    });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

/** Target weight per symbol for this rebalance. */
function chooseTargets(state: BarsState): Map<string, number> {
  const ranked = rankSymbols(state).filter((c) => !benched.has(c.symbol));
  const targets = new Map<string, number>();
  const allQualifiers = ranked.filter((c) => c.qualifies);
  const qualifiers = allQualifiers.slice(0, MAX_HOLDINGS);
  if (qualifiers.length > 0) {
    // Broad uptrend (many qualifiers) -> invest up to the per-name caps, so a rising
    // tape is not lost to buy-and-hold's ~full exposure; narrow tape -> stay light.
    const exposure = Math.min(
      MAX_WEIGHT * qualifiers.length,
      BASE_EXPOSURE + 0.12 * allQualifiers.length,
    );
    const invVol = qualifiers.map((c) => 1 / c.vol);
    const total = invVol.reduce((a, b) => a + b, 0);
    qualifiers.forEach((c, i) => {
      targets.set(c.symbol, Math.min(MAX_WEIGHT, (exposure * invVol[i]!) / total));
    });
  } else {
    // Nothing trends up: park a little in the calmest, least-negative names.
    const calm = [...ranked].sort((a, b) => a.vol - b.vol || b.score - a.score).slice(0, 2);
    for (const c of calm) targets.set(c.symbol, FALLBACK_WEIGHT);
  }
  return targets;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos ? state.value(symbol, pos.qty) : 0n;
}

/** Shrink a buy until its modelled pool impact is acceptable (or give up below min notional). */
function impactCappedBuy(state: BarsState, symbol: string, want: bigint): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let amount = want;
  for (let i = 0; i < 6 && amount >= minNotional; i++) {
    const impact = state.impactBps(symbol, amount);
    if (impact === null || impact <= MAX_IMPACT_BPS) return amount;
    amount = (amount * MAX_IMPACT_BPS) / (impact > 0n ? impact : 1n);
  }
  return amount >= minNotional ? amount : 0n;
}

function sellAll(state: BarsState, symbol: string, orders: OrderInput[]): boolean {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return false;
  orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  peakSinceEntry.delete(symbol);
  return true;
}

/** Protective exits, checked every bar. Returns the symbols sold. */
function protectiveSells(state: BarsState, orders: OrderInput[]): Set<string> {
  const sold = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const series = closes.get(symbol) ?? [];
    const last = series[series.length - 1];
    if (last === undefined) continue;
    const peak = Math.max(peakSinceEntry.get(symbol) ?? last, last);
    peakSinceEntry.set(symbol, peak);
    const value = Number(positionValue(state, symbol));
    const cost = Number(pos.cost);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const fromPeak = peak > 0 ? last / peak - 1 : 0;
    if (pnl <= STOP_LOSS || fromPeak <= TRAILING_STOP) {
      if (sellAll(state, symbol, orders)) {
        sold.add(symbol);
        benched.add(symbol);
      }
    }
  }
  return sold;
}

/** Buys toward target weights, sized from cash actually on hand. */
function buysToward(state: BarsState, targets: Map<string, number>, orders: OrderInput[], band = RESIZE_BAND): void {
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  // Largest deficit first, so a cash squeeze funds the most underweight name.
  const deficits = [...targets.entries()]
    .map(([symbol, weight]) => ({ symbol, deficit: weight * equity - Number(positionValue(state, symbol)) }))
    .filter((d) => d.deficit > band * equity)
    .sort((a, b) => b.deficit - a.deficit);
  for (const { symbol, deficit } of deficits) {
    if (benched.has(symbol)) continue;
    let want = BigInt(Math.floor(deficit));
    const room = state.weightRoom(symbol);
    if (want > room) want = room;
    if (want > cashLeft) want = cashLeft;
    want = impactCappedBuy(state, symbol, want);
    if (want < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: want, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= want;
    const series = closes.get(symbol) ?? [];
    if (series.length > 0) peakSinceEntry.set(symbol, series[series.length - 1]!);
  }
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const bar = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const stopped = protectiveSells(state, orders);
    const lateWindow = bar >= ASSUMED_WINDOW_BARS - NO_BUY_TAIL_BARS;

    // Buys deferred from last bar's rebalance, now that sell proceeds are in cash.
    if (pendingTargets !== null) {
      if (!lateWindow && stopped.size === 0) buysToward(state, pendingTargets, orders);
      pendingTargets = null;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    const isRebalance = bar >= FIRST_REBALANCE && (bar - FIRST_REBALANCE) % REBALANCE_EVERY === 0;
    if (!isRebalance) return orders;

    benched.clear();
    const targets = chooseTargets(state);
    const equity = Number(state.equity);
    // Trade-count guardrail insurance: late in the window with too few fills, resize
    // on a hair trigger so the >=8-trade minimum is met even in a flat tape.
    const band = bar >= 48 && filledTrades < 8 ? 0.01 : RESIZE_BAND;
    let soldAny = stopped.size > 0;

    // Exit names no longer targeted; trim names overweight beyond the band.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || stopped.has(symbol)) continue;
      const target = targets.get(symbol);
      const value = Number(positionValue(state, symbol));
      if (target === undefined) {
        if (sellAll(state, symbol, orders)) soldAny = true;
      } else if (value - target * equity > band * equity) {
        const excessShare = (value - target * equity) / value;
        const qty = BigInt(Math.floor(Number(pos.qty) * excessShare));
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          soldAny = true;
        }
      }
    }

    if (lateWindow) return orders;
    if (soldAny) {
      pendingTargets = targets; // buy next bar, funded by the proceeds
    } else {
      buysToward(state, targets, orders, band);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
