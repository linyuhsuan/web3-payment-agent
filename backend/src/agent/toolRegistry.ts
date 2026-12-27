import { Type } from "@google/genai";
import type { FunctionDeclaration, Tool } from "@google/genai";
import { resolveIdentity } from "../tools/resolveIdentity";
import { getBalances, type GetBalancesResult } from "../tools/getBalances";
import { selectChain } from "../tools/selectChain";
import { estimateGas } from "../tools/estimateGas";
import { createTransaction } from "../tools/createTransaction";
import { getSwapQuote } from "../tools/getSwapQuote";
import { buildSwapTx } from "../tools/buildSwapTx";
import { SUPPORTED_CHAINS } from "../web3/constants";
import { proposeIntent } from "../payments/propose";
import type { z } from "zod";
import { invalidToolInput, toolSchemas, type ToolName } from "./schemas";

export type ToolInput = Record<string, unknown>;

const CHAIN_LIST = SUPPORTED_CHAINS.join(", ");

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "resolveIdentity",
    description:
      "Resolve an ENS name (e.g. alice.eth) or a 0x address to a checksummed Ethereum address.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        identifier: {
          type: Type.STRING,
          description: "ENS name (e.g. alice.eth) or a 0x Ethereum address",
        },
      },
      required: ["identifier"],
    },
  },
  {
    name: "getBalances",
    description: `Fetch USDT and ETH balances for a wallet across all supported chains: ${CHAIN_LIST}. Each chain also reports its native gas token balance. Polygon's native token is POL, not ETH, so its "eth" balance is always 0.`,
    parameters: {
      type: Type.OBJECT,
      properties: {
        address: {
          type: Type.STRING,
          description: "The wallet address to check",
        },
      },
      required: ["address"],
    },
  },
  {
    name: "selectChain",
    description:
      "Pick the best chain for a transfer: must have enough balance and the lowest total gas cost (compared in USD, since native tokens differ). Polygon is excluded for ETH transfers because its native token is POL.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        from: { type: Type.STRING, description: "Sender wallet address" },
        to: { type: Type.STRING, description: "Recipient wallet address (resolved 0x address)" },
        targetToken: { type: Type.STRING, description: "Token to transfer: 'USDT' or 'ETH'" },
        amountUSDT: { type: Type.NUMBER, description: "Amount of USDT to transfer (if targetToken is USDT)" },
        amountETH: { type: Type.NUMBER, description: "Amount of ETH to transfer (if targetToken is ETH)" },
        balances: { type: Type.OBJECT, description: "The full result object returned by getBalances" },
      },
      required: ["from", "to", "balances"],
    },
  },
  {
    name: "estimateGas",
    description:
      "Estimate the total gas cost (including L1 data fee for L2 chains) for a token transfer on a specific chain.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        chain: { type: Type.STRING, description: `One of: ${CHAIN_LIST}` },
        from: { type: Type.STRING, description: "Sender address" },
        to: { type: Type.STRING, description: "Recipient address" },
        targetToken: { type: Type.STRING, description: "Token to transfer: 'USDT' or 'ETH'" },
        amountUSDT: { type: Type.NUMBER, description: "Amount of USDT (if targetToken is USDT)" },
        amountETH: { type: Type.NUMBER, description: "Amount of ETH (if targetToken is ETH)" },
      },
      required: ["chain", "from", "to"],
    },
  },
  {
    name: "createTransaction",
    description:
      "Build the final unsigned transfer calldata with a final balance check. Call this last after selecting the chain. Supports both USDT ERC-20 and native ETH transfers.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        chain: { type: Type.STRING, description: `One of: ${CHAIN_LIST}` },
        from: { type: Type.STRING, description: "Sender address" },
        to: { type: Type.STRING, description: "Recipient address" },
        targetToken: { type: Type.STRING, description: "Token to transfer: 'USDT' or 'ETH'" },
        amountUSDT: { type: Type.NUMBER, description: "Amount of USDT (if targetToken is USDT)" },
        amountETH: { type: Type.NUMBER, description: "Amount of ETH (if targetToken is ETH)" },
      },
      required: ["chain", "from", "to"],
    },
  },
  {
    name: "getSwapQuote",
    description:
      "Get a swap quote from Uniswap. Use when user wants to pay a token they don't have (ETH→USDT or USDT→ETH). The swap output is sent directly to the final recipient (`to`). Not available on Polygon (native token is POL). Returns a quoteId for use with buildSwapTx.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        direction: { type: Type.STRING, description: "'ETH_TO_USDT' or 'USDT_TO_ETH'" },
        chain: { type: Type.STRING, description: `One of: ${CHAIN_LIST}` },
        from: { type: Type.STRING, description: "Sender address" },
        to: { type: Type.STRING, description: "Final recipient address" },
        amountOut: { type: Type.NUMBER, description: "How much output token the user wants (EXACT_OUTPUT)" },
      },
      required: ["direction", "chain", "from", "to", "amountOut"],
    },
  },
  {
    name: "buildSwapTx",
    description:
      "Build the unsigned transactions for a Uniswap quote. Call after getSwapQuote with exactly the same chain, direction, from, recipient and amount. The swap sends the output token straight to the recipient, so there is no separate transfer. Returns 1 tx for ETH→USDT (swap), or for USDT→ETH a swap preceded by an approve (and a reset when required) only if the allowance is insufficient.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        quoteId: { type: Type.STRING, description: "quoteId returned by getSwapQuote" },
        chain: { type: Type.STRING, description: `One of: ${CHAIN_LIST}` },
        from: { type: Type.STRING, description: "Sender address" },
        transferTo: { type: Type.STRING, description: "Final recipient address" },
        transferAmount: { type: Type.NUMBER, description: "Amount of output token to transfer to recipient" },
        direction: { type: Type.STRING, description: "'ETH_TO_USDT' or 'USDT_TO_ETH'" },
      },
      required: ["quoteId", "chain", "from", "transferTo", "transferAmount", "direction"],
    },
  },
];

