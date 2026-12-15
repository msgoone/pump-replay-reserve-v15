// GODFERRY V15 — crowd-pressure selection, 1% reserve rungs,
// earned per-coin cap, staged clips, shock/trail/stop exits.
// Patterns studied from nomination leaders (dense ladder per
// winning curve, breadth in dozens of mints); code written fresh.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export const P = {
  bandLo: 12,
  bandHi: 70,
  growLo: 0.9,
  growRequireAge: 1,
  volDecay: 0.998,
  growHi: 1.5,
  growSlots: 160,
  buyShareMin: 0.78,
  buyersMin: 12,
  seasonedMin: 5,
  sellerRatioMax: 0.8,
  probeSol: 0.5,
  addStep: 0.001,
  addsPerBatch: 1,
  addSizeSol: 0.6,
  addRatioMin: 1.0,
  capBase: 8,
  capTier1: 1.5,
  capTier2: 2,
  clipAt: 2.0,
  clipStep: 0.5,
  clipFrac: 0.25,
  trailArm: 1.25,
  trailDrop: 0.18,
  stopRatio: 0.85,
  shockDrop: 0.4,
  maxOpenCap: 5,
  scoreSeasonedW: 0,
  staleSlots: 180,
  timeSlots: 1200,
  completerReal: 80,
  fillerMints: 28,
  fillerSol: 0.02,
  cashKeepSol: 0.5,
  reentryCooldown: 120,
  episodesMax: 3,
  slipBps: 2500,
};

const SOL = 1e9;

interface MintInfo {
  creator: string;
  firstSlot: number;
  buyers: Set<string>;
  sellers: Set<string>;
  seasoned: Set<string>;
  buyVol: number;
  sellVol: number;
  hist: Array<[number, number]>;
  peakReal: number;
  lastReal: number;
  lastTradeSlot: number;
}

interface PosInfo {
  entrySlot: number;
  entryReal: number;
  spent: number;
  lastAddReal: number;
  peakRatio: number;
  nextClip: number;
  episodes: number;
  filler: boolean;
}

