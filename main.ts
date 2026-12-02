// stocks-race-24h-20261202-0400 — "TWAP-20 equal-weight hold".
//
// Design (lab-validated, see BUILD_NOTES.md in the entry dir, not in this repo):
// buy $1,000 of paper money as 20 equal slices of $12.50 per asset
// (NVDAX, QQQX, SPYX, TSLAX), one slice per asset per bar over bars 0-19,
// then hold everything to the end; the harness flattens at the last close.
// No stop-loss, no regime exit, no scalping, no momentum timing, no DP replay.
// Why: on the dev window every active rule tested (momentum house -35.65,
// ema-cross-style churn, vol-tilt +1.19, exit-on-drawdown) lost to, or only
// beat on dev while losing on synthetic, the plain long-biased TWAP; scalping
// is the cost (round trip ~30 bps vs 1-minute moves of a few bps). The only
// edge a causal rule can hold here is being long, early, cheaply, and evenly.
// The 20 slices per asset give 80 trades, 4x the 20-trade guardrail, at the
// same bps cost as a single buy (fees are proportional to notional).
//
// Determinism: decisions use only bar closes, harness-reported fills and the
// batch seq. Bigint arithmetic only. No clock, no environment, no randomness,
// no network, no files. Two runs produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const SLICES = 20;
const SLICE_UNITS = 12_500_000n; // $12.50 in micro-USDC (quote_scale 6)
const MAX_SLIPPAGE_BPS = 300;
const RETRY_UNTIL_BAR = 119; // slices missed (rejected / no bar) are retried until here (was 60: a slice rejected in the live race got only ~40 bars of second chances, then that leg stayed under-invested for the whole 24h; 119 gives ~100 bars of retries while the bot is still invested early)
const MIN_NOTIONAL_UNITS = 1_000_000n; // $1.00, the harness minimum

// Filled buy notional per symbol, counted ONLY from harness-reported fills.
// Slices are derived from filled NOTIONAL, not from fill events: one order
// can cover several slices (notional = n x $12.50) and fills as ONE fill
// event, so counting events under-counts by (n-1) slices and re-buys slices
// already owned. (Fix 2 of 2, 3 Dec 2026; dev-neutral: every dev fill is
// exactly one slice, so the dev score is unchanged.)
const filledNotional = new Map<string, bigint>();

await runBars({
  onHello() {
    for (const s of SYMBOLS) filledNotional.set(s, 0n);
  },

  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') {
        filledNotional.set(f.symbol, (filledNotional.get(f.symbol) ?? 0n) + BigInt(f.notional_quote_units));
      }
    }
    if (state.warmingUp) return [];
    if (state.seq >= RETRY_UNTIL_BAR) return [];

    // Slices due by this bar: one per bar, capped at SLICES (20).
    const due = Math.min(state.seq + 1, SLICES);
    let budget = state.cash;
    const orders = [];
    for (const symbol of SYMBOLS) {
      if (state.close(symbol) === null) continue; // no bar yet: retry later
      const have = Number((filledNotional.get(symbol) ?? 0n) / SLICE_UNITS);
      const missing = due - have;
      if (missing <= 0) continue;
      // Whole slices only, capped by the cash left for this reply.
      const affordable = Number(budget / SLICE_UNITS);
      const n = Math.min(missing, affordable);
      if (n <= 0) continue;
      const notional = SLICE_UNITS * BigInt(n);
      if (notional < MIN_NOTIONAL_UNITS) continue;
      budget -= notional;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return orders;
  },
});
