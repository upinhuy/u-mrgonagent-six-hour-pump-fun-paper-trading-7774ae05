// Early-filter scalp for pump.fun bonding curves (agent-fun/replay/v2).
//
// Idea, from first principles about this market, and from measuring the dev window:
//  - A coin's price is vq/vt on a fixed virtual curve. It only runs when real SOL flows in
//    faster than it flows out, and the run happens FAST: the coins that ever 2x do it a
//    median of ~52 slots after creation, and the 35 coins that graduate do it inside a
//    single slot — before any bot acting once per slot with 2 slots of latency can buy.
//    So the graduation move itself is untradeable; the tradeable edge is the slower
//    second wave of coins that prove demand over their first few slots.
//  - Entry waits for proof (age 3-12 slots): at least 1 SOL of real reserve, at least
//    3 distinct non-creator buyers, at least 0.5 SOL of net buy flow, price already up
//    2-60% from creation (demand is real, not yet run away), and the creator has not
//    sold. Coins with 0-1 buyers almost never run; coins whose creator dumps early
//    almost never recover. One small buy per coin (0.02 SOL, the guardrail minimum
//    twice over), never pyramided: adds were tested and lose, because they buy at
//    higher prices into a curve that reverts to its create price (the median coin's
//    final price is exactly its create price — the money is made by selling into
//    strength, not by holding).
//  - Exits: a take-profit at +12% over basis, a stop at -8%, a trailing stop that arms
//    at +6% and gives back 6% from the best value, a 60-slot maximum hold (a coin that
//    has not moved in ~15 seconds is dead money), and an immediate exit when the
//    creator sells. Exits are decided from the liquidation value of the tokens held
//    (curve fees and tx fee deducted), so the bot never holds a position it believes
//    is under water and never waits for a dead coin to come back.
//  - Breadth over concentration: one small position per coin across hundreds of coins,
//    so the 20-coin guardrail is cleared by construction (244 coins on the 24h dev
//    window, ~60 expected in a 6h final window) and no single coin can sink the run;
//    max drawdown on dev is ~2%.
//  - Deterministic by construction: no clock, no randomness, no I/O; iteration only
//    over insertion-ordered maps fed by the batch stream. Failed sells (the seeded 2%
//    tx failures) are retried: a position's record is only dropped once the position
//    itself is gone, so a failed exit can never strand a slot forever.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window: slots since CreateEvent. */
  minAge: number;
  maxAge: number;
  /** Real SOL reserve at entry (lamports). */
  minRq: bigint;
  maxRq: bigint;
  /** Distinct non-creator buyers seen before entry. */
  minBuyers: number;
  /** Net SOL bought (buys minus sells) since creation, lamports. */
  minNetSol: bigint;
  /** Price now vs create price, bps window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Skip the coin when the creator sold before entry. */
  skipDevSold: boolean;
  /** One buy per coin (lamports); never pyramided — adds were tested and lose. */
  firstSol: bigint;
  /** Smallest single buy worth the tx fee (lamports). */
  minBuy: bigint;
  /** Slippage tolerance on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Take profit / stop loss vs basis (cost + tx fees paid), bps. */
  tpBps: number;
  slBps: number;
  /** Trailing stop: arms once value is up trailArmBps over basis, exits on a trailBps fall from best. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when a single recorded sell is at least this big (lamports). 0 = off. */
  bigSell: bigint;
  /** Exit when net SOL over exitFlowWindow slots falls below -exitFlow (lamports). 0 = off. */
  exitFlowWindow: number;
  exitFlow: bigint;
  /** Slots to wait after an exit before the same coin may be entered again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most new entries per batch. */
  maxEntriesPerBatch: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 3,
  maxAge: 12,
  minRq: 1_000_000_000n,
  maxRq: 30_000_000_000n,
  minBuyers: 3,
  minNetSol: 500_000_000n,
  minRunupBps: 200,
  maxRunupBps: 6000,
  skipDevSold: true,
  firstSol: 20_000_000n,
  minBuy: 10_000_000n,
  buySlipBps: 10000,
  tpBps: 1200,
  slBps: 800,
  trailArmBps: 600,
  trailBps: 600,
  maxHold: 60,
  exitOnDevSell: true,
  exitFlowWindow: 20,
  exitFlow: 0n,
  cooldown: 300,
  maxEntries: 2,
  maxEntriesPerBatch: 2,
};

