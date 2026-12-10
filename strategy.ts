// strategy.ts — "run-up rider": per-coin momentum-after-confirmation tape.
//
// Pure logic, no I/O. All amounts the shim needs are bigint lamports;
// prices are plain numbers (SOL per token, as a virtual-reserve ratio).
// Deterministic: insertion-ordered Maps only, no clock, no Math.random.

export interface Params {
  entryMult: number; // price must reach this multiple of the create price
  maxEntryMult: number; // above this multiple of create price it is too late
  minAgeSlots: number;
  maxAgeSlots: number;
  minInflowSol: number; // net inflow over the last 60 slots must be >= this
  minBuyers: number; // distinct buyers seen
  minBuys: number; // buy trades seen
  windowHighRatio: number; // current price must be >= this x window high
  minReserveSol: number;
  maxReserveSol: number;
  firstBuySol: number;
  maxExposureSol: number; // total cost exposure across open positions
  maxPositions: number;
  stopLossPct: number; // e.g. -0.15 = sell at -15% vs entry
  takeProfitPct: number; // e.g. 0.60 = sell at +60% vs entry
  trailingPct: number; // trailing stop distance below peak since entry
  trailingArmPct: number; // trailing stop arms once price reaches +this vs entry
  maxHoldSlots: number;
  reentryCooldownSlots: number; // no re-entry within this many slots of an exit
  slippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  entryMult: 1.15,
  maxEntryMult: 3.0,
  minAgeSlots: 5,
  maxAgeSlots: 3000,
  minInflowSol: 0,
  minBuyers: 1,
  minBuys: 1,
  windowHighRatio: 0.8,
  minReserveSol: 0.5,
  maxReserveSol: 50,
  firstBuySol: 0.08,
  maxExposureSol: 4.0,
  maxPositions: 8,
  stopLossPct: -0.15,
  takeProfitPct: 0.6,
  trailingPct: 0.25,
  trailingArmPct: 0.25,
  maxHoldSlots: 1200,
  reentryCooldownSlots: 300,
  slippageBps: 500,
};

export const LAMPORTS_PER_SOL_NUM = 1_000_000_000;

export interface BuyDecision {
  mint: string;
  quoteLamports: bigint;
}

export interface SellDecision {
  mint: string;
  tokenAmount: bigint;
}

export interface PositionInfo {
  token_amount: bigint;
  cost_lamports: bigint;
}

export interface DecideContext {
  cashLamports: bigint;
  freeCashLamports: bigint;
  txFeeLamports: bigint;
  maxOpenPositions: number;
  pendingBuyMints: ReadonlySet<string>;
  maxBuyLamports: (mint: string) => bigint;
}

interface TapeTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
}

interface CoinState {
  mint: string;
  creator: string;
  createPrice: number;
  createSlot: number;
  windowHigh: number;
  lastPrice: number;
  lastReserveSol: number;
  buyers: Set<string>;
  buyCount: number;
  trades60: TapeTrade[];
  creatorSold: boolean;
  creatorSoldSlot: number | null;
  crossed: boolean;
  complete: boolean;
  entryPrice: number | null;
  entrySlot: number | null;
  peakPrice: number;
  held: boolean; // entry confirmed by seeing the position in state.positions
  cooldownUntil: number;
}

function netInflow60(coin: CoinState, slot: number): number {
  let net = 0;
  for (const t of coin.trades60) {
    if (slot - t.slot < 60) net += t.isBuy ? t.sol : -t.sol;
  }
  return net;
}

export class Strategy {
  readonly params: Params;
  private coins = new Map<string, CoinState>();

  constructor(params: Partial<Params> = {}) {
    this.params = { ...DEFAULT_PARAMS, ...params };
  }

  onCreate(mint: string, creator: string, createPrice: number, slot: number): void {
    const existing = this.coins.get(mint);
    if (existing) {
      // Duplicate create: keep the first-seen create price/slot.
      if (!existing.creator && creator) existing.creator = creator;
      return;
    }
    this.coins.set(mint, {
      mint,
      creator,
      createPrice,
      createSlot: slot,
      windowHigh: createPrice,
      lastPrice: createPrice,
      lastReserveSol: 0,
      buyers: new Set<string>(),
      buyCount: 0,
      trades60: [],
      creatorSold: false,
      creatorSoldSlot: null,
      crossed: false,
      complete: false,
      entryPrice: null,
      entrySlot: null,
      peakPrice: 0,
      held: false,
      cooldownUntil: 0,
    });
  }

  onTrade(
    mint: string,
    price: number,
    solAmount: number,
    isBuy: boolean,
    user: string,
    slot: number,
    reserveSol: number,
    creator?: string,
  ): void {
    let coin = this.coins.get(mint);
    if (!coin) {
      // Create missed (or arrived out of order): seed from this trade.
      this.onCreate(mint, creator ?? '', price, slot);
      coin = this.coins.get(mint)!;
    }
    if (coin.complete) return; // stale-trade guard: curve is done
    if (creator && !coin.creator) coin.creator = creator;
    coin.lastPrice = price;
    coin.lastReserveSol = reserveSol;
    if (price > coin.windowHigh) coin.windowHigh = price;
    if (price >= this.params.entryMult * coin.createPrice) coin.crossed = true;
    coin.trades60.push({ slot, sol: solAmount, isBuy });
    if (isBuy) {
      coin.buyCount += 1;
      if (user) coin.buyers.add(user);
    } else if (coin.creator && user === coin.creator) {
      coin.creatorSold = true;
      if (coin.creatorSoldSlot === null) coin.creatorSoldSlot = slot;
    }
    if (coin.entryPrice !== null && price > coin.peakPrice) coin.peakPrice = price;
  }

