// Crowd-confirmed launch trader for the pump.fun bonding-curve replay.
//
// Idea, in one paragraph: almost every fresh pump.fun coin bleeds out, so
// the bot does not bet on launches in general — it bets only on launches
// where a real crowd already showed up, and it bets bigger the hotter the
// launch. A coin qualifies when, inside its first slots, at least six
// different wallets other than the creator bought it and the creator has not
// sold a single token. Two tiers:
//
//   - SELECT: ten or more distinct early buyers. These are the rare launches
//     with a genuine crowd behind them (about 25 of them in the 24h dev
//     window, winning roughly half their round trips). They get the full
//     0.20 SOL stake and an 8-slot leash.
//   - FILLER: six to nine early buyers. These are near breakeven at small
//     size and exist mainly to clear the competition's guardrail (at least
//     20 distinct mints with a >= 0.01 SOL round trip) in the short 6h
//     final window. They get 0.02 SOL and a 10-slot leash, and at most
//     three of them may be open at once so they can never crowd out a
//     SELECT entry.
//
// Both tiers bank half the position at +12%, cut everything at -12%, trail
// the rest -20% from its peak, and exit at once if the creator sells.
// Losers cost a small slice of a small stake; the few coins that run pay for
// the rest. The point is asymmetry, and the exits are deliberately fast: the
// median fresh coin drifts down within a few slots, so holding longer only
// bleeds.
//
// How the replay reaches the bot: the harness opens with a hello message
// (capital, caps, fees, latency), then sends one batch per slot carrying that
// slot's chain events, the latest marks, and the fills of earlier orders.
// The bot answers every batch with one reply holding that batch's orders.
// Orders decided on the batch for one slot fill two slots later, so every
// decision here is made on reserves that are already two slots old by the
// time the trade lands — the entry rules are deliberately coarse for that
// reason (crowd counts and flow direction, never a knife-edge price).
//
// Deterministic by construction: no clock, no randomness, no I/O, no
// environment reads. Iteration is over insertion-ordered maps fed by the
// batch stream, and all money math is integer lamports, so two executions
// of the same replay produce the same orders byte for byte.

import {
  BPS,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** First slot after creation at which a first buy may be decided. */
  minAge: number;
  /** Last slot after creation at which a first buy (or an add) may be decided. */
  maxAge: number;
  /** Smallest real SOL reserve a coin must hold before we touch it. */
  minRealSolLamports: bigint;
  /** Distinct non-creator buyers in the coin's first earlySlots slots for the SELECT tier. */
  selectBuyers: number;
  /** Distinct non-creator buyers in the coin's first earlySlots slots for the FILLER tier. */
  fillerBuyers: number;
  /** Length of the "early" window, in slots after creation. */
  earlySlots: number;
  /** Most SOL a SELECT position may hold in total (first buy + adds). */
  selectStakeLamports: bigint;
  /** Most SOL a FILLER position may hold in total (first buy + adds). */
  fillerStakeLamports: bigint;
  /** Smallest single buy worth paying a transaction fee for. */
  minBuyLamports: bigint;
  /** Smallest add-on buy. */
  minAddLamports: bigint;
  /** Sell half the position once its value is this far over its basis (bps). */
  takeProfitBps: number;
  /** Sell everything once its value is this far under its basis (bps). */
  stopLossBps: number;
  /** After the first take-profit, sell the rest on a fall of this much (bps) from its best value. */
  trailBps: number;
  /** Sell a SELECT position after holding this many slots. */
  selectHoldSlots: number;
  /** Sell a FILLER position after holding this many slots. */
  fillerHoldSlots: number;
  /** Most FILLER positions open at once (SELECT entries always have room). */
  maxFillerOpen: number;
  /** Exit at once when the creator sells while we hold. */
  exitOnCreatorSell: boolean;
  /** Lookback for the flow / near-high checks, in slots. */
  windowSlots: number;
  /** Price now must be at least this share (bps) of the window high. */
  nearHighBps: number;
  /** Price now over the creation price, at most (bps): never chase a coin already up multiples. */
  maxRunupBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 1,
  minRealSolLamports: 300_000_000n, // 0.3 SOL
  selectBuyers: 10,
  fillerBuyers: 6,
  earlySlots: 10,
  selectStakeLamports: 200_000_000n, // 0.20 SOL
  fillerStakeLamports: 12_000_000n, // 0.012 SOL
  minBuyLamports: 10_000_000n, // 0.01 SOL: the guardrail's round-trip floor
  minAddLamports: 10_000_000n, // 0.01 SOL
  takeProfitBps: 1200, // +12%
  stopLossBps: 1200, // -12%
  trailBps: 2000, // -20% from the peak
  selectHoldSlots: 10,
  fillerHoldSlots: 10,
  maxFillerOpen: 3,
  exitOnCreatorSell: true,
  windowSlots: 30,
  nearHighBps: 9700, // within 3% of the window high
  maxRunupBps: 50000, // 5x over the creation price
};