const PROPOSE_INTENT_DECLARATION: FunctionDeclaration = {
  name: "proposeIntent",
  description:
    "Propose a payment for the user to review. This is the ONLY way to start a payment: it does not build or send any transaction. The server validates the proposal and applies its own safety rules; the recipient MUST already have been resolved with resolveIdentity. After it succeeds, summarize the payment and tell the user to confirm it in the app.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      chain: { type: Type.STRING, description: `One of: ${CHAIN_LIST}` },
      token: { type: Type.STRING, description: "What the recipient receives: 'USDT' or 'ETH'" },
      amount: { type: Type.NUMBER, description: "How much the recipient receives, in normal units (e.g. 50 for 50 USDT)" },
      recipient: { type: Type.STRING, description: "Recipient address returned by resolveIdentity" },
      route: {
        type: Type.STRING,
        description:
          "'DIRECT' if the user already holds the token on that chain; 'SWAP_ETH_TO_USDT' to pay USDT using ETH; 'SWAP_USDT_TO_ETH' to pay ETH using USDT",
      },
    },
    required: ["chain", "token", "amount", "recipient", "route"],
  },
};

/**
 * legacy：模型直接呼叫 createTransaction / buildSwapTx 產生交易（前端尚未改版時使用）。
 * intent：模型只能查詢與提議（proposeIntent），交易由後端 Orchestrator 在使用者確認後產生。
 * 以 PAYMENT_FLOW=intent 切換；前端改版完成後預設改為 intent。
 */
export type PaymentFlow = "legacy" | "intent";
export function getPaymentFlow(): PaymentFlow {
  return process.env.PAYMENT_FLOW === "intent" ? "intent" : "legacy";
}

const INTENT_MODE_TOOLS = new Set(["resolveIdentity", "getBalances", "selectChain", "estimateGas"]);

export function getTools(flow: PaymentFlow = getPaymentFlow()): Tool[] {
  if (flow === "legacy") return [{ functionDeclarations: TOOL_DECLARATIONS }];
  const readOnly = TOOL_DECLARATIONS.filter((d) => INTENT_MODE_TOOLS.has(d.name ?? ""));
  return [{ functionDeclarations: [...readOnly, PROPOSE_INTENT_DECLARATION] }];
}

/** 工具執行時的上下文：已驗證的使用者與目前對話（Policy 需要用它確認收款人確實被解析過） */
export interface ToolContext {
  userAddress: string;
  messages: unknown[];
  /** 這一輪的使用者訊息 id：proposeIntent 用它產生可重現的 idempotency key */
  messageId?: string;
}

/** 先以 zod 驗證並正規化模型傳來的參數，通過才呼叫工具；失敗以 INVALID_TOOL_INPUT 回給模型 */
function guarded<N extends ToolName>(
  name: N,
  fn: (input: z.infer<(typeof toolSchemas)[N]>, ctx: ToolContext) => Promise<unknown>
): (input: ToolInput, ctx: ToolContext) => Promise<unknown> {
  return async (input, ctx) => {
    const parsed = toolSchemas[name].safeParse(input);
    if (!parsed.success) throw invalidToolInput(name, parsed.error);
    return fn(parsed.data as z.infer<(typeof toolSchemas)[N]>, ctx);
  };
}

// 以 ToolName 約束：少定義任何一個工具，編譯就會失敗
const executors: Record<ToolName, (input: ToolInput, ctx: ToolContext) => Promise<unknown>> = {
  proposeIntent: guarded("proposeIntent", (i, ctx) => proposeIntent(i, ctx)),
  resolveIdentity: guarded("resolveIdentity", (i) => resolveIdentity(i.identifier)),
  getBalances: guarded("getBalances", (i) => getBalances(i.address)),
  selectChain: guarded("selectChain", (i) =>
    selectChain({
      from: i.from,
      to: i.to,
      targetToken: i.targetToken,
      amountUSDT: i.amountUSDT,
      amountETH: i.amountETH,
      balances: i.balances as unknown as GetBalancesResult,
    })
  ),
  estimateGas: guarded("estimateGas", (i) =>
    estimateGas({
      chain: i.chain,
      from: i.from,
      to: i.to,
      targetToken: i.targetToken,
      amountUSDT: i.amountUSDT,
      amountETH: i.amountETH,
    })
  ),
  createTransaction: guarded("createTransaction", (i) =>
    createTransaction({
      chain: i.chain,
      from: i.from,
      to: i.to,
      targetToken: i.targetToken,
      amountUSDT: i.amountUSDT,
      amountETH: i.amountETH,
    })
  ),
  getSwapQuote: guarded("getSwapQuote", (i) =>
    getSwapQuote({
      direction: i.direction,
      chain: i.chain,
      from: i.from,
      to: i.to,
      amountOut: i.amountOut,
    })
  ),
  buildSwapTx: guarded("buildSwapTx", (i) =>
    buildSwapTx({
      quoteId: i.quoteId,
      chain: i.chain,
      from: i.from,
      transferTo: i.transferTo,
      transferAmount: i.transferAmount,
      direction: i.direction,
    })
  ),
};

// planner 以模型回傳的字串名稱查找；未知名稱回傳 undefined，由 planner 回報 UNKNOWN_TOOL
export const EXECUTORS: Record<string, ((input: ToolInput, ctx: ToolContext) => Promise<unknown>) | undefined> = executors;
