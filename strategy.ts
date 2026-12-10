// Run-up rider: deterministic per-coin tape strategy for the Pump.fun 6h paper sprint.
// No clock, no randomness, no environment access. All state lives in insertion-ordered
// Maps, so the same input tape always produces the same orders.

import type { BotState, OrderInput } from './vendor/agentfun-bot.ts';

export interface Params {
  /** First-cross trigger: price must reach this multiple of the create price. */
  entryMult: number;
  /** Cap: never enter above this multiple of the create price. */
  maxEntryMult: number;
  /** Entry age window, in slots since the CreateEvent. */
  minAgeSlots: number;
  maxAgeSlots: number;
  /** Minimum net inflow (SOL) over the inflow window. */
  minInflowSol: number;
  inflowWindowSlots: number;
  /** Minimum distinct buyers and minimum buy count on the tape. */
  minBuyers: number;
  minBuys: number;
  /** Current price must be at least this share of the window high. */
  windowHighRatio: number;
  /** Real SOL reserve window for entry. */
  minReserveSol: number;
  maxReserveSol: number;
  /** First (and only) buy size, in lamports. No pyramiding. */
  firstBuyLamports: bigint;
  /** Maximum total exposure (held cost + pending buys), in lamports. */
  maxExposureLamports: bigint;
  /** Maximum open positions (clamped by the harness caps in main.ts). */
  maxPositions: number;
  /** Stop loss, as a share of the entry price ratio (0.15 = -15%). */
  stopLossPct: number;
  /** Take profit, as a share of the entry price ratio (0.60 = +60%). */
  takeProfitPct: number;
  /** Trailing stop arms once the peak reaches this gain (0.25 = +25%). */
  trailingArmPct: number;
  /** Trailing stop gives back this share of the peak (0.25 = 25%). */
  trailingPct: number;
  /** Maximum hold, in slots since entry. */
  maxHoldSlots: number;
  /** Slots to wait before re-entering a mint after an exit. */
  reentryCooldownSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  entryMult: 1.15,
  maxEntryMult: 3.0,
  minAgeSlots: 5,
  maxAgeSlots: 3000,
  minInflowSol: 0,
  inflowWindowSlots: 60,
  minBuyers: 1,
  minBuys: 1,
  windowHighRatio: 0.8,
  minReserveSol: 0.5,
  maxReserveSol: 50,
  firstBuyLamports: 80_000_000n,
  maxExposureLamports: 4_000_000_000n,
  maxPositions: 8,
  stopLossPct: 0.15,
  takeProfitPct: 0.6,
  trailingArmPct: 0.25,
  trailingPct: 0.25,
  maxHoldSlots: 1200,
  reentryCooldownSlots: 300,
};

/** One trade, converted by main.ts into tape terms. */
export interface TapeTrade {
  mint: string;
  slot: number;
  /** Current price divided by the create price. */
  priceRatio: number;
  /** SOL moved by this trade (unsigned). */
  solAmount: number;
  isBuy: boolean;
  user: string;
  creator: string;
  /** Real SOL reserves, in SOL. */
  reserveSol: number;
}

interface CoinTape {
  mint: string;
  creator: string;
  createdSlot: number | null;
  windowHighRatio: number;
  inflow: Array<{ slot: number; signedSol: number }>;
  buyers: Set<string>;
  buyCount: number;
  creatorSold: boolean;
  crossed: boolean;
  complete: boolean;
  lastRatio: number;
  reserveSol: number;
  lastSlot: number;
}

interface EntryInfo {
  entryRatio: number;
  entrySlot: number;
  peakRatio: number;
}

const MAX_ORDERS_PER_BATCH = 16;

/** Maximum slippage the strategy tolerates on any order, in basis points. */
const MAX_SLIPPAGE_BPS = 500;

export class RunUpRider {
  readonly params: Params;
  private tapes = new Map<string, CoinTape>();
  private entries = new Map<string, EntryInfo>();
  private lastExitSlot = new Map<string, number>();

  constructor(params: Params = DEFAULT_PARAMS) {
    this.params = { ...params };
  }

  /** A new curve appeared. */
  onCreate(mint: string, creator: string, slot: number): void {
    const existing = this.tapes.get(mint);
    if (existing !== undefined) {
      if (existing.createdSlot === null) existing.createdSlot = slot;
      return;
    }
    this.tapes.set(mint, {
      mint,
      creator,
      createdSlot: slot,
      windowHighRatio: 0,
      inflow: [],
      buyers: new Set<string>(),
      buyCount: 0,
      creatorSold: false,
      crossed: false,
      complete: false,
      lastRatio: 0,
      reserveSol: 0,
      lastSlot: slot,
    });
  }

  /** One trade on a known tape. Trades for unknown mints are ignored by main.ts. */
  onTrade(t: TapeTrade): void {
    const tape = this.tapes.get(t.mint);
    if (tape === undefined || tape.complete) return;
    tape.lastRatio = t.priceRatio;
    tape.reserveSol = t.reserveSol;
    tape.lastSlot = t.slot;
    if (t.priceRatio > tape.windowHighRatio) tape.windowHighRatio = t.priceRatio;
    if (t.priceRatio >= this.params.entryMult) tape.crossed = true;
    tape.inflow.push({ slot: t.slot, signedSol: t.isBuy ? t.solAmount : -t.solAmount });
    const cutoff = t.slot - this.params.inflowWindowSlots;
    while (tape.inflow.length > 0 && tape.inflow[0].slot < cutoff) tape.inflow.shift();
    if (t.isBuy) {
      tape.buyers.add(t.user);
      tape.buyCount += 1;
    } else if (t.user === tape.creator) {
      tape.creatorSold = true;
    }
  }

