// Pump.fun 6H paper sprint bot.
//
// Idea (barbell): most pump.fun bursts fade within minutes, so chasing
// generic momentum loses after fees. The one cohort that keeps running is
// coins already most of the way to graduation (real reserve 45+ SOL of the
// ~85 needed) while buy flow still dominates: real demand is carrying them
// to migration, and price must rise along the curve to get there. Those
// "runners" get real size. Everything else is only a tiny filler sleeve:
// momentum probes of a few hundredths of a SOL with tight exits, run just
// often enough to cover the 20-coin round-trip guardrail at negligible
// expected cost, never crowding out runner slots.
// Runner exits are a plain barrier: a wide take-profit (the curve math from
// 45 SOL reserve to graduation implies well over +100%, so a tight target
// truncates the tail that pays for the losers), a tighter stop-loss, and a
// 30-minute time stop. Filler exits are tighter, and filler coverage is
// paced across the 6-hour window instead of front-loaded. Signals are
// evaluated on every trade event inside a batch, not just at batch end,
// because a launch can move
// from signal to graduation within one slot. Entry counts increment on
// fill, so a rejected/failed buy does not burn the coin's one entry.
//
// Everything is deterministic: decisions use only hello/batch data (event
// timestamps are the clock), no wall time, randomness, network or env.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
const MIN_REAL_SOL = 6; // entry needs at least this much real reserve
const MAX_REAL_SOL = 82; // stay clear of graduation (~85) closing the curve
const MIN_TRADES = 25;
const MIN_BUYERS_ALL = 15;
const FLOW_WINDOW_SEC = 180;
const MIN_BUY_FLOW_SOL = 1.2; // buy volume inside the flow window
const MIN_BUY_SHARE = 0.62; // buys / (buys + sells) in the flow window
const MIN_BUYERS_RECENT = 6;
const MOM_WINDOW_SEC = 120;
const MIN_MOMENTUM = 0.08; // +8% over the momentum window
const MAX_MOMENTUM = 0.9; // beyond this the entry is chasing a spike
const MAX_PULLBACK_FROM_PEAK = 0.06; // vs the last 5 minutes' peak price
const RUNNER_MIN_REAL_SOL = 45; // per-batch decisions must catch the run earlier
const RUNNER_TARGET_SOL = 0.85; // one tranche: the 1% cap binds below this
const RUNNER_MAX_AGE_SEC = 300; // edge is launches that rocket to 45+ SOL fast
const FILLER_TARGET_SOL = 0.02; // 2x the 0.01 guardrail minimum, half the fee drag
const FILLER_COIN_GOAL = 23; // stop fillers once guardrail is safely covered
const MAX_CONCURRENT_FILLERS = 1;
const HARD_TP = 0.6; // runner net return that locks the whole position
const STOP_LOSS = -0.15;
const TIME_STOP_SEC = 30 * 60; // runner exit if not working after this long
const MAX_HOLD_SEC = 30 * 60; // runner exit regardless; recycle the slot
const STALE_SEC = 300; // no trades on the coin for this long -> leave
const REENTRY_COOLDOWN_SEC = 600;
const MAX_ENTRIES_PER_COIN = 1;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 3000; // exit certainty beats price protection in a dump
// Insurance sleeve: guarantee the 20-coin round-trip guardrail.
const GUARDRAIL_COINS = 23; // aim a little past the required 20
const INSURANCE_AFTER_SEC = 4 * 60 * 60; // late catch-up if pacing fell behind

interface PricePoint {
  ts: number;
  price: number;
}

interface FlowPoint {
  ts: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  mint: string;
  createdTs: number | null;
  creator: string | null;
  creatorSold: boolean;
  trades: number;
  lastTradeTs: number;
  lastPrice: number;
  realSol: number;
  buyersAll: Set<string>;
  hist: PricePoint[];
  flow: FlowPoint[];
  runnerEntries: number;
  fillerEntries: number;
  cooldownUntil: number;
}

interface PositionInfo {
  entryTs: number;
  peakNet: number;
  targetSol: number;
  adds: number;
  lastBuyTs: number;
  kind: 'runner' | 'filler';
}

const mints = new Map<string, MintInfo>();
const positions = new Map<string, PositionInfo>();
const boughtLamports = new Map<string, bigint>();
const soldMints = new Set<string>();
const orderKind = new Map<string, 'runner' | 'filler'>();
let firstTs: number | null = null;
let nowTs = 0;

