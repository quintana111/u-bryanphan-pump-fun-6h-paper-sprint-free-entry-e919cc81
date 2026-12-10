/**
 * strategy.ts — "Run-up rider" for the pumpfun-replay template
 * (pumpfun-forward-6h, ranked by net_pnl in lamports).
 *
 * Idea (from backtests on the kit's frozen dev dataset): the edge is
 * momentum-after-confirmation, not launch sniping and not late
 * pyramiding. We enter only when a coin's price first crosses ~1.25x
 * its create price with real buyer inflow behind it, then ride the
 * run-up with a stop loss, a take profit, a trailing stop and a
 * max-hold cap.
 *
 * Pure and deterministic: no clock, no randomness, no environment
 * access. State lives in insertion-ordered Maps only, so two runs over
 * the same replay produce byte-identical action logs.
 *
 * The Params interface is tunable: the coordinator's sim tools can
 * sweep parameters by passing JSON overrides to createStrategy()
 * without any code edits.
 */

export interface Params {
  /** Enter when price first crosses this multiple of create price. */
  entryMult: number;
  /** Never enter above this multiple of create price. */
  entryCapMult: number;
  /** Minimum coin age in slots at entry. */
  minAgeSlots: number;
  /** Maximum coin age in slots at entry. */
  maxAgeSlots: number;
  /** Length of the inflow window in slots. */
  inflowWindowSlots: number;
  /** Minimum net SOL inflow (buys minus sells) over the window. */
  minInflowSol: number;
  /** Minimum distinct buyers in the window. */
  minBuyers: number;
  /** Minimum buy trades in the window. */
  minBuys: number;
  /** Price must be at least this fraction of the window high. */
  windowHighRatio: number;
  /** Minimum real SOL reserve at entry. */
  minReserveSol: number;
  /** Maximum real SOL reserve at entry. */
  maxReserveSol: number;
  /** SOL staked on the first (and only) buy per entry. */
  stakeSol: number;
  /** Maximum total SOL exposed across all open positions. */
  maxExposureSol: number;
  /** Maximum open positions at once. */
  maxPositions: number;
  /** Stop loss, as a fraction of entry price (negative). */
  stopLossPct: number;
  /** Take profit, as a fraction of entry price. */
  takeProfitPct: number;
  /** Trailing stop arms once price rises this far above entry. */
  trailingArmPct: number;
  /** Trailing stop sells this far below the peak once armed. */
  trailingPct: number;
  /** Maximum slots to hold a position. */
  maxHoldSlots: number;
  /** Slots to wait before re-entering a coin we just exited. */
  cooldownSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  entryMult: 1.15,
  entryCapMult: 3.0,
  minAgeSlots: 5,
  maxAgeSlots: 3000,
  inflowWindowSlots: 60,
  minInflowSol: 0,
  minBuyers: 1,
  minBuys: 1,
  windowHighRatio: 0.8,
  minReserveSol: 0.5,
  maxReserveSol: 50,
  stakeSol: 0.08,
  maxExposureSol: 4.0,
  maxPositions: 8,
  stopLossPct: -0.15,
  takeProfitPct: 0.6,
  trailingArmPct: 0.25,
  trailingPct: 0.25,
  maxHoldSlots: 1200,
  cooldownSlots: 300,
};

/** One trade from the replay, already normalised by main.ts. */
export interface TradeEvent {
  mint: string;
  slot: number;
  /** SOL per token at this trade. */
  price: number;
  /** SOL value moved by this trade. */
  solAmount: number;
  isBuy: boolean;
  buyer: string;
  seller: string;
  creator: string;
  creatorSold: boolean;
  /** Real SOL reserve of the bonding curve. */
  reserveSol: number;
  /** Price at mint creation. */
  createPrice: number;
  /** Slot the mint was created. */
  createSlot: number;
}

export interface Order {
  mint: string;
  side: "buy" | "sell";
  /** SOL amount for the order. */
  sol: number;
}