  /** The curve completed (migrated): its tradable life is over. */
  onComplete(mint: string): void {
    const tape = this.tapes.get(mint);
    if (tape !== undefined) tape.complete = true;
  }

  /**
   * Decide this batch's orders, after main.ts fed the batch's events in.
   * Exits first, then entries. Returns at most MAX_ORDERS_PER_BATCH orders.
   */
  onSlot(state: BotState, slot: number): OrderInput[] {
    this.reconcileEntries(state);
    const orders: OrderInput[] = [];
    this.addExits(state, slot, orders);
    this.addEntries(state, slot, orders);
    return orders;
  }

  /** Drop entry records whose buy never landed (rejected/failed) and refresh peaks. */
  private reconcileEntries(state: BotState): void {
    for (const [mint, entry] of this.entries) {
      if (!state.positions.has(mint) && !this.hasPendingBuy(state, mint)) {
        this.entries.delete(mint);
        continue;
      }
      const tape = this.tapes.get(mint);
      if (tape !== undefined && tape.lastRatio > entry.peakRatio) {
        entry.peakRatio = tape.lastRatio;
      }
    }
  }

  private addExits(state: BotState, slot: number, orders: OrderInput[]): void {
    const p = this.params;
    for (const [mint, entry] of this.entries) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) return;
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      const tape = this.tapes.get(mint);
      if (tape !== undefined && tape.complete) continue;
      const ratio = tape !== undefined ? tape.lastRatio : entry.entryRatio;
      const stopLoss = ratio <= entry.entryRatio * (1 - p.stopLossPct);
      const takeProfit = ratio >= entry.entryRatio * (1 + p.takeProfitPct);
      const trailingArmed = entry.peakRatio >= entry.entryRatio * (1 + p.trailingArmPct);
      const trailingHit = trailingArmed && ratio <= entry.peakRatio * (1 - p.trailingPct);
      const maxHold = slot - entry.entrySlot >= p.maxHoldSlots;
      const creatorSold = tape !== undefined && tape.creatorSold;
      if (stopLoss || takeProfit || trailingHit || maxHold || creatorSold) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        this.lastExitSlot.set(mint, slot);
        this.entries.delete(mint);
      }
    }
  }

  private addEntries(state: BotState, slot: number, orders: OrderInput[]): void {
    const p = this.params;
    for (const tape of this.tapes.values()) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) return;
      if (!this.canEnter(tape, state, slot)) continue;
      if (state.committedPositionCount() + this.newBuysIn(orders) >= p.maxPositions) continue;
      const buySize = this.buySize(state, tape.mint);
      if (buySize <= 0n) continue;
      if (this.exposureAfter(state, orders, buySize) > p.maxExposureLamports) continue;
      orders.push({
        side: 'buy',
        mint: tape.mint,
        quote_lamports: buySize,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      this.entries.set(tape.mint, {
        entryRatio: tape.lastRatio,
        entrySlot: slot,
        peakRatio: tape.lastRatio,
      });
    }
  }

  private canEnter(tape: CoinTape, state: BotState, slot: number): boolean {
    const p = this.params;
    if (tape.complete || tape.creatorSold) return false;
    if (tape.createdSlot === null) return false;
    const age = slot - tape.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    const ratio = tape.lastRatio;
    if (ratio < p.entryMult || ratio > p.maxEntryMult) return false;
    if (!tape.crossed) return false;
    if (ratio < p.windowHighRatio * tape.windowHighRatio) return false;
    if (tape.reserveSol < p.minReserveSol || tape.reserveSol > p.maxReserveSol) return false;
    if (tape.buyers.size < p.minBuyers || tape.buyCount < p.minBuys) return false;
    if (this.netInflow(tape, slot) < p.minInflowSol) return false;
    if (state.positions.has(tape.mint)) return false;
    if (this.hasPendingBuy(state, tape.mint)) return false;
    if (this.entries.has(tape.mint)) return false;
    const lastExit = this.lastExitSlot.get(tape.mint);
    if (lastExit !== undefined && slot - lastExit < p.reentryCooldownSlots) return false;
    return true;
  }

  private netInflow(tape: CoinTape, slot: number): number {
    const cutoff = slot - this.params.inflowWindowSlots;
    let sum = 0;
    for (const e of tape.inflow) {
      if (e.slot >= cutoff) sum += e.signedSol;
    }
    return sum;
  }

  private hasPendingBuy(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && pending.order.mint === mint) return true;
    }
    return false;
  }

  private buySize(state: BotState, mint: string): bigint {
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) return 0n;
    const size = this.params.firstBuyLamports;
    return size < cap ? size : cap;
  }

  private newBuysIn(orders: OrderInput[]): number {
    let n = 0;
    for (const o of orders) if (o.side === 'buy') n += 1;
    return n;
  }

  private exposureAfter(state: BotState, orders: OrderInput[], extra: bigint): bigint {
    let total = extra;
    for (const holding of state.positions.values()) total += holding.cost_lamports;
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') total += BigInt(pending.order.quote_lamports);
    }
    for (const o of orders) {
      if (o.side === 'buy') total += BigInt(o.quote_lamports);
    }
    return total;
  }
}