function infoFor(mint: string): MintInfo {
  let info = mints.get(mint);
  if (!info) {
    info = {
      mint,
      createdTs: null,
      creator: null,
      creatorSold: false,
      trades: 0,
      lastTradeTs: 0,
      lastPrice: 0,
      realSol: 0,
      buyersAll: new Set<string>(),
      hist: [],
      flow: [],
      runnerEntries: 0,
      fillerEntries: 0,
      cooldownUntil: 0,
    };
    mints.set(mint, info);
  }
  return info;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Drop history/flow older than the widest window we query, but keep one
// price point just before the cutoff so "price N seconds ago" still works.
function prune(info: MintInfo): void {
  const histCutoff = nowTs - 900;
  let drop = 0;
  while (drop + 1 < info.hist.length && info.hist[drop + 1].ts <= histCutoff) drop++;
  if (drop > 0) info.hist.splice(0, drop);
  const flowCutoff = nowTs - FLOW_WINDOW_SEC;
  let fdrop = 0;
  while (fdrop < info.flow.length && info.flow[fdrop].ts < flowCutoff) fdrop++;
  if (fdrop > 0) info.flow.splice(0, fdrop);
}

function priceAgo(info: MintInfo, seconds: number): number | null {
  const target = nowTs - seconds;
  const hist = info.hist;
  if (hist.length === 0 || hist[0].ts > target + seconds * 0.35) return null;
  let lo = 0;
  let hi = hist.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (hist[mid].ts <= target) lo = mid;
    else hi = mid - 1;
  }
  return hist[lo].price > 0 ? hist[lo].price : null;
}

function peakPriceRecent(info: MintInfo, seconds: number): number {
  const cutoff = nowTs - seconds;
  let peak = info.lastPrice;
  for (let i = info.hist.length - 1; i >= 0; i--) {
    if (info.hist[i].ts < cutoff) break;
    if (info.hist[i].price > peak) peak = info.hist[i].price;
  }
  return peak;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyers: number;
  buyShare: number;
}

function flowStats(info: MintInfo, seconds: number): FlowStats {
  const cutoff = nowTs - seconds;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (let i = info.flow.length - 1; i >= 0; i--) {
    const f = info.flow[i];
    if (f.ts < cutoff) break;
    if (f.isBuy) {
      buySol += f.sol;
      buyers.add(f.user);
    } else {
      sellSol += f.sol;
    }
  }
  const total = buySol + sellSol;
  return { buySol, sellSol, buyers: buyers.size, buyShare: total > 0 ? buySol / total : 0 };
}

function ingest(batch: Batch): { touched: string[]; signals: Map<string, Candidate> } {
  const touched: string[] = [];
  const signals = new Map<string, Candidate>();
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (ts > nowTs) nowTs = ts;
    if (firstTs === null && ts > 0) firstTs = ts;
    const info = infoFor(e.mint);
    if (e.event === 'CreateEvent') {
      info.createdTs = ts;
      info.creator = e.creator;
      info.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (info.lastPrice > 0) info.hist.push({ ts, price: info.lastPrice });
    } else if (e.event === 'TradeEvent') {
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      info.trades++;
      info.lastTradeTs = ts;
      info.lastPrice = price;
      info.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      info.flow.push({ ts, isBuy: e.is_buy, sol, user: e.user });
      if (e.is_buy) info.buyersAll.add(e.user);
      if (info.creator !== null && e.user === info.creator && !e.is_buy) info.creatorSold = true;
      const last = info.hist[info.hist.length - 1];
      if (price > 0 && (!last || last.ts !== ts || Math.abs(price / last.price - 1) > 0.002)) {
        info.hist.push({ ts, price });
      }
      prune(info);
      touched.push(e.mint);
      if (!signals.has(e.mint) && !positions.has(e.mint)) {
        const sig = evaluateRunner(info) ?? evaluateFiller(info, false);
        if (sig) signals.set(e.mint, sig);
      }
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtLamports.set(f.mint, (boughtLamports.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
      const kind = orderKind.get(f.mint);
      const info = mints.get(f.mint);
      if (info && kind === 'runner') info.runnerEntries++;
      if (info && kind === 'filler') info.fillerEntries++;
    } else if (!f.client_id.startsWith('_')) {
      soldMints.add(f.mint);
    }
  }
  return { touched, signals };
}

function roundTripCoins(): number {
  let n = 0;
  for (const mint of soldMints) {
    if ((boughtLamports.get(mint) ?? 0n) >= 10_000_000n) n++;
  }
  return n;
}

// Estimated net return of selling the whole position into the curve now,
// after the ~1.25% curve fee and the fixed tx fee.
function netReturn(state: BotState, mint: string): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || holding.cost_lamports <= 0n) return null;
  const tokens = Number(holding.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || vq <= 0 || vt <= 0) return null;
  const grossOut = (vq * tokens) / (vt + tokens);
  const netOut = grossOut * 0.9875 - Number(state.txFeeLamports());
  return netOut / Number(holding.cost_lamports) - 1;
}