interface WindowTrade {
  slot: number;
  price: number;
  sol: number;
  isBuy: boolean;
  buyer: string;
}

interface Position {
  entrySlot: number;
  entryPrice: number;
  sizeSol: number;
  peakPrice: number;
  trailingArmed: boolean;
}

interface CoinTape {
  mint: string;
  createSlot: number;
  createPrice: number;
  creator: string;
  creatorSold: boolean;
  reserveSol: number;
  prevPrice: number;
  lastPrice: number;
  windowHigh: number;
  window: WindowTrade[];
  position: Position | null;
  /** Slot of the last exit from this coin, or -1 if never exited. */
  lastExitSlot: number;
}

export function createStrategy(overrides: Partial<Params> = {}) {
  const params: Params = { ...DEFAULT_PARAMS, ...overrides };

  // Insertion-ordered: iteration order is deterministic.
  const tapes = new Map<string, CoinTape>();
  let openPositions = 0;
  let openExposureSol = 0;

  function getTape(t: TradeEvent): CoinTape {
    let tape = tapes.get(t.mint);
    if (tape === undefined) {
      const createPrice = t.createPrice > 0 ? t.createPrice : t.price;
      const createSlot = t.createSlot > 0 ? t.createSlot : t.slot;
      tape = {
        mint: t.mint,
        createSlot,
        createPrice,
        creator: t.creator,
        creatorSold: false,
        reserveSol: t.reserveSol,
        prevPrice: t.price,
        lastPrice: t.price,
        windowHigh: createPrice,
        window: [],
        position: null,
        lastExitSlot: -1,
      };
      tapes.set(t.mint, tape);
    }
    return tape;
  }

  function pruneWindow(tape: CoinTape, nowSlot: number): void {
    const cutoff = nowSlot - params.inflowWindowSlots;
    while (tape.window.length > 0 && tape.window[0].slot < cutoff) {
      tape.window.shift();
    }
    // Recompute the window high from the surviving trades.
    let high = tape.lastPrice;
    for (const w of tape.window) {
      if (w.price > high) high = w.price;
    }
    tape.windowHigh = high;
  }

  function windowStats(tape: CoinTape): {
    inflowSol: number;
    buyCount: number;
    buyerCount: number;
  } {
    let inflowSol = 0;
    let buyCount = 0;
    const buyers = new Set<string>();
    for (const w of tape.window) {
      if (w.isBuy) {
        inflowSol += w.sol;
        buyCount += 1;
        if (w.buyer !== "") buyers.add(w.buyer);
      } else {
        inflowSol -= w.sol;
      }
    }
    return { inflowSol, buyCount, buyerCount: buyers.size };
  }

  function closePosition(tape: CoinTape): Order {
    const pos = tape.position as Position;
    tape.position = null;
    openPositions -= 1;
    openExposureSol -= pos.sizeSol;
    return { mint: tape.mint, side: "sell", sol: pos.sizeSol };
  }

  function checkExits(tape: CoinTape, t: TradeEvent): Order | null {
    const pos = tape.position;
    if (pos === null) return null;

    // Peak tracks the best price since entry; the trailing stop trails it.
    if (t.price > pos.peakPrice) pos.peakPrice = t.price;

    // Creator dumping is an immediate exit, whatever the price.
    if (tape.creatorSold) return closePosition(tape);

    // Stop loss.
    if (t.price <= pos.entryPrice * (1 + params.stopLossPct)) {
      return closePosition(tape);
    }
    // Take profit.
    if (t.price >= pos.entryPrice * (1 + params.takeProfitPct)) {
      return closePosition(tape);
    }
    // Trailing stop: arms at +25%, then sells 25% below the peak.
    if (!pos.trailingArmed && pos.peakPrice >= pos.entryPrice * (1 + params.trailingArmPct)) {
      pos.trailingArmed = true;
    }
    if (pos.trailingArmed && t.price <= pos.peakPrice * (1 - params.trailingPct)) {
      return closePosition(tape);
    }
    // Max hold.
    if (t.slot - pos.entrySlot >= params.maxHoldSlots) {
      return closePosition(tape);
    }
    return null;
  }

  function checkEntry(tape: CoinTape, t: TradeEvent): Order | null {
    // Only a buy can trigger an entry: we want buyer inflow, not a
    // sell-driven price print.
    if (!t.isBuy) return null;
    if (tape.position !== null) return null;

    // "First crosses": price moves from below the entry multiple to at
    // or above it on this trade, and stays under the entry cap.
    const entryPrice = tape.createPrice * params.entryMult;
    const capPrice = tape.createPrice * params.entryCapMult;
    if (!(tape.prevPrice < entryPrice && t.price >= entryPrice)) return null;
    if (t.price > capPrice) return null;

    // Coin age.
    const age = t.slot - tape.createSlot;
    if (age < params.minAgeSlots || age > params.maxAgeSlots) return null;

    // Creator must not have sold.
    if (tape.creatorSold) return null;

    // Cooldown after an exit: don't chase the same coin straight back
    // into a position we just closed.
    if (tape.lastExitSlot >= 0 && t.slot - tape.lastExitSlot < params.cooldownSlots) {
      return null;
    }

    // Real SOL reserve must look like a live, tradeable curve.
    if (tape.reserveSol < params.minReserveSol || tape.reserveSol > params.maxReserveSol) {
      return null;
    }

    // Inflow window: net inflow, distinct buyers, buy count.
    const stats = windowStats(tape);
    if (stats.inflowSol < params.minInflowSol) return null;
    if (stats.buyerCount < params.minBuyers) return null;
    if (stats.buyCount < params.minBuys) return null;

    // Price must be holding near the window high, not fading already.
    if (t.price < tape.windowHigh * params.windowHighRatio) return null;

    // Book limits: position count and total exposure.
    if (openPositions >= params.maxPositions) return null;
    if (openExposureSol + params.stakeSol > params.maxExposureSol) return null;

    tape.position = {
      entrySlot: t.slot,
      entryPrice: t.price,
      sizeSol: params.stakeSol,
      peakPrice: t.price,
      trailingArmed: false,
    };
    openPositions += 1;
    openExposureSol += params.stakeSol;
    return { mint: tape.mint, side: "buy", sol: params.stakeSol };
  }

  function onTrade(t: TradeEvent): Order[] {
    const tape = getTape(t);

    // A sell by the creator marks the coin as creator-sold even if the
    // replay event does not carry the flag explicitly.
    if (!t.isBuy && t.seller !== "" && tape.creator !== "" && t.seller === tape.creator) {
      tape.creatorSold = true;
    }
    if (t.creatorSold) tape.creatorSold = true;
    if (t.reserveSol > 0) tape.reserveSol = t.reserveSol;

    tape.prevPrice = tape.lastPrice;
    tape.lastPrice = t.price;
    tape.window.push({
      slot: t.slot,
      price: t.price,
      sol: t.solAmount,
      isBuy: t.isBuy,
      buyer: t.buyer,
    });
    pruneWindow(tape, t.slot);

    if (tape.position !== null) {
      const exit = checkExits(tape, t);
      if (exit !== null) {
        tape.lastExitSlot = t.slot;
        return [exit];
      }
      return [];
    }
    const entry = checkEntry(tape, t);
    if (entry !== null) return [entry];
    return [];
  }

  function onSlot(slot: number): Order[] {
    // Sweep for max-hold exits on coins that stopped trading.
    const orders: Order[] = [];
    for (const tape of tapes.values()) {
      const pos = tape.position;
      if (pos === null) continue;
      if (slot - pos.entrySlot >= params.maxHoldSlots) {
        tape.lastExitSlot = slot;
        orders.push(closePosition(tape));
      }
    }
    return orders;
  }

  return { onTrade, onSlot, params };
}
