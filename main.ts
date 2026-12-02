// Trend Rider — long-only EMA gap-band trend rider for the four tokenized
// stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) in stocks-race-24h-20261202-0400.
//
// Idea: a full round trip costs ~42 bps in fees, slippage and impact, so the
// bot only trades when a real trend is running and then rides it with small
// tranches, banking profit on the way up instead of churning.
//
// Per symbol, independently:
//   * Trend: EMA(45) above EMA(135) by at least 10 bps, and the gap still
//     widening versus the previous bar. No trend, no trade.
//   * Entries: up to 5 tranches of 10% of equity each (50% max weight). A new
//     tranche is added only after the price has proved the move: +30 bps
//     per extra tranche above the first entry price (+30/+60/+90/+120).
//   * Profit ladder: sell half of what is left at +80/+160/+240/+320 bps
//     over the average cost, so a long ride banks money on the way up.
//   * Exit: sell everything on a 150 bps trailing stop from the peak since
//     entry, or when the EMA gap crosses back below zero. After a full exit
//     the symbol rests for 120 bars before it may re-enter.
//   * Every order caps slippage at 100 bps past the close it was decided on.
//
// Deterministic: float64 arithmetic only, symbols always handled in hello
// order, no clock, no randomness, no network, no files.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type Fill,
  type SellInput,
} from './vendor/makefun-bars.ts';

const FAST_SPAN = 45;
const SLOW_SPAN = 135;
const GAP_MIN_BPS = 10;
const TRANCHE_EQUITY_BPS = 1000; // 10% of equity per tranche
const MAX_TRANCHES = 5;
const ADD_STEP_BPS = 30; // each extra tranche needs +30 bps more
const LADDER_BPS = [80, 160, 240, 320];
const TRAIL_BPS = 150;
const COOLDOWN_BARS = 120;
// Price-confirmation for a fresh entry: the close must already sit at least
// this far above the fast EMA. The EMA gap alone fires the moment the two
// averages cross 10 bps, while the price is still hugging the fast EMA —
// five of the seven losing rides on the dev window entered exactly like
// that (close only 11–19 bps above EMA(45)) and then fizzled into the
// trailing stop, while both big winning rides entered with the close 30+ bps
// above EMA(45). Requiring the price to confirm the move filters those
// marginal crossovers without moving the entry bar of a real trend.
const ENTRY_CONFIRM_BPS = 20;
const MAX_SLIPPAGE_BPS = 100;

// One exponential average: seeded with the mean of its first `span` closes,
// then the usual 2 / (span + 1) recursion. Float64, so identical bars give
// identical values on every run.
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

// Everything the bot remembers about one symbol's current ride.
interface Ride {
  fast: Ema;
  slow: Ema;
  prevGapBps: number | null; // gap on the previous bar, null until both EMAs run
  firstPrice: number | null; // raw close at the first tranche of this ride
  peak: number | null; // highest raw close since entry
  rung: number; // next profit-ladder rung to take (index into LADDER_BPS)
  tranches: number; // tranches bought in this ride (sent, net of rejections)
  pendingBuy: boolean; // a buy is in flight (fills on the next batch)
  pendingSell: boolean; // a sell is in flight
  coolUntil: number; // earliest seq the symbol may re-enter
}

function newRide(): Ride {
  return {
    fast: { span: FAST_SPAN, warm: [], value: null },
    slow: { span: SLOW_SPAN, warm: [], value: null },
    prevGapBps: null,
    firstPrice: null,
    peak: null,
    rung: 0,
    tranches: 0,
    pendingBuy: false,
    pendingSell: false,
    coolUntil: -1,
  };
}

// Orders we have sent but whose fill has not come back yet, keyed by the
// client id we assigned. Needed so a rejected buy does not leave a phantom
// tranche behind, and so we never stack two sells on the same position.
type PendingKind = 'buy' | 'sell-half' | 'sell-all';
const pending = new Map<string, { symbol: string; kind: PendingKind }>();

const rides = new Map<string, Ride>();

function rideFor(symbol: string): Ride {
  let r = rides.get(symbol);
  if (r === undefined) {
    r = newRide();
    rides.set(symbol, r);
  }
  return r;
}

// Average cost of a held position as a raw price (same scale as bar.c):
// cost is in quote units, qty in qty_scale units, price in price_scale.
function avgCostRaw(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }): number {
  const meta = state.symbols.get(symbol);
  if (meta === undefined || held.qty === 0n) return 0;
  const factor = 10 ** (meta.qty_scale + meta.price_scale - state.hello.capital.quote_scale);
  return (Number(held.cost) * factor) / Number(held.qty);
}

