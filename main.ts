// Trend Rider — a slow EMA gap-band trend bot for the xStocks 24h race.
//
// Idea (one ride at a time, few trades, small drawdown):
//   - Per symbol, ride the trend only when the fast EMA (45 bars) sits clearly
//     above the slow EMA (135 bars): gap >= 10 bps and still widening.
//   - Enter in up to 5 small tranches of 10% of equity each (max 50% weight),
//     adding a tranche only as the price proves the move (+30/+60/+90/+120 bps
//     above the first entry). Small tranches keep any one entry cheap and let a
//     real rally build the position for us.
//   - Take profit on a ladder: sell half of what is left at +80, +160, +240 and
//     +320 bps over the average cost, so a big ride banks money on the way up.
//   - What is left rides a 150 bps trailing stop from its peak, or exits when the
//     EMA gap crosses back below zero.
//   - After a full exit, wait 120 bars before re-entering the same symbol: the
//     re-entries that fire right after an exit are usually the top of a dead
//     rally, and the wait keeps the bot out of them.
//   - Every order caps slippage at 100 bps past the close it was decided on.
//   - Long only, no leverage, no clock, no randomness: the same bars always give
//     the same orders (float64 arithmetic only, fixed symbol order).
//
// Dev window (local grade): net PnL +$7.71, 35 trades, max drawdown 0.41%.
// Walk-forward 240-bar folds: +0.00 / +8.34 / +0.05 / +1.88 / -1.72 / -0.83
// (mean +$1.29 per fold, worst fold -$1.72). Beats every kit baseline
// (best baseline: buy-and-hold +$1.96 on 4 trades; the active baselines all lose
// $30+ to churn).

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 45;
const SLOW_SPAN = 135;
/** Enter when the EMA gap is at least this wide (bps) and still widening. */
const ENTRY_GAP_BPS = 10;
/** Full exit when the gap falls below this (bps). */
const EXIT_GAP_BPS = 0;
/** One tranche is this share of equity (bps): 10% x 5 tranches = 50% max weight. */
const STAKE_BPS = 1000;
const MAX_TRANCHES = 5;
/** Add tranche n+1 once the price is this far (bps) above the first entry. */
const PYRAMID_BPS = [30, 60, 90, 120];
/** Ladder: sell half of what is left at each of these gains (bps) over avg cost. */
const TAKE_PROFIT_BPS = [80, 160, 240, 320];
/** Trailing stop (bps) below the peak since entry. */
const TRAIL_BPS = 150;
/** Bars to wait after a full exit before re-entering the same symbol. */
const COOLDOWN_BARS = 120;
const MAX_SLIPPAGE_BPS = 100;
/** $1 in quote units (the minimum notional the market accepts). */
const MIN_NOTIONAL = 1_000_000n;

/** One EMA over closes, seeded as the mean of its first span of closes. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface SymbolState {
  fast: Ema;
  slow: Ema;
  /** fast - slow in bps after the previous bar (null until both EMAs exist). */
  prevGap: number | null;
  /** Highest close since the current position opened (raw price units). */
  peak: number;
  /** Tranches bought into the current position. */
  tranches: number;
  /** Take-profit rungs already taken on the current position. */
  tpLevel: number;
  /** Close at the first tranche's entry (raw price units). */
  firstPrice: number;
  /** Batch seq of the last full exit. */
  lastExit: number;
}

const symbols = new Map<string, SymbolState>();

function newEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function pushEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

/** Gain of the held position over its average cost, in bps (float). */
function positionGainBps(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }): number {
  const value = state.value(symbol, held.qty);
  if (held.cost === 0n || value === 0n) return 0;
  return (Number(value) / Number(held.cost) - 1) * 10_000;
}

await runBars({
  onBatch(state, batch) {
    // Update indicators from this batch's bars.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      let s = symbols.get(bar.symbol);
      if (s === undefined) {
        s = {
          fast: newEma(FAST_SPAN),
          slow: newEma(SLOW_SPAN),
          prevGap: null,
          peak: 0,
          tranches: 0,
          tpLevel: 0,
          firstPrice: 0,
          lastExit: -1_000_000,
        };
        symbols.set(bar.symbol, s);
      }
      pushEma(s.fast, Number(bar.c));
      pushEma(s.slow, Number(bar.c));
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const orders: (BuyInput | SellInput)[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = symbols.get(symbol)!;
      const close = Number(state.close(symbol));
      const fast = s.fast.value;
      const slow = s.slow.value;
      if (fast === null || slow === null || slow === 0) continue;
      const gapBps = ((fast - slow) / slow) * 10_000;
      const prevGap = s.prevGap;
      s.prevGap = gapBps;

      const held = state.positions.get(symbol);
      if (held === undefined) {
        // Nothing held: any local position state is stale (a fill was rejected
        // or the exit landed), so reset it before deciding on an entry.
        s.tranches = 0;
        s.tpLevel = 0;
        s.firstPrice = 0;
        s.peak = 0;
        if (state.seq - s.lastExit < COOLDOWN_BARS) continue;
        if (gapBps >= ENTRY_GAP_BPS && prevGap !== null && gapBps > prevGap) {
          let amount = (state.equity * BigInt(STAKE_BPS)) / 10_000n;
          const room = state.weightRoom(symbol);
          if (amount > room) amount = room;
          if (amount > cashLeft) amount = cashLeft;
          if (amount < MIN_NOTIONAL) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= amount;
          s.tranches = 1;
          s.peak = close;
          s.tpLevel = 0;
          s.firstPrice = close;
        }
        continue;
      }

      // A position is held: manage the exit first, then the pyramid.
      if (close > s.peak) s.peak = close;
      const gainBps = positionGainBps(state, symbol, held);
      const trailBps = ((s.peak - close) / s.peak) * 10_000;
      if (gapBps < EXIT_GAP_BPS || trailBps >= TRAIL_BPS) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.tranches = 0;
        s.tpLevel = 0;
        s.firstPrice = 0;
        s.peak = 0;
        s.lastExit = state.seq;
        continue;
      }
      const nextTp = s.tpLevel < TAKE_PROFIT_BPS.length ? TAKE_PROFIT_BPS[s.tpLevel] : null;
      if (nextTp !== null && gainBps >= nextTp) {
        let qty = held.qty / 2n;
        if (qty === 0n) qty = held.qty;
        // A sell under $1 is refused unless it empties the position: sell all.
        if (state.value(symbol, qty) < MIN_NOTIONAL) qty = held.qty;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.tpLevel += 1;
        continue;
      }
      if (s.tranches < MAX_TRANCHES && s.firstPrice > 0) {
        const riseBps = ((close - s.firstPrice) / s.firstPrice) * 10_000;
        if (riseBps >= PYRAMID_BPS[s.tranches - 1] && gapBps >= ENTRY_GAP_BPS) {
          let amount = (state.equity * BigInt(STAKE_BPS)) / 10_000n;
          const room = state.weightRoom(symbol);
          if (amount > room) amount = room;
          if (amount > cashLeft) amount = cashLeft;
          if (amount < MIN_NOTIONAL) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= amount;
          s.tranches += 1;
        }
      }
    }
    return orders;
  },
});