function pendingOn(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

interface Candidate {
  mint: string;
  score: number;
  targetSol: number;
  kind: 'runner' | 'filler';
  capSol: number; // per-batch size cap at the moment the signal fired
}

function commonChecks(info: MintInfo): boolean {
  if (nowTs < info.cooldownUntil) return false;
  if (nowTs - info.lastTradeTs > 20) return false;
  return info.realSol <= MAX_REAL_SOL && info.lastPrice > 0;
}

// Runner: a fresh launch that has already rocketed most of the way to
// graduation while buy flow still dominates. The same reserve level reached
// slowly (old coin) is a different, losing cohort, so age is capped.
function evaluateRunner(info: MintInfo): Candidate | null {
  if (!commonChecks(info) || info.creatorSold) return null;
  if (info.runnerEntries >= MAX_ENTRIES_PER_COIN) return null;
  if (info.realSol < RUNNER_MIN_REAL_SOL) return null;
  if (info.createdTs === null || nowTs - info.createdTs > RUNNER_MAX_AGE_SEC) return null;
  const flow = flowStats(info, FLOW_WINDOW_SEC);
  if (flow.buySol < 1.0 || flow.buyShare < 0.6 || flow.buyers < 3) return null;
  const score = info.realSol / 85 + flow.buyShare + Math.min(flow.buySol, 8) / 8;
  return { mint: info.mint, score, targetSol: RUNNER_TARGET_SOL, kind: 'runner', capSol: info.realSol / 100 };
}

// Filler: a plain momentum burst, traded tiny purely for guardrail coins.
function evaluateFiller(info: MintInfo, relaxed: boolean): Candidate | null {
  if (!commonChecks(info) || info.creatorSold) return null;
  if (info.fillerEntries >= MAX_ENTRIES_PER_COIN) return null;
  if (info.realSol < (relaxed ? 4 : MIN_REAL_SOL)) return null;
  if (!relaxed && (info.trades < MIN_TRADES || info.buyersAll.size < MIN_BUYERS_ALL)) return null;
  const flow = flowStats(info, FLOW_WINDOW_SEC);
  if (flow.buySol < (relaxed ? 0.5 : MIN_BUY_FLOW_SOL)) return null;
  if (flow.buyShare < (relaxed ? 0.55 : MIN_BUY_SHARE)) return null;
  if (flow.buyers < (relaxed ? 4 : MIN_BUYERS_RECENT)) return null;
  const past = priceAgo(info, MOM_WINDOW_SEC) ?? priceAgo(info, 60);
  if (past === null) return null;
  const momentum = info.lastPrice / past - 1;
  if (momentum < (relaxed ? 0.02 : MIN_MOMENTUM) || momentum > MAX_MOMENTUM) return null;
  const peak = peakPriceRecent(info, 300);
  if (peak > 0 && info.lastPrice / peak - 1 < -MAX_PULLBACK_FROM_PEAK) return null;
  const fast = flowStats(info, 60);
  if (fast.sellSol > fast.buySol && fast.sellSol > 0.4) return null;
  const score = momentum * 2 + flow.buyShare + Math.min(flow.buyers, 30) / 60;
  return { mint: info.mint, score, targetSol: FILLER_TARGET_SOL, kind: 'filler', capSol: info.realSol / 100 };
}

await runBot({
  onBatch(state, batch) {
    const { touched, signals } = ingest(batch);
    const orders: OrderInput[] = [];
    const elapsed = firstTs === null ? 0 : nowTs - firstTs;

    // Sync position bookkeeping with what the account actually holds.
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint) && !pendingOn(state, mint, 'buy')) {
        positions.delete(mint);
        const info = mints.get(mint);
        if (info) info.cooldownUntil = nowTs + REENTRY_COOLDOWN_SEC;
      }
    }

    // ---- exits ------------------------------------------------------------
    for (const [mint, pos] of positions) {
      const holding = state.positions.get(mint);
      if (!holding || pendingOn(state, mint, 'sell')) continue;
      const curve = state.curves.get(mint);
      if (curve?.complete) continue; // harness closes it
      const net = netReturn(state, mint);
      if (net === null) continue;
      if (net > pos.peakNet) pos.peakNet = net;
      const info = mints.get(mint);
      const heldSec = nowTs - pos.entryTs;
      const flow = info ? flowStats(info, 120) : null;
      const filler = pos.kind === 'filler';
      const tp = filler ? 0.09 : HARD_TP;
      const sl = filler ? -0.07 : STOP_LOSS;
      const timeStop = filler ? 360 : TIME_STOP_SEC;
      let exit = false;
      if (net >= tp) exit = true;
      else if (net <= sl) exit = true;
      else if (filler && flow && flow.sellSol > flow.buySol * 1.6 && flow.sellSol > 0.8 && net > 0) exit = true;
      else if (heldSec >= (filler ? 600 : MAX_HOLD_SEC)) exit = true;
      else if (heldSec >= timeStop && (filler ? net < 0.05 : true)) exit = true;
      else if (filler && info && nowTs - info.lastTradeTs > STALE_SEC && heldSec > STALE_SEC) exit = true;
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // ---- new entries --------------------------------------------------------
    const covered = roundTripCoins() + positions.size;
    const relaxedFiller = elapsed > INSURANCE_AFTER_SEC && covered < GUARDRAIL_COINS;
    // Pace filler coverage across the 6h window (4 up front, +1 per 15 min,
    // goal reached by ~4h45m) instead of front-loading every probe into the
    // first regime; late insurance overrides the pace if coverage is behind.
    // Runners count toward coverage, so a runner-rich window needs fewer
    // fillers. Deterministic: elapsed comes from event timestamps.
    const paceCap = Math.min(FILLER_COIN_GOAL, 4 + Math.floor(elapsed / 900));
    const wantFiller = covered < FILLER_COIN_GOAL && (covered < paceCap || relaxedFiller);
    const openFillers = [...positions.values()].filter((x) => x.kind === 'filler').length;
    const fillerRoom =
      openFillers < (relaxedFiller ? 3 : MAX_CONCURRENT_FILLERS) &&
      state.committedPositionCount() <= 1; // always keep slots open for runners
    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0 && orders.length < 12) {
      const seen = new Set<string>();
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (seen.has(mint) || positions.has(mint) || state.positions.has(mint)) continue;
        if (pendingOn(state, mint, 'buy')) continue;
        seen.add(mint);
        const info = mints.get(mint);
        if (!info) continue;
        let cand = signals.get(mint) ?? null;
        if (cand?.kind === 'filler' && !(wantFiller && fillerRoom)) cand = null;
        if (!cand) {
          cand = evaluateRunner(info) ??
            (wantFiller && fillerRoom ? evaluateFiller(info, relaxedFiller) : null);
        }
        if (cand && nowTs >= info.cooldownUntil) {
          candidates.push(cand);
        }
      }
      candidates.sort((a, b) =>
        (a.kind === b.kind ? b.score - a.score : a.kind === 'runner' ? -1 : 1) ||
        (a.mint < b.mint ? -1 : 1));
      // Drawdown brake: shrink size if equity has slipped materially.
      let equity = Number(state.cash) / SOL;
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        if (!curve) continue;
        const tokens = Number(holding.token_amount);
        equity += ((Number(curve.virtual_quote_reserves) * tokens) /
          (Number(curve.virtual_token_reserves) + tokens)) / SOL;
      }
      const sizeScale = equity < 6.5 ? 0 : equity < 7.5 ? 0.5 : 1;
      let slots = freeSlots;
      for (const cand of candidates) {
        if (slots <= 0 || orders.length >= 12) break;
        if (sizeScale === 0 && cand.kind === 'runner') continue;
        if (state.curves.get(cand.mint)?.complete) continue;
        const stateCap = state.maxBuyLamports(cand.mint);
        const signalCap = BigInt(Math.floor(cand.capSol * SOL));
        const cap = stateCap > 0n && stateCap < signalCap ? stateCap : signalCap;
        const scale = cand.kind === 'filler' ? 1 : sizeScale;
        const target = BigInt(Math.floor(cand.targetSol * scale * SOL));
        const size = cap < target ? cap : target;
        if (size < 15_000_000n) continue; // below this fees dominate
        if (size + state.txFeeLamports() > state.freeCashLamports()) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: size,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        orderKind.set(cand.mint, cand.kind);
        positions.set(cand.mint, {
          entryTs: nowTs,
          peakNet: -1,
          targetSol: cand.targetSol * scale,
          adds: 0,
          lastBuyTs: nowTs,
          kind: cand.kind,
        });
        slots--;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