// Fold the previous batch's fills into the per-symbol ride state.
function applyFills(state: BarsState, fills: Fill[]): void {
  for (const fill of fills) {
    const p = pending.get(fill.client_id);
    if (p === undefined) continue;
    pending.delete(fill.client_id);
    const r = rideFor(p.symbol);
    if (p.kind === 'buy') {
      r.pendingBuy = false;
      if (fill.status === 'rejected') {
        // The tranche never happened: do not count it, and if it was the
        // first tranche the ride never started.
        r.tranches = Math.max(0, r.tranches - 1);
        if (r.tranches === 0) {
          r.firstPrice = null;
          r.peak = null;
        }
      }
    } else {
      r.pendingSell = false;
      if (fill.status === 'filled' && p.kind === 'sell-all') {
        r.tranches = 0;
        r.firstPrice = null;
        r.peak = null;
        r.rung = 0;
        r.coolUntil = state.seq + COOLDOWN_BARS;
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    applyFills(state, batch.fills);

    // Update the EMAs from this batch's bars, remembering each symbol's gap.
    const gaps = new Map<string, number | null>();
    const closes = new Map<string, number>();
    for (const bar of batch.bars) {
      const r = rideFor(bar.symbol);
      const close = Number(bar.c);
      closes.set(bar.symbol, close);
      emaStep(r.fast, close);
      emaStep(r.slow, close);
      const gap =
        r.fast.value !== null && r.slow.value !== null && r.slow.value !== 0
          ? ((r.fast.value - r.slow.value) / r.slow.value) * 10000
          : null;
      gaps.set(bar.symbol, gap);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (BuyInput | SellInput)[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= caps.max_orders_per_bar) break;
      const close = closes.get(symbol);
      const gap = gaps.get(symbol);
      if (close === undefined || gap === undefined || gap === null) continue;
      const r = rideFor(symbol);
      const held = state.positions.get(symbol);
      const prevGap = r.prevGapBps;
      // The widening test compares this bar's gap with the previous bar's.
      r.prevGapBps = gap;

      if (r.pendingBuy || r.pendingSell) continue;

      if (held !== undefined && held.qty > 0n) {
        // --- Riding a position -------------------------------------------
        if (r.firstPrice === null) {
          r.firstPrice = avgCostRaw(state, symbol, held);
          r.rung = 0;
        }
        if (r.peak === null || close > r.peak) r.peak = close;
        const avg = avgCostRaw(state, symbol, held);
        const gainBps = avg > 0 ? ((close - avg) / avg) * 10000 : 0;

        // Full exit: trend reversed, or trailing stop hit.
        if (gap < 0 || close <= r.peak * (1 - TRAIL_BPS / 10000)) {
          const id = state.clientId();
          pending.set(id, { symbol, kind: 'sell-all' });
          r.pendingSell = true;
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          continue;
        }
        // Profit ladder: bank half of what is left at the next rung.
        if (r.rung < LADDER_BPS.length && gainBps >= LADDER_BPS[r.rung]!) {
          const half = held.qty / 2n;
          if (half > 0n && state.value(symbol, half) >= minNotional) {
            const id = state.clientId();
            pending.set(id, { symbol, kind: 'sell-half' });
            r.pendingSell = true;
            r.rung += 1;
            orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          } else if (half > 0n) {
            // Position too small to halve: take the rung by exiting instead
            // of leaving a dust position behind.
            const id = state.clientId();
            pending.set(id, { symbol, kind: 'sell-all' });
            r.pendingSell = true;
            orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          }
          continue;
        }
        // Add a tranche only as the price proves the move, while the trend
        // is still on and there is weight room left.
        if (
          r.tranches > 0 &&
          r.tranches < MAX_TRANCHES &&
          r.firstPrice !== null &&
          gap >= GAP_MIN_BPS &&
          close >= r.firstPrice * (1 + (r.tranches * ADD_STEP_BPS) / 10000)
        ) {
          let slice = (state.equity * BigInt(TRANCHE_EQUITY_BPS)) / BPS;
          const room = state.weightRoom(symbol);
          if (slice > room) slice = room;
          if (slice > cashLeft) slice = cashLeft;
          if (slice >= minNotional) {
            const id = state.clientId();
            pending.set(id, { symbol, kind: 'buy' });
            r.pendingBuy = true;
            r.tranches += 1;
            cashLeft -= slice;
            orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          }
        }
        continue;
      }

      // --- Flat: look for a fresh entry ----------------------------------
      if (r.tranches > 0) {
        // No position but tranches counted: a buy must have been rejected
        // after the fill bookkeeping above, or a ride just ended. Reset.
        r.tranches = 0;
        r.firstPrice = null;
        r.peak = null;
        r.rung = 0;
      }
      if (state.seq < r.coolUntil) continue;
      if (prevGap === null) continue;
      if (r.fast.value === null) continue;
      if (gap >= GAP_MIN_BPS && gap > prevGap && close >= r.fast.value * (1 + ENTRY_CONFIRM_BPS / 10000)) {
        let slice = (state.equity * BigInt(TRANCHE_EQUITY_BPS)) / BPS;
        const room = state.weightRoom(symbol);
        if (slice > room) slice = room;
        if (slice > cashLeft) slice = cashLeft;
        if (slice < minNotional) continue;
        const id = state.clientId();
        pending.set(id, { symbol, kind: 'buy' });
        r.pendingBuy = true;
        r.tranches = 1;
        r.firstPrice = close;
        r.peak = close;
        r.rung = 0;
        cashLeft -= slice;
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      }
    }
    return orders;
  },
});
