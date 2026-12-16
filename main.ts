// Diversified momentum paper-trading bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Design goals, in order:
//   1. Meet the guardrail: a round trip of at least 0.01 SOL on at least 20 distinct coins,
//      with maximum drawdown far below the 50% limit.
//   2. Finish with net PnL above zero after fees; only a positive PnL can take a prize.
//   3. Stay defensive and anti-overfit: no parameter here was tuned to the dev window's
//      particular coins. The rules are round numbers chosen from the market structure
//      (fees near 1.25% per side, a 1%-of-reserve buy cap, 2-slot latency).
//
// How it trades (hello / batch / orders / slot are the harness wire terms):
//   - At most 5 open positions, each position capped at 0.25 SOL of cost, so total exposure
//     never exceeds about 1.25 SOL of the 10 SOL paper capital. A total wipeout of every
//     position still leaves drawdown near 12.5%, nowhere near the 50% guardrail.
//   - A buy is also capped at 70% of the harness size cap for that mint in that batch
//     (1% of the curve's real SOL reserve), so orders are not rejected for size and the
//     typical position stays small (the 0.02 SOL minimum buy means the reserve must
//     already hold roughly 3 SOL before a buy can qualify at all).
//   - Entries need demonstrated early momentum, not a fresh mint and not a mature curve:
//     several trades, several distinct buyers, buy-volume dominance, a real reserve of
//     about 1-6 SOL that proves other money arrived first, and a price that has risen
//     moderately over a few hundred slots without going vertical.
//   - Exits are symmetric: a hard stop at -18% of cost, and once a position has gained at
//     least +50%, a trailing exit when it falls 18% from its peak value. The same 18% that
//     cuts a loser also locks a winner, while the +50% arm lets the right tail of a
//     memecoin move actually develop instead of clipping every winner at +25%.
//   - Breadth is capped, not maximised: at most 28 distinct coins are bought in the whole
//     run (the 20-coin guardrail plus a buffer for failed fills), a mint is bought at
//     most once, and after the cap the bot only manages exits. Churning dozens of extra
//     coins pays curve and transaction fees on every rotation; the dev window showed
//     that churn, not position size, is what bleeds a momentum bot dry.
//   - If the run is well advanced and breadth is still short of 20 coins, entry thresholds
//     loosen in two steps; small qualifying buys beat missing the guardrail entirely.
//   - Deterministic: no clock, no environment, no Math.random; ties break by mint string,
//     so the two grading executions produce byte-identical orders.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const MAX_POSITIONS = 5;
const POSITION_CAP_LAMPORTS = LAMPORTS_PER_SOL / 4n; // 0.25 SOL per position, hard cap
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL: comfortably above the 0.01 guardrail leg
const GUARDRAIL_COINS = 20;
const MAX_TOTAL_COINS = 28; // guardrail plus buffer; then exits only, no churn
const STOP_RATIO = 0.82; // -18% hard stop
const TRAIL_ARM_RATIO = 1.5; // trailing arms after +50%
const TRAIL_GIVEBACK = 0.82; // exit 18% below peak value (symmetric with the stop)
const FEE_HAIRCUT = 0.9875; // approximate curve fees on a sell, for value estimates
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;
const LOSS_HALT_LAMPORTS = 600_000_000; // stop opening new risk after 0.6 SOL of losses

interface Track {
  firstSlot: number;
  lastSlot: number;
  trades: number;
  buys: number;
  buyVolume: number; // lamports, as a float for ratios only
  sellVolume: number;
  users: Set<string>;
  prices: { slot: number; price: number }[];
  recent: { isBuy: boolean; volume: number }[];
  bought: boolean;
  entrySlot: number;
  peakRatio: number;
}

const tracks = new Map<string, Track>();
const boughtMints = new Set<string>();
let firstBatchSlot: number | null = null;
let realizedPnlLamports = 0;
const buyCostByMint = new Map<string, number>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Estimated SOL proceeds of selling `tokens` into the curve, fees approximated. */
function sellValueLamports(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0;
  const x = Number(curve.virtual_quote_reserves);
  const y = Number(curve.virtual_token_reserves);
  const dy = Number(tokens);
  if (x <= 0 || y <= 0 || dy <= 0) return 0;
  const gross = x - (x * y) / (y + dy);
  return gross * FEE_HAIRCUT;
}

