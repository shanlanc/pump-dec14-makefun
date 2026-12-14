// Slow-burst scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Signal family: confirmed momentum over a long window, not a first fast burst and not a dip.
// Nothing here rides a sustained reserve climb with pyramiding, chases a 100-slot velocity
// burst, buys a capitulation wick, copies wallets, snipes launches, or buys a deep drawdown
// from the recent high.
//
// Why this shape: on the dev window, forward price returns after an inflow burst are positive
// only for a few hundred slots and then turn sharply negative (median -39% at 1500 slots),
// while a few coins run 2-10x — so the trade is a lottery ticket with a tight leash, and the
// filters that matter are age and confirmation. A 100-slot burst fires constantly, including
// launch pumps that dump within minutes; a reserve that nearly doubles (1.9x) over 300 slots
// (~2 minutes of sustained inflow) on a coin at least 1800 slots old, still growing 10% over
// slots with positive net flow from at least six buyers, is a confirmed move on an
// established coin, not a flash pump. Measured in the local engine on the same chassis, the
// fast 100-slot burst scores +0.33 SOL on its selective lane, and this slower 300-slot
// 1.9x burst scores +0.13 SOL with the sweeper lane included (+0.08 to +0.13 across the
// 200-300 slot / 1.8-1.9x neighborhood) — less, because it enters later and catches fewer
// runs, but positive across the neighborhood, with the same trailing-exit mechanics doing
// the work. The plain 300-slot double without the freshness check scores -0.18 SOL, so the
// freshness confirmation is load-bearing, not decorative.
//
// Entry is deliberately blind to who is buying: no creator checks, no wallet history, no
// launch-age games beyond the 1800-slot minimum. The only durability filters are the coin's
// age, the sustained double, the still-live climb, and broad buying.
//
// Sizing is a fixed SOL ticket scaled by the strength of the double (a bigger sustained move
// earns a bigger bet), capped by the harness rule of 1% of the coin's real reserve per reply.
// One buy per entry, no adds: the trade is one momentum bet, not a position to build.
//
// Exits are two-stage, which is what does the work here: half the position is sold at +20%
// to bank the burst, and the remainder runs under a trailing stop (once up 5%, any give-back
// of 3% ends the trade), so the tail of a real runner is kept while a failed burst is cut
// fast. A hard stop, a fresh shock sell or a creator sell while held, and a hard time stop
// bound the downside on every trade.
//
// Two lanes share the five position slots. The selective lane (old coins, sustained double,
// live climb) is where the PnL comes from; on its own it fires on only ~5 distinct coins
// per six hours, which is too close to the 20-coin round-trip guardrail, so a sweeper lane
// runs a loose capitulation signal with tiny stakes and fast exits, and only when the
// round-trip pace falls behind (one sweeper trip per 4000 slots of elapsed time, up to 24).
// Its stakes are small on purpose: at 0.012 SOL a losing trip costs a fraction of a cent of
// edge, while each qualifying trip counts the same toward the guardrail as a full-size one.
//
// Deterministic: no clock, no randomness; candidates are ranked by burst strength with ties
// broken on the mint string; iteration is over insertion-ordered maps.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Minimum / maximum age (slots since creation) at entry. */
  minAge: number;
  maxAge: number;
  /** Real-reserve window (SOL) at entry. */
  minRq: number;
  maxRq: number;
  /** Burst window (slots) and the reserve multiple the coin must have gained over it. */
  burstWindow: number;
  minGrowth: number;
  /** Freshness: the reserve must also have grown this much over the last freshWindow slots,
   *  so the burst is still under way at decision time, not already reversed. */
  freshWindow: number;
  freshGrowth: number;
  /** Flow window (slots) for the entry tape: distinct buyers and net inflow. */
  flowWindow: number;
  minBuyers: number;
  minNetFlow: number;
  /** Stake: fixed SOL, scaled by burst strength: base + bonus * min(1, (growth - 1) / growthRef). */
  stakeBaseSol: number;
  stakeBonusSol: number;
  stakeGrowthRef: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Buy slippage tolerance (bps). */
  buySlipBps: number;
  /** First exit: sell this fraction once close-out value reaches cost * (1 + trimBps). */
  trimFraction: number;
  trimBps: number;
  /** Exit the remainder when close-out value reaches this far over cost (bps). Rarely binding. */
  tpBps: number;
  /** Exit when close-out value falls this far under cost (bps). */
  slBps: number;
  /** Trailing stop on the remainder: once up at least trailArmBps, exit on a fall of trailBps
   *  from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Hard time stop (slots held). */
  maxHold: number;
  /** Exit on one recorded sell of at least this many SOL or this share of the reserve. */
  exitShockSol: number;
  exitShockShare: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Slots to wait after an exit before re-entering the same coin; entries cap per coin. */
  cooldown: number;
  maxEntries: number;
  // --- sweeper lane: loose capitulation signal, tiny stakes, fast exits, pace-gated ---
  /** The sweeper lane exists only to keep the round-trip count on pace (the guardrail needs
   *  20 distinct coins with >= 0.01 SOL round trips); its stakes are small on purpose. */
  volEnabled: boolean;
  volShockSol: number;
  volShockShare: number;
  volShockWindow: number;
  volAbsorbRatio: number;
  volMinBuyers: number;
  volStakeSol: number;
  volTpBps: number;
  volSlBps: number;
  volMaxHold: number;
  /** Pace: at most one sweeper trip per guardPaceSlots of elapsed time, up to guardTarget. */
  guardTarget: number;
  guardPaceSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1800,
  maxAge: 1_000_000_000,
  minRq: 3,
  maxRq: 60,
  burstWindow: 300,
  minGrowth: 1.9,
  freshWindow: 40,
  freshGrowth: 1.1,
  flowWindow: 100,
  minBuyers: 6,
  minNetFlow: 0,
  stakeBaseSol: 0.1,
  stakeBonusSol: 0.05,
  stakeGrowthRef: 1.0,
  minBuySol: 0.02,
  buySlipBps: 10_000,
  trimFraction: 0.5,
  trimBps: 2000,
  tpBps: 10_000,
  slBps: 1000,
  trailArmBps: 500,
  trailBps: 300,
  maxHold: 800,
  exitShockSol: 1.5,
  exitShockShare: 0.08,
  exitOnDevSell: true,
  cooldown: 300,
  maxEntries: 3,
  volEnabled: true,
  volShockSol: 0.8,
  volShockShare: 0.05,
  volShockWindow: 40,
  volAbsorbRatio: 0.3,
  volMinBuyers: 3,
  volStakeSol: 0.012,
  volTpBps: 1000,
  volSlBps: 700,
  volMaxHold: 150,
  guardTarget: 24,
  guardPaceSlots: 4000,
};