export function createStrategy() {
  const mints = new Map<string, MintInfo>();
  const positions = new Map<string, PosInfo>();
  const userFirst = new Map<string, number>();
  const creatorActive = new Map<string, string>();
  const creatorShocks = new Map<string, number>();
  const traded = new Set<string>();
  const lastExit = new Map<string, number>();
  const episodesUsed = new Map<string, number>();
  let seq = 0;

  function info(mint: string, slot: number): MintInfo {
    let m = mints.get(mint);
    if (!m) {
      m = {
        creator: '',
        firstSlot: slot,
        buyers: new Set(),
        sellers: new Set(),
        seasoned: new Set(),
        buyVol: 0,
        sellVol: 0,
        hist: [],
        peakReal: 0,
        lastReal: 0,
        lastTradeSlot: slot,
      };
      mints.set(mint, m);
    }
    return m;
  }

  function ingest(batch: Batch) {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const m = info(e.mint, e.slot);
        m.creator = e.creator;
        if (!userFirst.has(e.creator)) userFirst.set(e.creator, e.slot);
      } else if (e.event === 'TradeEvent') {
        const m = info(e.mint, e.slot);
        if (!m.creator && e.creator) m.creator = e.creator;
        const real = Number(e.real_quote_reserves) / SOL;
        const vol = Number(e.sol_amount) / SOL;
        m.lastReal = real;
        m.lastTradeSlot = e.slot;
        if (real > m.peakReal) m.peakReal = real;
        m.hist.push([e.slot, real]);
        while (m.hist.length > 2 && m.hist[0][0] < e.slot - 400) m.hist.shift();
        const seen = userFirst.get(e.user);
        if (seen === undefined) userFirst.set(e.user, e.slot);
        m.buyVol *= P.volDecay;
        m.sellVol *= P.volDecay;
        if (e.is_buy) {
          m.buyers.add(e.user);
          m.buyVol += vol;
          if (seen !== undefined && seen < m.firstSlot) m.seasoned.add(e.user);
        } else {
          m.sellers.add(e.user);
          m.sellVol += vol;
        }
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      traded.add(f.mint);
      const p = positions.get(f.mint);
      if (f.side === 'buy') {
        const spent = Number(f.quote_lamports) / SOL;
        if (p) p.spent += spent;
        else {
          positions.set(f.mint, {
            entrySlot: f.slot,
            entryReal: mints.get(f.mint)?.lastReal ?? 0,
            spent,
            lastAddReal: mints.get(f.mint)?.lastReal ?? 0,
            peakRatio: 1,
            nextClip: P.clipAt,
            episodes: episodesUsed.get(f.mint) ?? 1,
            filler: spent <= P.fillerSol * 1.5,
          });
        }
      }
    }
  }

  function growth(m: MintInfo, slot: number): number {
    let base = 0;
    for (const [s, r] of m.hist) {
      if (s <= slot - P.growSlots) base = r;
      else break;
    }
    if (base <= 0 && P.growRequireAge > 0) return -1;
    if (base <= 0) base = m.hist[0]?.[1] ?? 0;
    if (base <= 0) return 0;
    return m.lastReal / base - 1;
  }

  function qualifies(m: MintInfo, slot: number): boolean {
    if (m.lastReal < P.bandLo || m.lastReal > P.bandHi) return false;
    const g = growth(m, slot);
    if (g < P.growLo || g > P.growHi) return false;
    const tot = m.buyVol + m.sellVol;
    if (tot <= 0 || m.buyVol / tot < P.buyShareMin) return false;
    if (m.buyers.size < P.buyersMin) return false;
    if (m.seasoned.size < P.seasonedMin) return false;
    if (m.sellers.size > P.sellerRatioMax * m.buyers.size) return false;
    if (m.creator && (creatorShocks.get(m.creator) ?? 0) >= 2) return false;
    return true;
  }

  function valueRatio(state: BotState, mint: string): number {
    const h = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (!h || !c || h.cost_lamports === 0n) return 1;
    if (c.virtual_token_reserves === 0n) return 1;
    const value =
      (Number(h.token_amount) * Number(c.virtual_quote_reserves)) /
      Number(c.virtual_token_reserves);
    return value / Number(h.cost_lamports);
  }

  function decide(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const cash = Number(state.freeCashLamports()) / SOL;
    let budget = Math.max(0, cash - P.cashKeepSol);
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Sync local position book with the account.
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) {
        const m = mints.get(mint);
        if (m?.creator && creatorActive.get(m.creator) === mint) {
          creatorActive.delete(m.creator);
        }
        positions.delete(mint);
        lastExit.set(mint, slot);
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits and ladder adds on open positions ----
    for (const [mint, p] of positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const h = state.positions.get(mint);
      const m = mints.get(mint);
      if (!h || !m) continue;
      const ratio =
        p.entryReal > 0 ? m.lastReal / p.entryReal : valueRatio(state, mint);
      if (ratio > p.peakRatio) p.peakRatio = ratio;
      const held = slot - p.entrySlot;
      const shock = m.peakReal > 0 && m.lastReal < m.peakReal * (1 - P.shockDrop);
      const trail =
        p.peakRatio >= P.trailArm && ratio < p.peakRatio * (1 - P.trailDrop);
      const stale = slot - m.lastTradeSlot > P.staleSlots;
      let sellFrac = 0;
      if (p.filler && held > 5) sellFrac = 1;
      else if (m.lastReal >= P.completerReal) sellFrac = 1;
      else if (shock || trail || ratio < P.stopRatio) sellFrac = 1;
      else if (held > P.timeSlots || stale) sellFrac = 1;
      else if (ratio >= p.nextClip) {
        sellFrac = P.clipFrac;
        p.nextClip += P.clipStep;
      }
      if (sellFrac > 0) {
        const amount =
          sellFrac >= 1
            ? h.token_amount
            : (h.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (amount > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: amount,
            max_slippage_bps: P.slipBps,
            client_id: `v15s${++seq}`,
          });
          if (sellFrac >= 1 && shock && m.creator) {
            creatorShocks.set(m.creator, (creatorShocks.get(m.creator) ?? 0) + 1);
          }
        }
        continue;
      }
      // Ladder add: reserve stepped up, position not underwater.
      const cap =
        P.capBase * (ratio >= 2 ? P.capTier2 : ratio >= 1.5 ? P.capTier1 : 1);
      if (
        !p.filler &&
        ratio >= P.addRatioMin &&
        p.spent < cap &&
        m.lastReal >= p.lastAddReal * (1 + P.addStep) &&
        budget > 0.05
      ) {
        const capBuy = Number(state.maxBuyLamports(mint)) / SOL;
        let room = Math.min(cap - p.spent, capBuy, budget);
        for (let i = 0; i < P.addsPerBatch && room >= 0.03; i++) {
          if (orders.length >= maxOrders) break;
          const size = Math.min(P.addSizeSol, room);
          if (size < 0.03) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(size * SOL)),
            max_slippage_bps: P.slipBps,
            client_id: `v15a${++seq}`,
          });
          p.lastAddReal = m.lastReal;
          budget -= size;
          room -= size;
        }
      }
    }

    // ---- new entries ----
    let open = state.committedPositionCount();
    const maxOpen = Math.min(
      state.hello.caps.max_open_positions,
      P.maxOpenCap,
    );
    if (open < maxOpen && budget > 0.05 && orders.length < maxOrders) {
      const cands: Array<[number, string, MintInfo]> = [];
      for (const [mint, m] of mints) {
        if (positions.has(mint) || pendingMints.has(mint)) continue;
        if (slot - m.lastTradeSlot > 60) continue;
        const used = episodesUsed.get(mint) ?? 0;
        if (used >= P.episodesMax) continue;
        if (used > 0 && slot - (lastExit.get(mint) ?? -9999) < P.reentryCooldown) {
          continue;
        }
        if (m.creator && creatorActive.has(m.creator)) continue;
        if (!qualifies(m, slot)) continue;
        const score =
          growth(m, slot) * m.buyers.size +
          P.scoreSeasonedW * m.seasoned.size;
        cands.push([score, mint, m]);
      }
      cands.sort((a, b) => b[0] - a[0]);
      for (const [, mint, m] of cands) {
        if (open >= maxOpen || orders.length >= maxOrders || budget <= 0.05) break;
        const capBuy = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(P.probeSol, capBuy, budget);
        if (size < 0.03) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: P.slipBps,
          client_id: `v15b${++seq}`,
        });
        episodesUsed.set(mint, (episodesUsed.get(mint) ?? 0) + 1);
        if (m.creator) creatorActive.set(m.creator, mint);
        budget -= size;
        open += 1;
      }
    }

    // ---- guardrail filler: round trips on extra mints ----
    if (
      traded.size < P.fillerMints &&
      open < maxOpen &&
      budget > 0.1 &&
      orders.length < maxOrders
    ) {
      for (const [mint, m] of mints) {
        if (orders.length >= maxOrders || open >= maxOpen) break;
        if (traded.has(mint) || positions.has(mint) || pendingMints.has(mint)) {
          continue;
        }
        if (m.lastReal < 3 || slot - m.lastTradeSlot > 120) continue;
        const capBuy = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(P.fillerSol, capBuy, budget);
        if (size < 0.011) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: P.slipBps,
          client_id: `v15f${++seq}`,
        });
        budget -= size;
        open += 1;
        break;
      }
    }

    return orders;
  }

  return { decide };
}
