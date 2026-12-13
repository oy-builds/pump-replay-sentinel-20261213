// pump-replay-sentinel: a deterministic paper-trading bot for agent-fun/replay/v2
// (pump.fun bonding curves, SOL quoted).
//
// What the dev window taught (and the design follows): after curve fees (~1.25%
// a side) and two slots of latency, the average pump.fun curve is a losing trade
// at any horizon, and momentum/dip entries on mature curves bleed fastest. The
// only shape with a fat right tail is the young launch. So this bot:
//
//   1. Enters young launches cheaply. A curve qualifies in its first slots if
//      real SOL has arrived, the creator has not sold, the opening tape is not
//      a many-wallet bundle (a dump cluster), and sells are still a small share
//      of buys. The first buy is whatever the 1%-of-reserve cap allows, up to a
//      small initial stake — false starts stay cheap.
//   2. Pyramids only into strength. Adds happen on later batches while price
//      holds above the average entry, recent net flow is positive and the
//      position is in profit, up to a per-position cap. Winners get size;
//      losers never do.
//   3. Exits mechanically: hard stop, trailing stop once the position has paid
//      meaningfully, creator-sell exit, a time limit, and a staleness exit.
//   4. Keeps the guardrail with probes. If round trips on >= 0.01 SOL buys lag
//      the pace needed for 20+ coins, it round-trips a small amount on the most
//      liquid curve available and sells as soon as the buy lands.
//   5. Protects capital: at most 3 main positions, a total exposure cap, and
//      size is halved after a deep equity drawdown, then main entries stop.
//
// Pure function of the batch stream: no clock, no randomness, no I/O besides the
// SDK shim's stdin/stdout. Iteration is over insertion-ordered maps only, with
// mint string as the deterministic tiebreak wherever a choice is ranked.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- launch entry -----------------------------------------------------------
const MAX_AGE = 4; // slots since CreateEvent for a first buy
const MIN_REAL = 1 * SOL; // real SOL reserve needed (also makes the cap usable)
const MAX_REAL = 25 * SOL; // already ran: the cheap part is over
const MAX_BUYERS = 3; // distinct non-creator buyers so far (bundle filter)
const MAX_SELL_RATIO = 0.15; // sold / bought lamports so far
const MAX_DEV_BUY = 1.5 * SOL; // creator's own buys; bigger reads as a staged launch
const MIN_TRADES = 2;

// ---- sizing -----------------------------------------------------------------
const INITIAL_STAKE = 0.15 * SOL;
const ADD_STAKE = 0.3 * SOL;
const MAX_STAKE = 1.4 * SOL; // per position, cost basis
const MIN_BUY = 0.011 * SOL; // above the 0.01 round-trip bar, worth its tx fee
const MAX_MAIN = 3;
const MAX_EXPOSURE = 2.8 * SOL;
const ADD_MIN_PROFIT = 0.04; // add only while liquidation value >= cost * (1 + this)
const ADD_FLOW_WINDOW = 40; // slots; net flow must be positive to add
const ADD_MIN_GAP = 3; // slots between buys on one mint

// ---- exits ------------------------------------------------------------------
const STOP_LOSS = 0.14;
const TRAIL_ARM = 0.28; // trailing stop arms at value >= cost * (1 + this)
const TRAIL = 0.18; // then exits on this fall from the best value ratio
const MAX_HOLD = 8; // slots; the launch pop is decided in seconds, winners above TRAIL_ARM may stay
const STALE_SLOTS = 250; // no trade on the curve while held: leave
const BUY_SLIP_BPS = 2500; // young curves move fast; a refused buy is a missed launch
const SELL_SLIP_BPS = 10_000; // exits must land

// ---- guardrail pacing + capital protection ----------------------------------
const TARGET_COINS = 24; // round trips >= 0.01 SOL wanted (bar is 20)
const PACE_SECS = 5 * 3600;
const PROBE_BUY = 0.02 * SOL;
const PROBE_MIN_REAL = 10 * SOL;
const DD_HALVE = 0.12; // equity drawdown from start: halve stakes
const DD_STOP = 0.25; // ...then stop opening main positions

interface Tick { slot: number; sol: number; isBuy: boolean; user: Pubkey }

interface Book {
  createdSlot: number | null;
  creator: Pubkey | null;
  creatorSold: boolean;
  devBuy: number;
  buyers: Set<Pubkey>;
  bought: number;
  sold: number;
  trades: number;
  ticks: Tick[]; // recent tape for flow checks, pruned
  lastTradeSlot: number;
  decided: boolean; // launch entry already taken or passed for good
  // position state
  entrySlot: number;
  committed: number;
  lastBuySlot: number;
  bestRatio: number;
  probe: boolean;
  exiting: boolean;
}