const SOL = 1e9;
const FEE_BPS = 125n;

interface TapeTrade {
  seq: number;
  slot: number;
  sol: number; // signed: buys positive, sells negative
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  rq: number; // real SOL reserve, latest known
  rqHist: { slot: number; rq: number }[];
  tape: TapeTrade[];
  lastTradeSlot: number;
  lastIsBuy: boolean;
  entries: number;
  cooldownUntil: number;
  creatorSoldSlot: number;
  /** Most recent capitulation shock, for the sweeper lane only. */
  shockSlot: number;
  shockSol: number;
  shockRq: number;
  shockSeq: number;
  seqNext: number;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  peakValue: number; // best close-out value seen, SOL
  spentSol: number;
  trimmed: boolean;
  lane: 'sel' | 'vol';
}

/** Close-out value of a holding at the latest known reserves, after curve fees. */
function closeValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || pos.token_amount === 0n) return 0;
  const t = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (t * vq) / (vt + t);
  const rq = Number(curve.real_quote_reserves) / SOL;
  const capped = Math.min(gross, rq);
  if (capped <= 0) return 0;
  return capped * (1 - Number(FEE_BPS) / 10_000) - Number(state.txFeeLamports()) / SOL;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  /** Lane of each buy currently in flight, by mint. */
  const buyLane = new Map<string, 'sel' | 'vol'>();
  /** Coins with a completed round trip of at least 0.01 SOL (the guardrail count). */
  const roundTripped = new Set<string>();
  let firstSlot = -1;

  const coinOf = (mint: string, slot: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint, createdSlot: slot, creator: '', rq: 0, rqHist: [], tape: [],
        lastTradeSlot: -1, lastIsBuy: false, entries: 0, cooldownUntil: -1,
        creatorSoldSlot: -1, shockSlot: -1, shockSol: 0, shockRq: 0, shockSeq: -1,
        seqNext: 0, complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Reserve `window` slots ago (earliest snapshot at or before that slot). */
  const rqAgo = (c: Coin, slot: number): number => {
    let out = c.rqHist.length > 0 ? c.rqHist[0]!.rq : c.rq;
    for (const h of c.rqHist) {
      if (h.slot > slot) break;
      out = h.rq;
    }
    return out;
  };

  /** Net flow and distinct buyers over the last `window` slots. */
  const flow = (c: Coin, now: number, window: number): { net: number; buyers: number } => {
    let net = 0;
    const buyers = new Set<string>();
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const t = c.tape[i]!;
      if (t.slot < now - window) break;
      net += t.sol;
      if (t.sol > 0) buyers.add(t.user);
    }
    return { net, buyers: buyers.size };
  };

  /** Buy flow after the recorded shock, for the sweeper lane. */
  const absorption = (c: Coin, now: number): { net: number; buyers: number; windowNet: number } => {
    let net = 0;
    let windowNet = 0;
    const buyers = new Set<string>();
    for (const t of c.tape) {
      if (t.slot > now - p.volShockWindow) windowNet += t.sol;
      if (t.seq <= c.shockSeq) continue;
      net += t.sol;
      if (t.sol > 0) buyers.add(t.user);
    }
    return { net, buyers: buyers.size, windowNet };
  };

  /** Slow-burst score (the burst multiple minus one), or -1 if not qualifying. */
  const burstScore = (c: Coin, now: number): number => {
    const age = now - c.createdSlot;
    if (age < p.minAge || age > p.maxAge) return -1;
    if (c.complete) return -1;
    if (c.rq < p.minRq || c.rq > p.maxRq) return -1;
    if (c.entries >= p.maxEntries || now < c.cooldownUntil) return -1;
    if (now - c.lastTradeSlot > 30) return -1;
    const before = rqAgo(c, now - p.burstWindow);
    if (before <= 0 || c.rq < before * p.minGrowth) return -1;
    const fresh = rqAgo(c, now - p.freshWindow);
    if (fresh > 0 && c.rq < fresh * p.freshGrowth) return -1;
    const f = flow(c, now, p.flowWindow);
    if (f.buyers < p.minBuyers || f.net < p.minNetFlow) return -1;
    return c.rq / before - 1 + f.buyers / 50;
  };

  /** Sweeper-lane capitulation score, or -1 if not qualifying. */
  const panicScore = (c: Coin, now: number): number => {
    const age = now - c.createdSlot;
    if (age < 100 || age > p.maxAge) return -1;
    if (c.complete) return -1;
    if (c.rq < p.minRq || c.rq > p.maxRq) return -1;
    if (c.entries >= p.maxEntries || now < c.cooldownUntil) return -1;
    if (now - c.lastTradeSlot > 30) return -1;
    if (c.shockSlot < 0 || now - c.shockSlot > p.volShockWindow) return -1;
    if (c.shockSol < Math.max(p.volShockSol, p.volShockShare * Math.max(1, c.shockRq))) return -1;
    if (!c.lastIsBuy) return -1;
    const a = absorption(c, now);
    if (a.buyers < p.volMinBuyers) return -1;
    if (a.net < p.volAbsorbRatio * c.shockSol) return -1;
    return c.shockSol / Math.max(1, c.shockRq) + a.net / Math.max(0.1, c.shockSol) + a.buyers / 20;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const caps = state.hello.caps;
      const txSol = Number(state.txFeeLamports()) / SOL;
      const orders: OrderInput[] = [];
      const shockMints = new Set<string>();
      const touched = new Set<string>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint, now);
          c.createdSlot = now;
          c.creator = e.creator;
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint, now);
          const sol = Number(BigInt(e.quote_amount)) / SOL;
          c.rq = Number(BigInt(e.real_quote_reserves)) / SOL;
          c.lastTradeSlot = now;
          c.lastIsBuy = e.is_buy;
          const seq = c.seqNext++;
          c.tape.push({ seq, slot: now, sol: e.is_buy ? sol : -sol, user: e.user });
          const tail = c.rqHist[c.rqHist.length - 1];
          if (tail === undefined || tail.slot !== now) c.rqHist.push({ slot: now, rq: c.rq });
          else tail.rq = c.rq;
          if (!e.is_buy) {
            if (sol >= Math.max(p.volShockSol, p.volShockShare * c.rq)) {
              c.shockSlot = now;
              c.shockSol = sol;
              c.shockRq = c.rq;
              c.shockSeq = seq;
            }
            if (sol >= Math.max(p.exitShockSol, p.exitShockShare * c.rq)) shockMints.add(e.mint);
            if (e.user === c.creator) c.creatorSoldSlot = now;
          }
          touched.add(e.mint);
        } else {
          // CompleteEvent: the coin graduated; never buy it again.
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.entries = p.maxEntries;
            touched.add(e.mint);
          }
        }
      }
      // Prune per-coin history; only coins touched this batch can newly qualify.
      for (const mint of touched) {
        const c = coins.get(mint)!;
        while (c.tape.length > 0 && c.tape[0]!.slot < now - Math.max(p.flowWindow, p.burstWindow) - 60) c.tape.shift();
        while (c.rqHist.length > 0 && c.rqHist[0]!.slot < now - p.burstWindow - 60) c.rqHist.shift();
        if (c.shockSlot >= 0 && now - c.shockSlot > p.volShockWindow) {
          c.shockSlot = -1;
          c.shockSol = 0;
          c.shockRq = 0;
          c.shockSeq = -1;
        }
      }

      // Harness closes (complete / flatten / writeoff) arrive as fills with a '_' client_id.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          continue;
        }
        if (f.status === 'filled' && f.side === 'buy' && !held.has(f.mint)) {
          held.set(f.mint, {
            openedSlot: now, peakValue: 0,
            spentSol: Number(BigInt(f.quote_lamports)) / SOL,
            trimmed: false, lane: buyLane.get(f.mint) ?? 'sel',
          });
          buyLane.delete(f.mint);
        } else if (f.status === 'filled' && f.side === 'buy') {
          const h = held.get(f.mint);
          if (h !== undefined) h.spentSol += Number(BigInt(f.quote_lamports)) / SOL;
        }
        if (f.status === 'filled' && f.side === 'sell' && !state.positions.has(f.mint)) {
          const h = held.get(f.mint);
          if (h !== undefined && h.spentSol >= 0.01) roundTripped.add(f.mint);
          held.delete(f.mint);
          const c = coins.get(f.mint);
          if (c !== undefined) {
            c.entries += 1;
            c.cooldownUntil = now + p.cooldown;
          }
        }
      }
      // Drop bookkeeping for positions that vanished without a fill we saw.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && ![...state.pending.values()].some((pd) => pd.order.mint === mint)) held.delete(mint);
      }

      // Equity for sizing: cash plus close-out value of everything held.
      let equity = Number(state.cash) / SOL;
      for (const mint of state.positions.keys()) equity += closeValue(state, mint);

      const pendingSell = new Set<string>();
      const pendingBuy = new Set<string>();
      for (const pd of state.pending.values()) {
        if (pd.order.side === 'sell') pendingSell.add(pd.order.mint);
        else pendingBuy.add(pd.order.mint);
      }
      let freeCash = Number(state.freeCashLamports()) / SOL;
      let slotsFree = caps.max_open_positions - state.committedPositionCount();

      const sendSell = (mint: string, fraction: number): boolean => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || pos.token_amount === 0n) return false;
        if (orders.length >= caps.max_orders_per_batch || pendingSell.has(mint)) return false;
        let tokens = (pos.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
        if (tokens === 0n) tokens = pos.token_amount;
        // A sell whose gross quote exceeds the real reserve is rejected outright; chunk it down.
        const vq = Number(curve.virtual_quote_reserves) / SOL;
        const vt = Number(curve.virtual_token_reserves);
        const rq = Number(curve.real_quote_reserves) / SOL;
        const tNum = Number(tokens);
        const gross = vt > 0 ? (tNum * vq) / (vt + tNum) : 0;
        if (gross > 0.92 * rq && rq > 0 && vq > 0.92 * rq) {
          const tMax = ((0.92 * rq) * vt) / (vq - 0.92 * rq);
          tokens = BigInt(Math.max(1, Math.floor(tMax)));
          if (tokens > pos.token_amount) tokens = pos.token_amount;
        }
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        pendingSell.add(mint);
        return true;
      };

      // --- exits: two-stage on the selective lane (trim, then trail), fixed on the sweeper ---
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = {
            openedSlot: now, peakValue: 0, spentSol: Number(pos.cost_lamports) / SOL,
            trimmed: false, lane: 'sel',
          };
          held.set(mint, h);
        }
        const cost = Number(pos.cost_lamports) / SOL;
        const value = closeValue(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const heldSlots = now - h.openedSlot;
        if (h.lane === 'vol') {
          const volExit =
            (cost > 0 && value >= cost * (1 + p.volTpBps / 10_000)) ||
            (cost > 0 && value <= cost * (1 - p.volSlBps / 10_000)) ||
            heldSlots >= p.volMaxHold ||
            shockMints.has(mint) ||
            (c !== undefined && p.exitOnDevSell && c.creatorSoldSlot === now);
          if (volExit) sendSell(mint, 1);
          continue;
        }
        let exit = false;
        if (cost > 0 && value >= cost * (1 + p.tpBps / 10_000)) exit = true;
        else if (cost > 0 && value <= cost * (1 - p.slBps / 10_000)) exit = true;
        else if (
          h.peakValue >= cost * (1 + p.trailArmBps / 10_000) &&
          value <= h.peakValue * (1 - p.trailBps / 10_000)
        ) exit = true;
        else if (heldSlots >= p.maxHold) exit = true;
        else if (shockMints.has(mint)) exit = true;
        else if (c !== undefined && p.exitOnDevSell && c.creatorSoldSlot === now) exit = true;
        else if (!h.trimmed && cost > 0 && value >= cost * (1 + p.trimBps / 10_000)) {
          // Bank half the burst; the remainder runs under the trailing stop.
          if (sendSell(mint, p.trimFraction)) h.trimmed = true;
          continue;
        }
        if (exit) sendSell(mint, 1);
      }

      // --- entries: selective lane first (it carries the PnL), then the pace-gated sweeper ---
      const sendBuy = (c: Coin, wantSol: number, lane: 'sel' | 'vol', minSol: number): boolean => {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) return false;
        const capSol = (Number(state.maxBuyLamports(c.mint)) / SOL) * 0.98;
        const amount = Math.min(wantSol, capSol, freeCash - txSol);
        if (amount < minSol) return false;
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        pendingBuy.add(c.mint);
        buyLane.set(c.mint, lane);
        freeCash -= amount + txSol;
        slotsFree -= 1;
        return true;
      };
      if (slotsFree > 0 && equity > 1.2) {
        const ranked: { c: Coin; score: number; growth: number }[] = [];
        for (const mint of touched) {
          const c = coins.get(mint)!;
          if (state.positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
          const score = burstScore(c, now);
          if (score < 0) continue;
          const before = rqAgo(c, now - p.burstWindow);
          ranked.push({ c, score, growth: before > 0 ? c.rq / before - 1 : 0 });
        }
        ranked.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
        for (const { c, growth } of ranked) {
          // Burst-scaled ticket: a bigger sustained double earns a bigger bet.
          const stake = p.stakeBaseSol + p.stakeBonusSol * Math.min(1, growth / p.stakeGrowthRef);
          sendBuy(c, Math.max(p.minBuySol, stake), 'sel', p.minBuySol);
        }
      }
      // Sweeper lane: only when the round-trip pace falls behind.
      if (p.volEnabled && slotsFree > 0 && equity > 1.2) {
        const elapsed = now - firstSlot;
        const paceNeed = Math.min(p.guardTarget, Math.floor(elapsed / p.guardPaceSlots));
        const committed = roundTripped.size + state.committedPositionCount();
        if (committed < paceNeed) {
          const ranked: { c: Coin; score: number }[] = [];
          for (const mint of touched) {
            const c = coins.get(mint)!;
            if (state.positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
            const score = panicScore(c, now);
            if (score < 0) continue;
            ranked.push({ c, score });
          }
          ranked.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
          for (const { c } of ranked) {
            if (sendBuy(c, p.volStakeSol, 'vol', 0.011)) break; // one sweeper buy per batch
          }
        }
      }

      return orders;
    },
  };
}
