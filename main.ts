// BTC scalp bot (4h race): EMA20 stepper, long only.
//
// Harness: agent-fun/bars-replay/v1. hello once, then one batch per minute
// (the bar that just closed + fills of last batch's orders + account); we
// answer every batch with exactly one reply echoing its seq. Orders decided
// on the batch of the bar closing at minute t fill at the open of the next bar.
//
// Strategy (validated on the frozen 24h dev window with the kit's local
// grader): a single EMA(20) of closes, seeded as the mean of the first 20
// closes, then EMA += (2/21) * (close - EMA) per bar. The bot steps in and
// out in quarters instead of flipping all at once, so each fill is small
// against the pool and pays little price impact, and a 15 bps deadband
// around the EMA filters whipsaw crosses:
//   - Step in: while the close is more than 15 bps above the EMA and cash
//     is at least $100, buy 25% of the cash (each buy >= $100 while cash
//     allows; the last step may be the whole remainder if it is >= $100).
//   - Step out: while the close is more than 15 bps below the EMA and a
//     position is held, sell 25% of the position.
//   - Otherwise hold. No orders during warm-up.
// No wall clock, no network, no randomness: every decision is a pure
// function of the bars seen so far, so two executions on the same data give
// the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** EMA span in bars. */
const EMA_SPAN = 20;
/** Deadband around the EMA, in bps, before a step is taken. */
const DEADBAND_BPS = 15;
/** Fraction of cash / position moved per step. */
const STEP_NUM = 1n;
const STEP_DEN = 4n;
/** Max slippage per order, in bps from the latest close (as in the baselines). */
const MAX_SLIPPAGE_BPS = 100;
/** Minimum buy, in quote units (USDC, 6 decimals): $100. */
const MIN_BUY = 100_000_000n;

const SYMBOL = 'CBBTC';

/** EMA smoothing factor 2 / (span + 1). */
const ALPHA = 2 / (EMA_SPAN + 1);

/** Closes seen so far, used only to seed the EMA from the first 20. */
const seedCloses: number[] = [];
/** Current EMA value; null until seeded. */
let ema: number | null = null;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Update the EMA from this batch's bar(s) first: the signal reads the
    // EMA that includes the bar that just closed. Seed from the mean of the
    // first EMA_SPAN closes; warm-up bars count toward the seed, exactly as
    // the kit's ema-cross baseline does.
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const close = Number(bar.c);
      if (ema === null) {
        seedCloses.push(close);
        if (seedCloses.length >= EMA_SPAN) {
          let sum = 0;
          for (const c of seedCloses) sum += c;
          ema = sum / seedCloses.length;
        }
      } else {
        ema += ALPHA * (close - ema);
      }
    }
    if (state.warmingUp) return [];
    if (ema === null) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const closeNum = Number(close);

    // Deadband bounds, in the same integer price units as the close.
    const upper = ema * (1 + DEADBAND_BPS / 10_000);
    const lower = ema * (1 - DEADBAND_BPS / 10_000);

    const held = state.positions.get(SYMBOL);
    if (held === undefined) {
      // Flat: step in while the close clears the upper band.
      if (closeNum > upper && state.cash >= MIN_BUY) {
        let amount = (state.cash * STEP_NUM) / STEP_DEN;
        if (amount < MIN_BUY) amount = state.cash;
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
      return [];
    }

    // Holding: step out while the close is under the lower band.
    if (closeNum < lower) {
      const qty = (held.qty * STEP_NUM) / STEP_DEN;
      const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: qty > 0n ? qty : held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [sell];
    }

    // Holding but the close is above the upper band and cash remains: keep
    // stepping in toward full investment.
    if (closeNum > upper && state.cash >= MIN_BUY) {
      let amount = (state.cash * STEP_NUM) / STEP_DEN;
      if (amount < MIN_BUY) amount = state.cash;
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [buy];
    }
    return [];
  },
});
