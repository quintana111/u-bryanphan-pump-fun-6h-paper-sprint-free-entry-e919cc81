/**
 * main.ts — wires the run-up rider strategy to the pumpfun-replay SDK.
 *
 * The grader runs `node /bot/main.ts` (Node strips the types; no
 * build, no install). This file adapts the strategy to the shim's
 * batch protocol (vendor/agentfun-bot.ts, agent-fun/replay/v2):
 *
 *   await runBot({ onBatch(state, batch) { ... return orders; } });
 *
 * runBot calls onBatch once per slot with the batch's chain events
 * (CreateEvent / TradeEvent / CompleteEvent) and the current account.
 * This file:
 *  1. records each mint's creation (price, slot, creator) from its
 *     CreateEvent, so the strategy's "first crosses 1.25x create"
 *     entry uses the true create price;
 *  2. converts each TradeEvent into the strategy's normalised
 *     TradeEvent (price from the post-trade virtual reserves, so
 *     ratios are consistent for a mint; SOL amounts in SOL);
 *  3. feeds the strategy's orders back as shim OrderInputs — buys
 *     sized in lamports, sells sized in the tokens actually held
 *     (looked up in state.account.positions, so a sell never asks
 *     for tokens the account does not hold);
 *  4. skips sells for mints whose curve already completed, since
 *     the harness closes those positions itself.
 *
 * Deterministic: no clock, no randomness, no environment access.
 * State lives in insertion-ordered Maps/Sets only, so two runs over
 * the same replay produce byte-identical action logs. Nothing is
 * printed to stdout (stdout carries the shim's replies only).
 */

import { runBot } from "./vendor/agentfun-bot.ts";
import { createStrategy, DEFAULT_PARAMS } from "./strategy.ts";
import type { Order, TradeEvent } from "./strategy.ts";
import type { OrderInput } from "./vendor/agentfun-bot.ts";

const strategy = createStrategy(DEFAULT_PARAMS);

/** Lamports per SOL, as a number: 1 SOL = 1_000_000_000 lamports. */
const LAMPORTS_PER_SOL_NUM = 1_000_000_000;
/** Max slippage the shim tolerates on any order, in basis points. */
const MAX_SLIPPAGE_BPS = 500;

interface CreateInfo {
  createPrice: number;
  createSlot: number;
  creator: string;
}

/** Mint -> creation info, from CreateEvents (insertion-ordered). */
const creates = new Map<string, CreateInfo>();
/** Mints whose curve already completed (the harness closed them). */
const completed = new Set<string>();
/** Mint -> last known post-trade price, for zero-reserve fallback. */
const lastPrice = new Map<string, number>();

interface PositionView {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

interface BatchState {
  account: { cash_lamports: string; positions: PositionView[] };
}

type ChainEventLike =
  | {
      event: "TradeEvent";
      mint: string;
      sol_amount: string;
      token_amount: string;
      is_buy: boolean;
      user: string;
      virtual_sol_reserves: string;
      virtual_token_reserves: string;
      real_sol_reserves: string;
      creator: string;
    }
  | {
      event: "CreateEvent";
      mint: string;
      creator: string;
      virtual_sol_reserves: string;
      virtual_token_reserves: string;
    }
  | { event: "CompleteEvent"; mint: string };

interface BatchLike {
  slot: number;
  events: ChainEventLike[];
}

/**
 * Post-trade curve price (lamports per base token unit), or null
 * when the reserves are unusable. Ratios of this price are what the
 * strategy compares, so the absolute unit never matters as long as
 * every price for a mint uses the same formula.
 */
function curvePrice(virtualSol: string, virtualToken: string): number | null {
  const sol = Number(virtualSol);
  const tok = Number(virtualToken);
  if (!(sol > 0) || !(tok > 0)) return null;
  const price = sol / tok;
  if (!(price > 0) || !Number.isFinite(price)) return null;
  return price;
}

function toStrategyTrade(
  event: Extract<ChainEventLike, { event: "TradeEvent" }>,
  slot: number,
): TradeEvent | null {
  const price = curvePrice(event.virtual_sol_reserves, event.virtual_token_reserves);
  let usePrice: number;
  if (price !== null) {
    usePrice = price;
    lastPrice.set(event.mint, price);
  } else {
    // Unusable reserves: fall back to the last known price for this
    // mint, or drop the trade when there is none.
    const prev = lastPrice.get(event.mint);
    if (prev === undefined) return null;
    usePrice = prev;
  }
  const info = creates.get(event.mint);
  return {
    mint: event.mint,
    slot,
    price: usePrice,
    solAmount: Number(event.sol_amount) / LAMPORTS_PER_SOL_NUM,
    isBuy: event.is_buy,
    buyer: event.is_buy ? event.user : "",
    seller: event.is_buy ? "" : event.user,
    creator: info !== undefined ? info.creator : event.creator,
    creatorSold: false,
    reserveSol: Number(event.real_sol_reserves) / LAMPORTS_PER_SOL_NUM,
    createPrice: info !== undefined ? info.createPrice : usePrice,
    createSlot: info !== undefined ? info.createSlot : slot,
  };
}

function toOrderInput(order: Order, state: BatchState): OrderInput | null {
  if (order.side === "buy") {
    if (!(order.sol > 0) || order.mint === "") return null;
    const lamports = BigInt(Math.round(order.sol * LAMPORTS_PER_SOL_NUM));
    // The strategy tracks exposure, not cash: after losses a buy can
    // exceed the remaining cash. The harness would reject it for
    // insufficient_cash, so skip it here and keep the order slot.
    if (lamports > BigInt(state.account.cash_lamports)) return null;
    return {
      side: "buy",
      mint: order.mint,
      quote_lamports: lamports,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }
  // Sell: size it in the tokens actually held, never in SOL. A sell
  // for a mint the account no longer holds (harness already closed
  // it, or the curve completed) is skipped, not sent.
  if (completed.has(order.mint)) return null;
  const position = state.account.positions.find((p) => p.mint === order.mint);
  if (position === undefined) return null;
  return {
    side: "sell",
    mint: order.mint,
    token_amount: position.token_amount,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function onBatch(state: BatchState, batch: BatchLike): OrderInput[] {
  const collected: Order[] = [];
  for (const event of batch.events) {
    if (event.event === "CreateEvent") {
      const price = curvePrice(event.virtual_sol_reserves, event.virtual_token_reserves);
      creates.set(event.mint, {
        createPrice: price !== null ? price : 0,
        createSlot: batch.slot,
        creator: event.creator,
      });
      continue;
    }
    if (event.event === "CompleteEvent") {
      completed.add(event.mint);
      continue;
    }
    // A trade on a curve that already completed is stale: the
    // harness closed the position, and the mint cannot trade again,
    // so feeding it to the strategy could only re-trigger an entry
    // on a dead curve. Events earlier in this batch, before the
    // CompleteEvent, are still processed in order above.
    if (completed.has(event.mint)) continue;
    const trade = toStrategyTrade(event, batch.slot);
    if (trade === null) continue;
    for (const order of strategy.onTrade(trade)) collected.push(order);
  }
  for (const order of strategy.onSlot(batch.slot)) collected.push(order);

  const out: OrderInput[] = [];
  for (const order of collected) {
    const input = toOrderInput(order, state);
    if (input !== null) out.push(input);
  }
  return out;
}

await runBot({ onBatch });