/** Curve fees on a trade: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  solLamports: bigint;
  priceNum: bigint; // virtual quote reserves at the trade
  priceDen: bigint; // virtual token reserves at the trade
}

/** Everything remembered about one coin's opening tape. */
interface Coin {
  createdSlot: number | null;
  creator: Pubkey | null;
  createVq: bigint;
  createVt: bigint;
  earlyBuyers: Set<Pubkey>;
  creatorSold: boolean;
  ticks: Tick[];
  /** A first buy was sent for this coin; it gets exactly one entry attempt. */
  decided: boolean;
  /** The tier its entry was sent at ('select' | 'filler'), if any. */
  tier: 'select' | 'filler' | null;
  /** The curve completed: no more orders on it. */
  complete: boolean;
}

/** A position we hold, with its own running basis and peak. */
interface Held {
  openedSlot: number;
  /** SOL spent on the tokens still held, curve fees inside, tx fees added. */
  basisLamports: bigint;
  /** Best sell value seen so far (lamports, tx fee already deducted). */
  peakLamports: bigint;
  tookProfit: boolean;
  investedLamports: bigint;
  /** The tier this position was entered at: its stake target and leash. */
  tier: 'select' | 'filler';
  stakeLamports: bigint;
  holdSlots: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        createdSlot: null,
        creator: null,
        createVq: 0n,
        createVt: 1n,
        earlyBuyers: new Set(),
        creatorSold: false,
        ticks: [],
        decided: false,
        tier: null,
        complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net lamports bought minus sold over the last `windowSlots` slots. */
  const recentFlow = (c: Coin, now: number): bigint => {
    let net = 0n;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i]!;
      if (t.slot <= now - p.windowSlots) break;
      net += t.isBuy ? t.solLamports : -t.solLamports;
    }
    return net;
  };

  /** Highest price seen over the last `windowSlots` slots, as (num, den). */
  const windowHigh = (c: Coin, now: number): { num: bigint; den: bigint } | null => {
    let best: { num: bigint; den: bigint } | null = null;
    let count = 0;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i]!;
      if (t.slot <= now - p.windowSlots) break;
      count++;
      if (best === null || t.priceNum * best.den > best.num * t.priceDen) {
        best = { num: t.priceNum, den: t.priceDen };
      }
    }
    return count >= 3 ? best : null;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txFee = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;

      // --- Fold this batch's fills into the positions we track. ---
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          // A harness close (completion / flatten / write-off): forget the coin.
          held.delete(f.mint);
          continue;
        }
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          const h = held.get(f.mint);
          const spent = BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports);
          if (h === undefined) {
            const c = coins.get(f.mint);
            const tier = c?.tier ?? 'filler';
            held.set(f.mint, {
              openedSlot: f.slot,
              basisLamports: spent,
              peakLamports: 0n,
              tookProfit: false,
              investedLamports: BigInt(f.quote_lamports),
              tier,
              stakeLamports: tier === 'select' ? p.selectStakeLamports : p.fillerStakeLamports,
              holdSlots: tier === 'select' ? p.selectHoldSlots : p.fillerHoldSlots,
            });
          } else {
            h.basisLamports += spent;
            h.investedLamports += BigInt(f.quote_lamports);
          }
        } else {
          // A sell: shrink the basis in proportion to the tokens sold.
          const h = held.get(f.mint);
          if (h !== undefined) {
            const pos = state.positions.get(f.mint);
            const sold = BigInt(f.token_amount);
            const stillHeld = pos === undefined ? 0n : pos.token_amount;
            const before = sold + stillHeld;
            if (before > 0n) h.basisLamports = (h.basisLamports * stillHeld) / before;
          }
        }
      }
      // A position the account no longer shows, with nothing in flight, is gone.
      for (const mint of [...held.keys()]) {
        if (state.positions.has(mint)) continue;
        let inFlight = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint) {
            inFlight = true;
            break;
          }
        }
        if (!inFlight) held.delete(mint);
      }

      // --- Read the batch's events into the per-coin tapes. ---
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.createdSlot = e.slot;
          c.creator = e.creator;
          c.createVq = BigInt(e.virtual_quote_reserves);
          c.createVt = BigInt(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          c.ticks.push({
            slot: e.slot,
            isBuy: e.is_buy,
            solLamports: BigInt(e.sol_amount),
            priceNum: BigInt(e.virtual_quote_reserves),
            priceDen: BigInt(e.virtual_token_reserves),
          });
          if (c.createdSlot !== null && e.slot <= c.createdSlot + p.earlySlots) {
            if (e.is_buy) {
              if (e.user !== c.creator) c.earlyBuyers.add(e.user);
            } else if (e.user === c.creator) {
              c.creatorSold = true;
            }
          }
        } else {
          coinOf(e.mint).complete = true;
        }
      }
      // Drop ticks older than the lookback so the tapes stay short.
      for (const c of coins.values()) {
        let cut = 0;
        while (cut < c.ticks.length && c.ticks[cut]!.slot <= now - p.windowSlots) cut++;
        if (cut > 0) c.ticks.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
        const m = marks.get(mint);
        if (m !== undefined) {
          return { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) };
        }
        const curve = state.curves.get(mint);
        if (curve === undefined) return null;
        return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
      };
      const hasPending = (mint: Pubkey, side: 'buy' | 'sell'): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === side) return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];

      // --- Exits first: bank winners, cut losers, never overstay. ---
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (hasPending(mint, 'sell')) continue;
        const h = held.get(mint);
        const r = reservesOf(mint);
        if (r === null) continue;
        const value = sellValue(pos.token_amount, r.vq, r.vt) - txFee;
        const basis = h === undefined ? BigInt(pos.cost_lamports) + txFee : h.basisLamports;
        const hh = h ?? {
          openedSlot: now,
          basisLamports: basis,
          peakLamports: 0n,
          tookProfit: false,
          investedLamports: basis,
          tier: 'filler' as const,
          stakeLamports: p.fillerStakeLamports,
          holdSlots: p.fillerHoldSlots,
        };
        if (h === undefined) held.set(mint, hh);
        if (value > hh.peakLamports) hh.peakLamports = value;

        let exitAll = false;
        let takeHalf = false;
        if (value * BPS <= basis * (BPS - BigInt(p.stopLossBps))) exitAll = true;
        else if (!hh.tookProfit && value * BPS >= basis * (BPS + BigInt(p.takeProfitBps))) takeHalf = true;
        else if (hh.tookProfit && value * BPS <= hh.peakLamports * (BPS - BigInt(p.trailBps))) exitAll = true;
        else if (
          !hh.tookProfit &&
          hh.peakLamports * BPS >= basis * (BPS + BigInt(p.takeProfitBps)) &&
          value * BPS <= hh.peakLamports * (BPS - BigInt(p.trailBps))
        ) {
          exitAll = true;
        } else if (now - hh.openedSlot >= hh.holdSlots) {
          exitAll = true;
        }
        const c = coins.get(mint);
        if (p.exitOnCreatorSell && c !== undefined && c.creatorSold) exitAll = true;

        if (takeHalf) {
          const half = pos.token_amount / 2n;
          if (half > 0n && half < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            hh.tookProfit = true;
            hh.peakLamports = value;
            continue;
          }
          exitAll = true;
        }
        if (!exitAll) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Entries and scale-ins. ---
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      for (const [mint, c] of coins) {
        if (orders.length >= cap) break;
        if (c.complete || c.createdSlot === null) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const age = now - c.createdSlot;
        if (age < p.minAge || age > p.maxAge) continue;
        if (hasPending(mint, 'buy')) continue;
        const h = held.get(mint);
        if (h !== undefined && h.tookProfit) continue;

        const rq = curve.real_quote_reserves;
        if (rq < p.minRealSolLamports) continue;
        const buyCap = state.maxBuyLamports(mint);
        const flow = recentFlow(c, now);
        if (flow <= 0n) continue;
        const high = windowHigh(c, now);
        if (high === null) continue;
        const r = reservesOf(mint);
        if (r === null) continue;
        // Price now at least nearHighBps of the window high.
        if (r.vq * high.den * BPS < high.num * r.vt * BigInt(p.nearHighBps)) continue;
        // Never chase a coin already up multiples from its creation price.
        if (c.createVq > 0n && r.vq * c.createVt * BPS > c.createVq * r.vt * BigInt(p.maxRunupBps)) continue;

        if (h === undefined) {
          // First buy: the crowd test, in two tiers.
          if (c.decided) continue;
          const tier: 'select' | 'filler' =
            c.earlyBuyers.size >= p.selectBuyers ? 'select' : 'filler';
          if (c.earlyBuyers.size < p.fillerBuyers) continue;
          if (c.creatorSold) continue;
          if (open >= state.hello.caps.max_open_positions) continue;
          if (tier === 'filler') {
            let fillerOpen = 0;
            for (const hh of held.values()) if (hh.tier === 'filler') fillerOpen++;
            if (fillerOpen >= p.maxFillerOpen) continue;
          }
          const stake = tier === 'select' ? p.selectStakeLamports : p.fillerStakeLamports;
          const amount = buyCap < stake ? buyCap : stake;
          if (amount < p.minBuyLamports) continue;
          if (free < amount + txFee) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          free -= amount + txFee;
          c.decided = true;
          c.tier = tier;
          open += 1;
        } else {
          // Scale in while the crowd keeps buying, up to the tier's stake target.
          if (h.investedLamports >= h.stakeLamports) continue;
          if (state.positions.get(mint) === undefined) continue;
          const room = h.stakeLamports - h.investedLamports;
          const amount = buyCap < room ? buyCap : room;
          if (amount < p.minAddLamports) continue;
          if (free < amount + txFee) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          free -= amount + txFee;
        }
      }
      return orders;
    },
  };
}