  onComplete(mint: string): void {
    const coin = this.coins.get(mint);
    if (coin) coin.complete = true;
  }

  // Per-slot update, called once per batch after its events are ingested.
  update(slot: number): void {
    for (const coin of this.coins.values()) {
      while (coin.trades60.length > 0 && slot - coin.trades60[0].slot >= 60) {
        coin.trades60.shift();
      }
    }
  }

  decide(
    slot: number,
    positions: ReadonlyMap<string, PositionInfo>,
    ctx: DecideContext,
  ): { buys: BuyDecision[]; sells: SellDecision[] } {
    const p = this.params;
    const sells: SellDecision[] = [];
    const buys: BuyDecision[] = [];

    // Sync entry state with actual holdings: a confirmed entry whose
    // position is gone means we exited -> start the re-entry cooldown.
    for (const coin of this.coins.values()) {
      if (coin.entryPrice === null) continue;
      if (positions.has(coin.mint)) {
        coin.held = true;
      } else if (coin.held) {
        coin.held = false;
        coin.cooldownUntil = slot + p.reentryCooldownSlots;
        coin.entryPrice = null;
        coin.entrySlot = null;
        coin.peakPrice = 0;
      }
    }

    // ---- EXITS: full position when ANY trigger fires ----
    for (const [mint, pos] of positions) {
      const coin = this.coins.get(mint);
      if (!coin || coin.complete) continue;
      if (coin.entryPrice === null || coin.entrySlot === null) continue;
      const price = coin.lastPrice;
      if (!(price > 0)) continue;
      const entry = coin.entryPrice;
      const stopPrice = entry * (1 + p.stopLossPct);
      const tpPrice = entry * (1 + p.takeProfitPct);
      const trailingArmed = price >= entry * (1 + p.trailingArmPct) || coin.peakPrice >= entry * (1 + p.trailingArmPct);
      const trailingPrice = coin.peakPrice * (1 - p.trailingPct);
      const creatorSoldAfterEntry =
        coin.creatorSoldSlot !== null && coin.creatorSoldSlot >= coin.entrySlot;
      const maxHoldHit = slot - coin.entrySlot >= p.maxHoldSlots;
      if (
        price <= stopPrice ||
        price >= tpPrice ||
        (trailingArmed && coin.peakPrice > 0 && price <= trailingPrice) ||
        maxHoldHit ||
        creatorSoldAfterEntry
      ) {
        if (pos.token_amount > 0n) sells.push({ mint, tokenAmount: pos.token_amount });
      }
    }

    // ---- ENTRIES ----
    // Exposure already committed (cost basis of open positions), in SOL.
    let exposureSol = 0;
    for (const pos of positions.values()) {
      exposureSol += Number(pos.cost_lamports) / LAMPORTS_PER_SOL_NUM;
    }
    // Positions being sold this batch free their exposure for new buys.
    for (const s of sells) {
      const pos = positions.get(s.mint);
      if (pos) exposureSol -= Number(pos.cost_lamports) / LAMPORTS_PER_SOL_NUM;
    }
    let openCount = positions.size - sells.length;
    let freeCash = ctx.freeCashLamports;
    const firstBuyLamports = BigInt(Math.floor(p.firstBuySol * LAMPORTS_PER_SOL_NUM));

    for (const coin of this.coins.values()) {
      if (openCount >= Math.min(p.maxPositions, ctx.maxOpenPositions)) break;
      if (coin.complete) continue;
      if (positions.has(coin.mint)) continue; // no pyramiding
      if (ctx.pendingBuyMints.has(coin.mint)) continue;
      if (coin.entryPrice !== null) continue; // buy already decided, awaiting fill
      if (slot < coin.cooldownUntil) continue;
      const age = slot - coin.createSlot;
      if (age < p.minAgeSlots || age > p.maxAgeSlots) continue;
      const price = coin.lastPrice;
      if (!(price > 0) || !coin.crossed) continue;
      if (price < p.entryMult * coin.createPrice) continue;
      if (price > p.maxEntryMult * coin.createPrice) continue;
      if (price < p.windowHighRatio * coin.windowHigh) continue;
      if (coin.creatorSold) continue;
      if (netInflow60(coin, slot) < p.minInflowSol) continue;
      if (coin.buyers.size < p.minBuyers) continue;
      if (coin.buyCount < p.minBuys) continue;
      if (coin.lastReserveSol < p.minReserveSol || coin.lastReserveSol > p.maxReserveSol) continue;

      let quote = firstBuyLamports;
      const cap = ctx.maxBuyLamports(coin.mint);
      if (cap > 0n && quote > cap) quote = cap;
      // Cash guard: free cash after one tx fee must cover the buy.
      const affordable = freeCash - ctx.txFeeLamports;
      if (affordable <= 0n) continue;
      if (quote > affordable) quote = affordable;
      if (quote <= 0n) continue;
      // Exposure guard: total exposure must stay within maxExposureSol.
      const quoteSol = Number(quote) / LAMPORTS_PER_SOL_NUM;
      if (exposureSol + quoteSol > p.maxExposureSol) continue;

      buys.push({ mint: coin.mint, quoteLamports: quote });
      coin.entryPrice = price;
      coin.entrySlot = slot;
      coin.peakPrice = price;
      exposureSol += quoteSol;
      freeCash -= quote + ctx.txFeeLamports;
      openCount += 1;
    }

    return { buys, sells };
  }
}
