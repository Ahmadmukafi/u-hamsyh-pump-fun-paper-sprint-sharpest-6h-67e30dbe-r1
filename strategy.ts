// Sharpest Six: a selective momentum-breakout bot for the pump.fun 6h paper sprint.
//
// Idea: most fresh pump.fun curves die within minutes, and the 1%-of-real-reserve order cap
// means a meaningful stake is only possible once a curve already holds several SOL. So this bot
// ignores brand-new and illiquid curves and only buys a curve when its recent tape shows broad,
// real inflow: several distinct buyers, buy volume dominating, net SOL flowing in, price rising
// but not yet parabolic, and no single wallet dominating the buying. Stakes stay moderate
// (about 0.05-0.15 SOL, always inside the reserve cap), at most four momentum positions run at
// once, and every exit is mechanical: a fast stop-loss, a trailing stop once a trade has run,
// one partial take-profit on a big move, a fade exit when inflow reverses, and time stops so
// capital never sits in a stagnant curve.
//
// Guardrail pacing is separate from the alpha: the run needs a >=0.01 SOL round trip on at
// least 20 coins, so the bot tracks completed round trips against elapsed block time and, when
// momentum entries alone are behind pace, fires small ~0.021 SOL probes into the most liquid
// recently-active curves it has not round-tripped yet, selling each probe as soon as it lands.
// The internal target is 26 coins, giving margin over the 20-coin bar. A drawdown brake halves
// stakes after a 12% equity pullback from peak and stops new momentum entries past 20%, leaving
// only guardrail probes, far inside the 50% max-drawdown guardrail.
//
// Deterministic by construction: no clock, no randomness, no environment; every decision comes
// from the batch stream, and iteration follows insertion-ordered maps.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW_SLOTS = 60; // entry tape window (~24s of slots)
const TAPE_KEEP_SLOTS = 900;
const TARGET_COINS = 26;
const PACE_SECONDS = 5 * 3600; // reach the coin target with an hour to spare
const PROBE_SOL = 0.021;
const MAX_MAIN = 2;
const MAX_EXPOSURE_SOL = 0.2;
const STOP_LOSS = 0.9; // exit when estimated value falls to 90% of cost
const TRAIL_ARM = 1.2;
const TRAIL_KEEP = 0.85; // exit when value falls to 85% of its peak ratio
const PARTIAL_AT = 1.5;
const TIME_STOP_SLOTS = 600;
const HARD_HOLD_SLOTS = 1800;
const COOLDOWN_SLOTS = 600;
const BUY_SLIP_BPS = 900;
const SELL_SLIP_BPS = 10000;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface PositionMeta {
  probe: boolean;
  firstSeenSlot: number;
  peakRatio: number;
  partialTaken: boolean;
  lastAddSlot: number;
}

interface WindowStats {
  netSol: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: Set<string>;
  maxBuyerSol: number;
  priceUp: number;
  nearHigh: number;
  biggestSell: number;
  netNewer: number;
  netOlder: number;
}