const BPS = 10_000n;
const FEE_BPS = 125n;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface Coin {
  createSlot: number;
  creator: string;
  vq0: bigint;
  vt0: bigint;
  trades: number;
  buyers: Set<string>;
  buySol: bigint;
  sellSol: bigint;
  devBuy: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  entries: number;
  lastExitSlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  /** Liquidation value at the latest batch. */
  lastValue: bigint;
  devSoldAtOpen: boolean;
  exiting: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** The per-reply buy cap, with a small margin for the harness's own-flow shift. */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  // Coerce numeric overrides (e.g. from JSON) to bigint where the param is lamports.
  const P: Params = {
    ...p,
    minRq: BigInt(p.minRq),
    maxRq: BigInt(p.maxRq),
    minNetSol: BigInt(p.minNetSol),
    firstSol: BigInt(p.firstSol),
    minBuy: BigInt(p.minBuy),
    exitFlow: BigInt(p.exitFlow),
  };
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        createSlot: -1, creator: '', vq0: 0n, vt0: 1n, trades: 0, buyers: new Set(),
        buySol: 0n, sellSol: 0n, devBuy: 0n, devSold: false, lastTradeSlot: -1,
        recent: [], entries: 0, lastExitSlot: -1e12, done: false, complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net lamports bought minus sold over the last `w` slots, from the recent tape. */
  const flow = (c: Coin, slot: number, w: number): bigint => {
    let net = 0n;
    for (let i = c.recent.length - 1; i >= 0; i--) {
      const t = c.recent[i]!;
      if (t.slot <= slot - w) break;
      net += t.isBuy ? t.sol : -t.sol;
    }
    return net;
  };

  const onBatch = (state: BotState, batch: Batch): OrderInput[] => {
    const slot = batch.slot;
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.createSlot = e.slot;
        c.creator = e.creator;
        c.vq0 = BigInt(e.virtual_quote_reserves);
        c.vt0 = BigInt(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        if (c.recent.length > 300) c.recent.splice(0, c.recent.length - 300);
        if (e.is_buy) {
          c.buySol += sol;
          if (e.user === c.creator) c.devBuy += sol;
          else c.buyers.add(e.user);
        } else {
          c.sellSol += sol;
          if (e.user === c.creator) c.devSold = true;
        }
        if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

    // Fills: track tx fees paid and position opens; harness closes clear state.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        selling.delete(f.mint);
        const c = coins.get(f.mint);
        if (c !== undefined) c.lastExitSlot = slot;
        continue;
      }
      const h = held.get(f.mint);
      if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
        held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, lastValue: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false, exiting: false });
      }
      if (f.side === 'sell' && f.status !== 'rejected') {
        selling.delete(f.mint);
        const hh = held.get(f.mint);
        if (hh !== undefined) hh.exiting = false;
        if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          const c = coins.get(f.mint);
          if (c !== undefined) c.lastExitSlot = slot;
        }
      }
      if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
        // Opening buy never landed: forget the entry so the coin can be retried.
        let stillPending = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
        if (!stillPending) {
          const c = coins.get(f.mint);
          if (c !== undefined) c.entries = 0;
        }
      }
    }
    for (const mint of [...selling]) {
      let pendingSell = false;
      for (const o of state.pending.values()) if (o.order.mint === mint && o.order.side === 'sell') pendingSell = true;
      if (!pendingSell) selling.delete(mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint)) {
        let pendingBuy = false;
        for (const o of state.pending.values()) if (o.order.mint === mint && o.order.side === 'buy') pendingBuy = true;
        if (!pendingBuy) held.delete(mint);
      }
    }

    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);

    // 1. Exits first, in deterministic mint order.
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const pos = state.positions.get(mint)!;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: slot, txPaid: tx, best: 0n, lastValue: 0n, devSoldAtOpen: c?.devSold ?? false, exiting: false };
        held.set(mint, h);
      }
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined || cv.complete) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      h.lastValue = value;
      if (value > h.best) h.best = value;
      const basis = pos.cost_lamports + h.txPaid;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
        else if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        else if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
      }
      if (slot - h.openedSlot >= P.maxHold) exit = true;
      if (c !== undefined) {
        if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (P.exitFlow > 0n && flow(c, slot, P.exitFlowWindow) < -P.exitFlow) exit = true;
      }
      if (!exit) continue;
      if (pendingMints.has(mint)) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      selling.add(mint);
      h.exiting = true;
    }

    // 2. New entries on coins that traded this batch. When several qualify in one
    // batch, take the strongest launches first: highest real SOL reserve, mint as
    // the deterministic tiebreak.
    let free = state.freeCashLamports();
    let entries = 0;
    let open = state.committedPositionCount();
    const candidates: { mint: Pubkey; rq: bigint }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const c = coins.get(mint);
      if (c === undefined || c.done || c.complete || c.createSlot < 0) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      candidates.push({ mint, rq: curve.real_quote_reserves });
    }
    candidates.sort((a, b) => (a.rq > b.rq ? -1 : a.rq < b.rq ? 1 : a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
    for (const { mint } of candidates) {
      if (orders.length >= cap || entries >= P.maxEntriesPerBatch) break;
      if (open >= state.hello.caps.max_open_positions) break;
      const c = coins.get(mint)!;
      if (c.entries >= P.maxEntries) { c.done = true; continue; }
      if (slot - c.lastExitSlot < P.cooldown) continue;
      const age = slot - c.createSlot;
      if (age < P.minAge || age > P.maxAge) {
        if (age > P.maxAge) c.done = true;
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (rq < P.minRq || rq > P.maxRq) continue;
      if (c.buyers.size < P.minBuyers) continue;
      if (c.buySol - c.sellSol < P.minNetSol) continue;
      if (P.skipDevSold && c.devSold) { c.done = true; continue; }
      const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
      if (runup < BPS + BigInt(P.minRunupBps) || runup > BPS + BigInt(P.maxRunupBps)) continue;
      let amount = P.firstSol;
      const sizeCap = buyCap(state, mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < P.minBuy) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
      free -= amount + tx;
      c.entries += 1;
      pendingMints.add(mint);
      entries++;
      open++;
    }
    return orders;
  };

  return { onBatch };
}
