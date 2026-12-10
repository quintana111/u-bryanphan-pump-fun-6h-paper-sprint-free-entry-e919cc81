// Pump.fun 6h paper sprint bot: batch-protocol wiring around the run-up rider strategy.
// Reads one JSON line per batch from stdin, answers exactly one reply per batch on stdout.
// Nothing is printed to stdout except the shim's replies; no clock, no randomness, no env.

import { runBot } from './vendor/agentfun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/agentfun-bot.ts';
import { RunUpRider, DEFAULT_PARAMS } from './strategy.ts';

const LAMPORTS_PER_SOL_F = 1_000_000_000;

/** Create price and creator per mint, in first-seen order. */
const creates = new Map<string, { creator: string; createPrice: number; slot: number }>();
const strategy = new RunUpRider(DEFAULT_PARAMS);

function toSol(lamports: string): number {
  return Number(BigInt(lamports)) / LAMPORTS_PER_SOL_F;
}

/** Price (SOL per token) from post-trade virtual reserves; null when undefined. */
function ratioPrice(virtualSol: string, virtualToken: string): number | null {
  const token = BigInt(virtualToken);
  if (token <= 0n) return null;
  return Number(BigInt(virtualSol)) / Number(token);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const price = ratioPrice(event.virtual_sol_reserves, event.virtual_token_reserves);
      if (price === null || price <= 0) continue;
      if (!creates.has(event.mint)) {
        creates.set(event.mint, { creator: event.creator, createPrice: price, slot: event.slot });
      }
      strategy.onCreate(event.mint, event.creator, event.slot);
    } else if (event.event === 'TradeEvent') {
      // Stale-trade guard: never trade a completed curve.
      const curve = state.curves.get(event.mint);
      if (curve !== undefined && curve.complete) continue;
      const create = creates.get(event.mint);
      if (create === undefined) continue;
      const price = ratioPrice(event.virtual_sol_reserves, event.virtual_token_reserves);
      if (price === null || price <= 0 || create.createPrice <= 0) continue;
      strategy.onTrade({
        mint: event.mint,
        slot: event.slot,
        priceRatio: price / create.createPrice,
        solAmount: toSol(event.sol_amount),
        isBuy: event.is_buy,
        user: event.user,
        creator: event.creator !== '' ? event.creator : create.creator,
        reserveSol: toSol(event.real_sol_reserves),
      });
    } else {
      strategy.onComplete(event.mint);
    }
  }

  const decided = strategy.onSlot(state, batch.slot);
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();
  for (let i = 0; i < decided.length; i++) {
    const order = decided[i];
    if (orders.length >= cap) break;
    if (order.side === 'buy') {
      // Cash guard: the buy plus its tx fee must fit in free cash.
      const quote = BigInt(order.quote_lamports);
      if (state.freeCashLamports() < quote + txFee) continue;
      // Re-clamp to the per-mint buy cap at decision time.
      const maxBuy = state.maxBuyLamports(order.mint);
      if (maxBuy <= 0n) continue;
      const minBigint = (a: bigint, b: bigint): bigint => (a < b ? a : b);
      const size = minBigint(quote, maxBuy);
      if (size <= 0n) continue;
      orders.push({ side: 'buy', mint: order.mint, quote_lamports: size, max_slippage_bps: 500 });
    } else {
      // Sells only for tokens actually held, on curves that are still live.
      const holding = state.positions.get(order.mint);
      if (holding === undefined || holding.token_amount <= 0n) continue;
      const curve = state.curves.get(order.mint);
      if (curve !== undefined && curve.complete) continue;
      orders.push({
        side: 'sell',
        mint: order.mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 500,
      });
    }
  }
  return orders;
}

await runBot({
  onHello(state: BotState): void {
    // The harness caps open positions below the strategy's own ceiling; respect the tighter one.
    const cap = state.hello.caps.max_open_positions;
    if (cap < strategy.params.maxPositions) strategy.params.maxPositions = cap;
  },
  onBatch,
});