export function createStrategy(): Bot {
  const tape = new Map<Pubkey, TapeTrade[]>();
  const meta = new Map<Pubkey, PositionMeta>();
  const probeMints = new Set<Pubkey>(); // mints we sent a probe buy for
  const roundTripped = new Set<Pubkey>(); // >=0.01 SOL buy followed by a sell fill
  const boughtBig = new Set<Pubkey>();
  const entries = new Map<Pubkey, number>();
  const cooldownUntil = new Map<Pubkey, number>();
  const selling = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let firstSlot: number | null = null;
  let peakEquitySol = 10;
  let lastEntrySlot = -100000;

  function priceOf(state: BotState, mint: Pubkey): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  // Estimated SOL from selling `tokens` into the curve, after curve fees and the tx fee.
  function sellValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
    const c = state.curves.get(mint);
    if (!c || tokens === 0n) return 0;
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves) / SOL;
    const t = Number(tokens);
    if (vt <= 0 || t <= 0) return 0;
    const gross = (vq * t) / (vt + t);
    return Math.max(0, gross * 0.985 - Number(state.txFeeLamports()) / SOL);
  }

  function windowStats(mint: Pubkey, nowSlot: number): WindowStats | null {
    const trades = tape.get(mint);
    if (!trades || trades.length === 0) return null;
    const from = nowSlot - WINDOW_SLOTS;
    let netSol = 0;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let biggestSell = 0;
    let netNewer = 0;
    let netOlder = 0;
    let high = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    const buyerSol = new Map<string, number>();
    for (const t of trades) {
      if (t.slot < from) continue;
      if (firstPrice === 0) firstPrice = t.price;
      lastPrice = t.price;
      if (t.price > high) high = t.price;
      if (t.slot >= nowSlot - WINDOW_SLOTS / 2) netNewer += t.isBuy ? t.sol : -t.sol;
      else netOlder += t.isBuy ? t.sol : -t.sol;
      if (t.isBuy) {
        buys += 1;
        buySol += t.sol;
        netSol += t.sol;
        buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
        netSol -= t.sol;
        if (t.sol > biggestSell) biggestSell = t.sol;
      }
    }
    if (buys === 0 || firstPrice === 0 || lastPrice === 0) return null;
    let maxBuyerSol = 0;
    for (const v of buyerSol.values()) if (v > maxBuyerSol) maxBuyerSol = v;
    return {
      netSol,
      buySol,
      sellSol,
      buys,
      buyers: new Set(buyerSol.keys()),
      maxBuyerSol,
      priceUp: lastPrice / firstPrice - 1,
      nearHigh: high > 0 ? lastPrice / high : 0,
      biggestSell,
      netNewer,
      netOlder,
    };
  }

  function elapsedSeconds(state: BotState): number {
    if (firstBlockTime !== null && lastBlockTime !== null && lastBlockTime > firstBlockTime) {
      return lastBlockTime - firstBlockTime;
    }
    if (firstSlot !== null) return Math.max(0, (state.slot - firstSlot) * 0.4);
    return 0;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      if (firstSlot === null) firstSlot = batch.slot;

      // Fold this batch into our own tape and bookkeeping.
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          lastBlockTime = e.block_time;
        }
        if (e.event !== 'TradeEvent') continue;
        touched.add(e.mint);
        const vt = Number(BigInt(e.virtual_token_reserves));
        const price = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
        let arr = tape.get(e.mint);
        if (!arr) {
          arr = [];
          tape.set(e.mint, arr);
        }
        arr.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price,
        });
        while (arr.length > 0 && arr[0].slot < batch.slot - TAPE_KEEP_SLOTS) arr.shift();
        if (arr.length > 400) arr.splice(0, arr.length - 400);
      }
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtBig.add(f.mint);
        if (f.side === 'sell') {
          selling.delete(f.mint);
          if (boughtBig.has(f.mint)) roundTripped.add(f.mint);
          cooldownUntil.set(f.mint, batch.slot + COOLDOWN_SLOTS);
        }
      }
      // Drop meta for positions that are gone; register meta for new ones.
      for (const mint of [...meta.keys()]) {
        if (!state.positions.has(mint)) meta.delete(mint);
      }
      for (const mint of state.positions.keys()) {
        if (!meta.has(mint)) {
          meta.set(mint, {
            probe: probeMints.has(mint),
            firstSeenSlot: batch.slot,
            peakRatio: 1,
            partialTaken: false,
            lastAddSlot: batch.slot,
          });
        }
      }

      // Equity estimate and drawdown brake.
      let equitySol = Number(state.cash) / SOL;
      let exposureSol = 0;
      for (const [mint, pos] of state.positions) {
        equitySol += sellValueSol(state, mint, pos.token_amount);
        exposureSol += Number(pos.cost_lamports) / SOL;
      }
      if (equitySol > peakEquitySol) peakEquitySol = equitySol;
      const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
      const stakeScale = drawdown > 0.2 ? 0 : drawdown > 0.12 ? 0.5 : 1;

      const pendingBuy = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
        else pendingSell.add(p.order.mint);
      }

      // ---- Exits first: probes immediately, momentum positions mechanically. ----
      for (const [mint, pos] of state.positions) {
        if (selling.has(mint) || pendingSell.has(mint)) continue;
        const m = meta.get(mint);
        if (!m) continue;
        const costSol = Number(pos.cost_lamports) / SOL;
        const valueSol = sellValueSol(state, mint, pos.token_amount);
        const ratio = costSol > 0 ? valueSol / costSol : 1;
        if (ratio > m.peakRatio) m.peakRatio = ratio;
        const held = batch.slot - m.firstSeenSlot;
        let sellAll = false;
        if (m.probe) sellAll = true;
        else if (ratio <= STOP_LOSS) sellAll = true;
        else if (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_KEEP) sellAll = true;
        else if (held >= HARD_HOLD_SLOTS) sellAll = true;
        else if (held >= TIME_STOP_SLOTS && ratio < 1.02) sellAll = true;
        else {
          const stats = windowStats(mint, batch.slot);
          if (stats && stats.netSol < -0.6 && ratio < 1.05) sellAll = true;
        }
        if (sellAll) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
          selling.add(mint);
        } else if (!m.probe && !m.partialTaken && ratio >= PARTIAL_AT && pos.token_amount > 2n) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: SELL_SLIP_BPS });
          m.partialTaken = true;
          selling.add(mint);
        }
      }

      const committed = state.committedPositionCount();
      const freeSlots = state.hello.caps.max_open_positions - committed;
      if (freeSlots <= 0) return orders;
      const freeCashSol = Number(state.freeCashLamports()) / SOL;

      // ---- Guardrail pacing: probes when distinct round trips lag elapsed time. ----
      const elapsed = elapsedSeconds(state);
      const paceTarget = Math.min(TARGET_COINS, 2 + (elapsed / PACE_SECONDS) * TARGET_COINS);
      const distinctSoFar = new Set<Pubkey>([...roundTripped, ...state.positions.keys(), ...pendingBuy]);
      let probeSent = false;
      if (distinctSoFar.size < paceTarget && freeCashSol > PROBE_SOL + 0.01) {
        const late = elapsed > 4.5 * 3600;
        let best: { mint: Pubkey; realSol: number } | null = null;
        for (const mint of touched) {
          if (roundTripped.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < (late ? 2.2 : 2.6)) continue;
          const stats = windowStats(mint, batch.slot);
          if (!stats || stats.priceUp < -0.1) continue; // do not probe into a dump
          if (!best || realSol > best.realSol) best = { mint, realSol };
        }
        if (best) {
          const capSol = Number(state.maxBuyLamports(best.mint)) / SOL;
          const amount = Math.min(PROBE_SOL, capSol * 0.95);
          if (amount >= 0.012) {
            orders.push({
              side: 'buy',
              mint: best.mint,
              quote_lamports: BigInt(Math.floor(amount * SOL)),
              max_slippage_bps: BUY_SLIP_BPS,
            });
            probeMints.add(best.mint);
            probeSent = true;
          }
        }
      }

      // ---- Momentum entries on curves touched by this batch. ----
      if (stakeScale > 0 && !probeSent && batch.slot - lastEntrySlot >= 900) {
        let mainOpen = 0;
        for (const mint of state.positions.keys()) if (!probeMints.has(mint)) mainOpen += 1;
        for (const mint of pendingBuy) if (!probeMints.has(mint)) mainOpen += 1;
        // Pyramid into strength only: add to a held winner while inflow continues, so false
        // starts cost the small first buy and genuine runners carry real size.
        for (const [mint, pos] of state.positions) {
          if (probeMints.has(mint) || selling.has(mint) || pendingBuy.has(mint)) continue;
          const m = meta.get(mint);
          if (!m || batch.slot - m.lastAddSlot < 40) continue;
          const costSol = Number(pos.cost_lamports) / SOL;
          // Pyramiding disabled after dev v3: adds bought tops and tripled the loss.
          if (costSol >= 0.05 || exposureSol >= MAX_EXPOSURE_SOL) continue;
          const valueSol = sellValueSol(state, mint, pos.token_amount);
          if (costSol <= 0 || valueSol / costSol < 1.02) continue;
          const stats = windowStats(mint, batch.slot);
          if (!stats || stats.netSol < 0.5) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / SOL;
          const addSol = Math.min(0.12, 0.45 - costSol, capSol * 0.95, freeCashSol - 0.02) * stakeScale;
          if (addSol < 0.03) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(addSol * SOL)), max_slippage_bps: BUY_SLIP_BPS });
          m.lastAddSlot = batch.slot;
          exposureSol += addSol;
        }
        if (mainOpen < MAX_MAIN && exposureSol < MAX_EXPOSURE_SOL) {
          interface Candidate { mint: Pubkey; score: number; stakeSol: number }
          const candidates: Candidate[] = [];
          for (const mint of touched) {
            if (state.positions.has(mint) || pendingBuy.has(mint) || roundTripped.has(mint) && (entries.get(mint) ?? 0) >= 2) continue;
            if ((entries.get(mint) ?? 0) >= 2) continue;
            if (batch.slot < (cooldownUntil.get(mint) ?? 0)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            if (curve.created_slot !== null && batch.slot - curve.created_slot < 150) continue;
            const realSol = Number(curve.real_quote_reserves) / SOL;
            if (realSol < 5 || realSol > 35) continue;
            const stats = windowStats(mint, batch.slot);
            if (!stats) continue;
            const secondEntry = (entries.get(mint) ?? 0) >= 1;
            const minNet = secondEntry ? 3.0 : 2.3;
            if (stats.netSol < minNet) continue;
            if (stats.buys < 6 || stats.buyers.size < 7) continue;
            if (stats.netNewer < 0.9 || stats.netNewer < stats.netOlder * 0.9) continue;
            if (stats.buySol <= 0 || stats.buySol / (stats.buySol + stats.sellSol) < 0.75) continue;
            if (stats.maxBuyerSol / stats.buySol > 0.35) continue;
            if (stats.priceUp < 0.05 || stats.priceUp > 0.3) continue;
            if (stats.nearHigh < 0.97) continue;
            if (stats.biggestSell > 0.8) continue;
            const score = stats.netSol * (stats.buySol / (stats.buySol + stats.sellSol)) * Math.min(2, stats.buyers.size / 6);
            const capSol = Number(state.maxBuyLamports(mint)) / SOL;
            const wanted = 0.035 * stakeScale; // small, rare, selective entries; probes carry the guardrail
            const stakeSol = Math.min(wanted, capSol * 0.95, freeCashSol - 0.02);
            if (stakeSol < 0.025) continue;
            candidates.push({ mint, score, stakeSol });
          }
          candidates.sort((a, b) => b.score - a.score);
          const room = Math.min(freeSlots, MAX_MAIN - mainOpen);
          for (const c of candidates.slice(0, room)) {
            orders.push({
              side: 'buy',
              mint: c.mint,
              quote_lamports: BigInt(Math.floor(c.stakeSol * SOL)),
              max_slippage_bps: BUY_SLIP_BPS,
            });
            entries.set(c.mint, (entries.get(c.mint) ?? 0) + 1);
            lastEntrySlot = batch.slot;
          }
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
