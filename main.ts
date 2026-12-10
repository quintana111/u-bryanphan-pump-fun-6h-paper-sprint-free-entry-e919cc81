// main.ts — bot entrypoint: wires the run-up rider Strategy to the
// agentfun harness shim (vendor/agentfun-bot.ts).
//
// No I/O of its own, no clock, no randomness. Diagnostics go to stderr only;
// stdout carries replies only (the shim owns stdout).

import { runBot, LAMPORTS_PER_SOL, type BotState, type Batch } from './vendor/agentfun-bot.ts';
import { Strategy, DEFAULT_PARAMS, type BuyDecision, type SellDecision } from './strategy.ts';

const strategy = new Strategy();

// mint -> creator + create price + create slot, from CreateEvents.
const creates = new Map<string, { creator: string; createPrice: number; createSlot: number }>();

function toBigInt(v: bigint | string | number): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  return BigInt(v);
}

// Ratio price (SOL per token) from post-trade virtual reserves.
function ratioPrice(virtualSol: unknown, virtualToken: unknown): number {
  if (virtualSol === undefined || virtualSol === null) return 0;
  if (virtualToken === undefined || virtualToken === null) return 0;
  const sol = toBigInt(virtualSol as bigint | string | number);
  const tok = toBigInt(virtualToken as bigint | string | number);
  if (tok === 0n) return 0;
  return Number(sol) / Number(tok);
}

function solAmountOf(raw: unknown): number {
  if (raw === undefined || raw === null) return 0;
  return Number(toBigInt(raw as bigint | string | number)) / Number(LAMPORTS_PER_SOL);
}

function onBatch(state: BotState, batch: Batch): unknown[] {
  const slot = batch.slot;

  for (const ev of batch.events) {
    const raw = ev as unknown as Record<string, any>;
    const evSlot = typeof raw.slot === 'number' ? raw.slot : slot;
    if (raw.event === 'CreateEvent') {
      const mint = String(raw.mint);
      const creator = String(raw.creator ?? raw.user ?? '');
      const createPrice = ratioPrice(raw.virtual_sol_reserves, raw.virtual_token_reserves);
      if (createPrice > 0) {
        creates.set(mint, { creator, createPrice, createSlot: evSlot });
        strategy.onCreate(mint, creator, createPrice, evSlot);
      }
    } else if (raw.event === 'TradeEvent') {
      const mint = String(raw.mint);
      // Skip trades on completed curves (stale-trade guard).
      const curve = state.curves.get(mint);
      if (curve && curve.complete) continue;
      const price = ratioPrice(raw.virtual_sol_reserves, raw.virtual_token_reserves);
      if (!(price > 0)) continue;
      const solAmount = solAmountOf(raw.sol_amount);
      const isBuy = raw.is_buy === true;
      const user = String(raw.user ?? '');
      const creator =
        creates.get(mint)?.creator ?? (raw.creator !== undefined ? String(raw.creator) : '');
      const reserveSol = solAmountOf(raw.real_sol_reserves);
      strategy.onTrade(mint, price, solAmount, isBuy, user, evSlot, reserveSol, creator);
    } else if (raw.event === 'CompleteEvent') {
      strategy.onComplete(String(raw.mint));
    }
  }

  strategy.update(slot);

  // Mints with a buy already pending: no pyramiding.
  const pendingBuyMints = new Set<string>();
  for (const pending of state.pending.values()) {
    const order = (pending as { order?: { side?: string; mint?: string } }).order;
    if (order && order.side === 'buy' && order.mint) pendingBuyMints.add(order.mint);
  }

  const { buys, sells } = strategy.decide(slot, state.positions, {
    cashLamports: state.cash,
    freeCashLamports: state.freeCashLamports(),
    txFeeLamports: state.txFeeLamports(),
    maxOpenPositions: Math.min(DEFAULT_PARAMS.maxPositions, state.hello.caps.max_open_positions),
    pendingBuyMints,
    maxBuyLamports: (mint: string) => state.maxBuyLamports(mint),
  });

  const maxOrders = state.hello.caps.max_orders_per_batch;
  const orders: unknown[] = [];
  // Sells first so exits are never crowded out by entries.
  for (const s of sells) {
    if (orders.length >= maxOrders) break;
    const curve = state.curves.get(s.mint);
    if (curve && curve.complete) continue;
    const pos = state.positions.get(s.mint);
    if (!pos || pos.token_amount <= 0n) continue;
    orders.push({
      side: 'sell',
      mint: s.mint,
      token_amount: s.tokenAmount,
      max_slippage_bps: DEFAULT_PARAMS.slippageBps,
    });
  }
  for (const b of buys) {
    if (orders.length >= maxOrders) break;
    const curve = state.curves.get(b.mint);
    if (curve && curve.complete) continue;
    orders.push({
      side: 'buy',
      mint: b.mint,
      quote_lamports: b.quoteLamports,
      max_slippage_bps: DEFAULT_PARAMS.slippageBps,
    });
  }

  if (orders.length > 0) {
    console.error(`[bot] slot=${slot} orders=${orders.length} buys=${buys.length} sells=${sells.length}`);
  }
  return orders;
}

await runBot({ onBatch });