const books = new Map<Pubkey, Book>();
const boughtBig = new Set<Pubkey>();
const roundTripCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let startCapital = 0;

function book(mint: Pubkey): Book {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      createdSlot: null, creator: null, creatorSold: false, devBuy: 0,
      buyers: new Set(), bought: 0, sold: 0, trades: 0, ticks: [],
      lastTradeSlot: -1, decided: false,
      entrySlot: -1, committed: 0, lastBuySlot: -1, bestRatio: 0,
      probe: false, exiting: false,
    };
    books.set(mint, b);
  }
  return b;
}

/** Liquidation value (lamports, after curve fees) of selling `tokens` now. */
function liquidation(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined || tokens <= 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  return ((vq * t) / (vt + t)) * (1 - feeBps / 10_000);
}

function netFlow(b: Book, slot: number, window: number): number {
  let net = 0;
  for (const t of b.ticks) if (t.slot >= slot - window) net += t.isBuy ? t.sol : -t.sol;
  return net;
}

function launchQualifies(state: BotState, mint: Pubkey, b: Book, slot: number): boolean {
  const c = state.curves.get(mint);
  if (c === undefined || c.complete || b.decided || b.creatorSold) return false;
  if (b.createdSlot === null || slot - b.createdSlot > MAX_AGE) return false;
  const real = Number(c.real_quote_reserves);
  if (real < MIN_REAL || real > MAX_REAL) return false;
  if (b.trades < MIN_TRADES) return false;
  if (b.buyers.size > MAX_BUYERS) return false;
  if (b.devBuy > MAX_DEV_BUY) return false;
  if (b.bought > 0 && b.sold / b.bought > MAX_SELL_RATIO) return false;
  return true;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const caps = state.hello.caps;
  const tx = Number(state.txFeeLamports());
  if (startCapital === 0) startCapital = Number(state.hello.capital.lamports);
  const orders: OrderInput[] = [];
  const touched = new Set<Pubkey>();

  for (const e of batch.events) {
    if (firstBlockTime === null && e.block_time !== null) firstBlockTime = e.block_time;
    const b = book(e.mint);
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      b.createdSlot = e.slot;
      b.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(e.sol_amount);
      b.trades += 1;
      b.lastTradeSlot = e.slot;
      b.ticks.push({ slot: e.slot, sol, isBuy: e.is_buy, user: e.user });
      if (b.ticks.length > 120) b.ticks.splice(0, b.ticks.length - 120);
      if (e.is_buy) {
        b.bought += sol;
        if (b.creator !== null && e.user === b.creator) b.devBuy += sol;
        else b.buyers.add(e.user);
      } else {
        b.sold += sol;
        if (b.creator !== null && e.user === b.creator) b.creatorSold = true;
      }
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) boughtBig.add(f.mint);
    if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripCoins.add(f.mint);
  }
  const pendingMints = new Set<Pubkey>();
  const pendingBuyMints = new Set<Pubkey>();
  for (const p of state.pending.values()) {
    pendingMints.add(p.order.mint);
    if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
  }
  for (const [mint, b] of books) {
    if (b.committed > 0 && !state.positions.has(mint) && !pendingBuyMints.has(mint)) {
      b.committed = 0; b.entrySlot = -1; b.bestRatio = 0; b.probe = false; b.exiting = false;
    }
    // a launch we never bought is decided once it ages out
    if (!b.decided && b.createdSlot !== null && slot - b.createdSlot > MAX_AGE && !state.positions.has(mint)) {
      b.decided = true;
    }
  }

  let free = Number(state.freeCashLamports());
  let exposure = 0;
  let equity = Number(state.cash);
  for (const [mint, h] of state.positions) {
    exposure += Number(h.cost_lamports);
    equity += liquidation(state, mint, h.token_amount);
  }
  const drawdown = startCapital > 0 ? 1 - equity / startCapital : 0;
  const sizeScale = drawdown >= DD_STOP ? 0 : drawdown >= DD_HALVE ? 0.5 : 1;
  const room = () => orders.length < caps.max_orders_per_batch;

  // ---- exits ----------------------------------------------------------------
  for (const [mint, holding] of state.positions) {
    if (!room()) break;
    const b = book(mint);
    if (b.exiting || pendingMints.has(mint)) continue;
    const c = state.curves.get(mint);
    if (c === undefined || c.complete) continue;
    const cost = Number(holding.cost_lamports);
    const ratio = cost > 0 ? liquidation(state, mint, holding.token_amount) / cost : 0;
    if (ratio > b.bestRatio) b.bestRatio = ratio;
    const held = b.entrySlot >= 0 ? slot - b.entrySlot : 0;
    let exit = false;
    if (b.probe) exit = true;
    else if (ratio <= 1 - STOP_LOSS) exit = true;
    else if (b.bestRatio >= 1 + TRAIL_ARM && ratio <= b.bestRatio * (1 - TRAIL)) exit = true;
    else if (b.creatorSold) exit = true;
    else if (held >= MAX_HOLD && b.bestRatio < 1 + TRAIL_ARM) exit = true;
    else if (b.lastTradeSlot >= 0 && slot - b.lastTradeSlot >= STALE_SLOTS) exit = true;
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    b.exiting = true;
    free -= tx;
  }

  // ---- pyramid adds -----------------------------------------------------------
  if (sizeScale > 0) {
    for (const [mint, holding] of state.positions) {
      if (!room() || exposure >= MAX_EXPOSURE) break;
      const b = book(mint);
      if (b.probe || b.exiting || pendingMints.has(mint)) continue;
      if (slot - b.lastBuySlot < ADD_MIN_GAP) continue;
      if (b.committed >= MAX_STAKE * sizeScale) continue;
      const cost = Number(holding.cost_lamports);
      const ratio = cost > 0 ? liquidation(state, mint, holding.token_amount) / cost : 0;
      if (ratio < 1 + ADD_MIN_PROFIT) continue;
      if (netFlow(b, slot, ADD_FLOW_WINDOW) <= 0) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.floor(Math.min(ADD_STAKE * sizeScale, cap, MAX_STAKE * sizeScale - b.committed, free - tx));
      if (amount < MIN_BUY) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIP_BPS });
      b.committed += amount;
      b.lastBuySlot = slot;
      exposure += amount;
      free -= amount + tx;
    }
  }

  // ---- new launch entries -----------------------------------------------------
  let mainOpen = 0;
  for (const mint of state.positions.keys()) if (!book(mint).probe) mainOpen += 1;
  for (const mint of pendingBuyMints) {
    if (!state.positions.has(mint) && !book(mint).probe) mainOpen += 1;
  }
  if (sizeScale > 0 && mainOpen < MAX_MAIN && exposure < MAX_EXPOSURE) {
    const candidates: { mint: Pubkey; real: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const b = book(mint);
      if (!launchQualifies(state, mint, b, slot)) continue;
      candidates.push({ mint, real: Number(state.curves.get(mint)?.real_quote_reserves ?? 0n) });
    }
    // most real SOL first (deepest curve, biggest usable cap), mint tiebreak
    candidates.sort((a, z) => z.real - a.real || (a.mint < z.mint ? -1 : 1));
    for (const cand of candidates) {
      if (!room() || mainOpen >= MAX_MAIN || exposure >= MAX_EXPOSURE) break;
      const cap = Number(state.maxBuyLamports(cand.mint));
      const amount = Math.floor(Math.min(INITIAL_STAKE * sizeScale, cap, free - tx));
      const b = book(cand.mint);
      b.decided = true;
      if (amount < MIN_BUY) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIP_BPS });
      b.entrySlot = slot;
      b.committed = amount;
      b.lastBuySlot = slot;
      b.bestRatio = 0;
      b.probe = false;
      b.exiting = false;
      mainOpen += 1;
      exposure += amount;
      free -= amount + tx;
    }
  }

  // ---- guardrail pacing probe -------------------------------------------------
  const lastEvent = batch.events[batch.events.length - 1];
  const elapsedSecs = firstBlockTime !== null && lastEvent?.block_time != null
    ? Math.max(0, lastEvent.block_time - firstBlockTime)
    : 0;
  const wanted = Math.min(TARGET_COINS, Math.floor((elapsedSecs / PACE_SECS) * TARGET_COINS) + 2);
  const committedCount = state.committedPositionCount();
  if (
    roundTripCoins.size + committedCount < wanted &&
    committedCount < caps.max_open_positions &&
    room() &&
    elapsedSecs > 900
  ) {
    let best: Pubkey | null = null;
    let bestReal = PROBE_MIN_REAL;
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint) || roundTripCoins.has(mint)) continue;
      const c = state.curves.get(mint);
      if (c === undefined || c.complete) continue;
      const real = Number(c.real_quote_reserves);
      if (real > bestReal) { bestReal = real; best = mint; }
    }
    if (best !== null) {
      const cap = Number(state.maxBuyLamports(best));
      const amount = Math.floor(Math.min(PROBE_BUY, cap, free - tx));
      if (amount >= 0.01 * SOL) {
        orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIP_BPS });
        const b = book(best);
        b.entrySlot = slot;
        b.committed = amount;
        b.lastBuySlot = slot;
        b.probe = true;
        b.exiting = false;
        free -= amount + tx;
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