function trackFor(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      firstSlot: slot,
      lastSlot: slot,
      trades: 0,
      buys: 0,
      buyVolume: 0,
      sellVolume: 0,
      users: new Set<string>(),
      prices: [],
      recent: [],
      bought: false,
      entrySlot: -1,
      peakRatio: 1,
    };
    tracks.set(mint, t);
  }
  return t;
}

/** Price return versus the oldest sample at least `lookback` slots old (or the earliest). */
function momentum(t: Track, slot: number, price: number, lookback: number): number | null {
  let base: number | null = null;
  for (const p of t.prices) {
    if (p.slot <= slot - lookback) base = p.price;
    else break;
  }
  if (base === null && t.prices.length > 0) base = t.prices[0].price;
  if (base === null || base <= 0 || price <= 0) return null;
  return price / base - 1;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (firstBatchSlot === null) firstBatchSlot = slot;
    const elapsed = slot - firstBatchSlot;

    // Fold fills into bookkeeping: breadth count and realized PnL for the loss halt.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        boughtMints.add(fill.mint);
        buyCostByMint.set(
          fill.mint,
          (buyCostByMint.get(fill.mint) ?? 0) + Number(BigInt(fill.quote_lamports)),
        );
        const t = tracks.get(fill.mint);
        if (t !== undefined && t.entrySlot < 0) t.entrySlot = slot;
      } else if (!fill.client_id.startsWith('_')) {
        const cost = buyCostByMint.get(fill.mint) ?? 0;
        realizedPnlLamports += Number(BigInt(fill.quote_lamports)) - cost;
        buyCostByMint.delete(fill.mint);
      }
    }

    // Update per-mint tracks from this batch's events.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const t = trackFor(e.mint, slot);
      t.lastSlot = slot;
      if (e.event === 'TradeEvent') {
        const volume = Number(BigInt(e.quote_amount));
        t.trades += 1;
        if (e.is_buy) {
          t.buys += 1;
          t.buyVolume += volume;
        } else {
          t.sellVolume += volume;
        }
        if (t.users.size < 80) t.users.add(e.user);
        t.recent.push({ isBuy: e.is_buy, volume });
        if (t.recent.length > 24) t.recent.shift();
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > 0) {
          t.prices.push({ slot, price });
          if (t.prices.length > 160) t.prices.splice(0, t.prices.length - 160);
        }
        touched.add(e.mint);
      }
    }

    const pendingSells = new Set<string>();
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
      else pendingBuys.add(p.order.mint);
    }

    // ---- Exits first: freeing a slot this batch lets a new coin in next batch. ----
    let unrealizedPnl = 0;
    for (const [mint, holding] of state.positions) {
      const cost = Number(holding.cost_lamports);
      if (cost <= 0) continue;
      const value = sellValueLamports(state, mint, holding.token_amount);
      const ratio = value / cost;
      unrealizedPnl += value - cost;
      const t = tracks.get(mint);
      if (t !== undefined && ratio > t.peakRatio) t.peakRatio = ratio;
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const heldSlots = t !== undefined && t.entrySlot >= 0 ? slot - t.entrySlot : 0;
      const staleSlots = t !== undefined ? slot - t.lastSlot : 0;
      const peak = t !== undefined ? t.peakRatio : ratio;
      const breadthShort = boughtMints.size < GUARDRAIL_COINS;

      let exit = false;
      if (ratio <= STOP_RATIO) exit = true; // hard -18% stop
      else if (peak >= TRAIL_ARM_RATIO && ratio <= peak * TRAIL_GIVEBACK) exit = true;
      else if (peak >= 2.5 && ratio <= 1.5) exit = true; // lock a real gain
      else if (breadthShort && ratio >= 1.8) exit = true; // rotate for the guardrail
      else if (staleSlots > 1500 && ratio < 1.05) exit = true; // dead coin, free the slot
      else if (heldSlots > 5000 && ratio < 1.08) exit = true; // time stop, no progress
      else if (heldSlots > 12000 && ratio < 1.4) exit = true; // hard time cap

      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSells.add(mint);
      }
    }

    // ---- Entries: diversified momentum, one buy per mint for the whole run. ----
    const slotsFree = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions)
      - state.committedPositionCount();
    if (slotsFree <= 0) return orders;
    const breadthShort = boughtMints.size < GUARDRAIL_COINS;
    const lossHalt = realizedPnlLamports + unrealizedPnl < -LOSS_HALT_LAMPORTS;
    if (lossHalt && !breadthShort) return orders;
    if (boughtMints.size >= MAX_TOTAL_COINS) return orders; // breadth cap: stop churning

    // Loosen only when breadth is behind schedule; thresholds stay round numbers.
    const loosen = !breadthShort ? 0 : elapsed > 40000 ? 2 : elapsed > 20000 ? 1 : 0;
    const minReserveSol = loosen === 2 ? 0.5 : loosen === 1 ? 0.7 : 1;
    const minTrades = loosen === 2 ? 5 : loosen === 1 ? 6 : 8;
    const minUsers = loosen === 2 ? 3 : loosen === 1 ? 4 : 5;
    const minMomentum = loosen === 2 ? 0.0 : loosen === 1 ? 0.06 : 0.12;

    interface Candidate { mint: string; score: number; size: bigint }
    const candidates: Candidate[] = [];
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    for (const mint of touched) {
      const t = tracks.get(mint);
      const curve = state.curves.get(mint);
      if (t === undefined || curve === undefined || curve.complete) continue;
      if (t.bought || boughtMints.has(mint)) continue;
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const reserveSol = Number(curve.real_quote_reserves) / 1e9;
      if (reserveSol < minReserveSol || reserveSol > 6) continue;
      if (t.trades < minTrades || t.users.size < minUsers) continue;
      const totalVolume = t.buyVolume + t.sellVolume;
      if (totalVolume <= 0) continue;
      const buyShare = t.buyVolume / totalVolume;
      if (buyShare < 0.62) continue;
      let recentBuy = 0;
      let recentTotal = 0;
      for (const r of t.recent) {
        recentTotal += r.volume;
        if (r.isBuy) recentBuy += r.volume;
      }
      if (recentTotal > 0 && recentBuy / recentTotal < 0.55) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const mom = momentum(t, slot, price, 400);
      if (mom === null || mom < minMomentum || mom > 0.8) continue;
      if (t.prices.length === 0 || t.prices[0].slot > slot - 40) continue; // need a history, not a spike
      const recentMom = momentum(t, slot, price, 80);
      if (recentMom !== null && recentMom < -0.08) continue; // buy a pause/pullback in an uptrend, never chase a vertical leg

      const cap = state.maxBuyLamports(mint);
      let size = (cap * 7n) / 10n;
      if (size > POSITION_CAP_LAMPORTS) size = POSITION_CAP_LAMPORTS;
      if (lossHalt) size = MIN_BUY_LAMPORTS; // guardrail-only buys while halted
      if (size < MIN_BUY_LAMPORTS) continue;

      const score = Math.min(mom, 0.8) * 2 + buyShare + Math.min(t.users.size, 30) / 30
        + Math.min(reserveSol, 20) / 40;
      candidates.push({ mint, score, size });
    }

    candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
    let opened = 0;
    for (const c of candidates) {
      if (opened >= slotsFree) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < c.size + txFee + LAMPORTS_PER_SOL / 2n) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      const t = tracks.get(c.mint);
      if (t !== undefined) {
        t.bought = true;
        t.entrySlot = slot;
        t.peakRatio = 1;
      }
      freeCash -= c.size + txFee;
      opened += 1;
    }

    // Prune dead tracks occasionally so a 6-hour run stays light.
    if (batch.seq % 1000 === 999) {
      for (const [mint, t] of tracks) {
        if (!state.positions.has(mint) && slot - t.lastSlot > 12000) tracks.delete(mint);
      }
    }
    return orders;
  },
});
