// Pump.fun 6H Paper Sprint bot — deterministic, no network, paper money only.
//
// Idea: pump.fun curves mostly bleed to zero; the money is in the few that catch
// one big swing. So this bot does not trade noise. It only buys a young curve
// that is already proving demand (price well above its first print, buy volume
// dominating sell volume, real SOL reserve deep enough that the 1%-of-reserve
// size cap allows a meaningful stake), then holds with a wide band: a hard
// take-profit at +45%, a trailing exit once a +25% peak rolls over by 15%, a
// -22% stop, and time stops that free the slot when nothing is happening.
// Round-trip curve fees are ~2.5% plus tx fees, so every exit band here is an
// order of magnitude wider than the fee — a win is a real swing, not fee churn.
//
// Guardrails (kit): at least 20 distinct mints with a >=0.01 SOL round trip,
// max drawdown <= 50%. Exposure is capped at 5 positions x 0.2 SOL = 1 SOL of
// the 10 SOL bankroll, so even five total wipeouts stay far inside the
// drawdown limit. If the strict entry filter has not found enough coins late
// in the window, it relaxes in two steps so the 20-mint bar is still met —
// with small stakes on the relaxed entries.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = (LAMPORTS_PER_SOL * 20n) / 100n; // 0.20 SOL target stake
const RELAXED_STAKE = (LAMPORTS_PER_SOL * 15n) / 100n; // 0.15 SOL when relaxed
const MIN_BUY = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL floor (guardrail: 0.01)
const SLIPPAGE_BPS = 1000; // wide: fills land 2 slots later on a moving curve

interface Stats {
  firstPrice: number;
  buyVol: bigint;
  sellVol: bigint;
  trades: number;
  createdSlot: number | null;
}

interface Held {
  entryPrice: number; // lamports per token unit, refined from the buy fill
  peakRatio: number;
  buySlot: number;
}

const stats = new Map<string, Stats>();
const held = new Map<string, Held>();
const bought = new Set<string>();
const selling = new Set<string>();
let firstSlot: number | null = null;

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  if (curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // Fold fills: refine entry price from the actual buy fill, clear sell flags.
    for (const f of batch.fills) {
      if (f.side === 'sell') {
        selling.delete(f.mint);
        if (f.status === 'filled') held.delete(f.mint);
      } else if (f.status === 'filled') {
        const h = held.get(f.mint);
        const tokens = BigInt(f.token_amount);
        if (h && tokens > 0n) h.entryPrice = Number(BigInt(f.quote_lamports)) / Number(tokens);
      } else {
        // Buy rejected/failed: forget it so the mint can be retried once.
        if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          bought.delete(f.mint);
        }
      }
    }

    // Track per-mint flow from this batch's events.
    const touched = new Set<string>();
    for (const e of batch.events) {
      touched.add(e.mint);
      let s = stats.get(e.mint);
      if (!s) {
        s = { firstPrice: 0, buyVol: 0n, sellVol: 0n, trades: 0, createdSlot: null };
        stats.set(e.mint, s);
      }
      if (e.event === 'CreateEvent') s.createdSlot = e.slot;
      if (e.event === 'TradeEvent') {
        s.trades += 1;
        if (e.is_buy) s.buyVol += BigInt(e.sol_amount);
        else s.sellVol += BigInt(e.sol_amount);
      }
      if (s.firstPrice === 0) {
        const c = state.curves.get(e.mint);
        if (c) s.firstPrice = priceOf(c);
      }
    }

    // Exits first: wide band, one big swing or out.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (!h || !curve || curve.complete || selling.has(mint)) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      const p = priceOf(curve);
      if (p <= 0 || h.entryPrice <= 0) continue;
      const ratio = p / h.entryPrice;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = batch.slot - h.buySlot;
      const exit =
        ratio >= 1.45 || // +45%: bank the swing
        (h.peakRatio >= 1.25 && ratio <= h.peakRatio * 0.85) || // trailing rollover
        ratio <= 0.78 || // -22% stop
        (age > 1800 && ratio < 1.05) || // ~12 min and nothing happened
        age > 5000; // hard time stop: free the slot
      if (exit && pos.token_amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        selling.add(mint);
        free -= tx;
      }
    }

    // Entries: young, proven demand, deep enough reserve.
    let slots = caps.max_open_positions - state.committedPositionCount();
    const relaxed = elapsed > 40000 && bought.size < 20 ? 1 : 0;
    const desperate = elapsed > 90000 && bought.size < 20 ? 1 : 0;
    const minTrades = desperate ? 4 : relaxed ? 8 : 15;
    const minRatio = desperate ? 0.9 : relaxed ? 1.1 : 1.25;
    const minBuyShare = desperate ? 1n : relaxed ? 2n : 4n; // buyVol >= k * sellVol
    const stakeCap = relaxed || desperate ? RELAXED_STAKE : STAKE;

    for (const mint of touched) {
      if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
      if (bought.size >= 40) break; // cap total round trips: selectivity over churn
      if (bought.has(mint) || held.has(mint)) continue;
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (!s || !curve || curve.complete || s.firstPrice <= 0) continue;
      if (s.trades < minTrades) continue;
      if (s.createdSlot !== null && batch.slot - s.createdSlot > 2000 && !desperate) continue;
      const p = priceOf(curve);
      const ratio = p / s.firstPrice;
      if (ratio < minRatio || ratio > 2.2) continue; // momentum, but not already mooned
      if (s.buyVol < minBuyShare * s.sellVol) continue;
      if (s.buyVol < LAMPORTS_PER_SOL * 6n && !relaxed && !desperate) continue; // real demand, >=6 SOL bought
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;
      const amount = cap < stakeCap ? cap : stakeCap;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
      bought.add(mint);
      held.set(mint, { entryPrice: p, peakRatio: 1, buySlot: batch.slot });
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
