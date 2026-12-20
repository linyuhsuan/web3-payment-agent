import { randomUUID } from "node:crypto";
import { formatEther, formatUnits, parseUnits } from "viem";
import {
  NATIVE_SYMBOL,
  USDT_ADDRESSES,
  USDT_DECIMALS,
  hasNativeEth,
  type SupportedChain,
} from "../web3/constants";
import { CHAIN_IDS } from "../web3/providers";
import { uniswapPost } from "../web3/uniswapApi";

const NATIVE_ETH = "0x0000000000000000000000000000000000000000";
const QUOTE_TTL_MS = 30_000;

export interface GetSwapQuoteInput {
  direction: "ETH_TO_USDT" | "USDT_TO_ETH";
  chain: SupportedChain;
  from: `0x${string}`;
  to: `0x${string}`;
  amountOut: number;
}

export interface GetSwapQuoteResult {
  direction: "ETH_TO_USDT" | "USDT_TO_ETH";
  chain: SupportedChain;
  amountIn: string;
  amountOut: string;
  gasFeeUSD: string;
  quoteId: string;
  /** 含滑點的最大輸入量（人類可讀單位）；授權額度與餘額檢查都以此為準 */
  maxAmountIn: string;
  /** swap 輸出直接送達的收款人 */
  recipient: `0x${string}`;
}

export interface CacheEntry {
  result: GetSwapQuoteResult;
  quoteResponse: unknown;
  /** 報價綁定的參數，建交易時逐項比對 */
  bound: {
    chain: SupportedChain;
    direction: "ETH_TO_USDT" | "USDT_TO_ETH";
    swapper: `0x${string}`;
    recipient: `0x${string}`;
    amountOut: number;
    /** 含滑點的最大輸入量（最小單位） */
    maxAmountInRaw: bigint;
  };
  expiry: number;
}

export const quoteCache = new Map<string, CacheEntry>();

function safeParseJson(text: string): Record<string, unknown> | null {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function classifyUniswapError(status: number, body: string, chain: SupportedChain, direction: string): string {
  const directionLabel = direction === "ETH_TO_USDT" ? "ETH → USDT" : "USDT → ETH";
  const parsed = safeParseJson(body);
  const detail = String(parsed?.detail ?? parsed?.errorCode ?? "").toLowerCase();

  if (status === 404 || detail.includes("no quotes")) {
    return `No swap route available for ${directionLabel} on ${chain}. This network may not be supported by Uniswap, or there is insufficient liquidity for this amount.`;
  }
  if (status === 400) return `Invalid swap request for ${directionLabel} on ${chain}. Please check the amount and try again.`;
  if (status === 429) return `Uniswap API rate limit reached. Please wait a moment and try again.`;
  if (status >= 500) return `Uniswap service is temporarily unavailable. Please try again later.`;
  return `Could not get a swap quote for ${directionLabel} on ${chain}. Please try again.`;
}

export function getCachedQuote(quoteId: string): CacheEntry | null {
  const entry = quoteCache.get(quoteId);
  if (!entry) return null;
  if (Date.now() > entry.expiry) {
    quoteCache.delete(quoteId);
    return null;
  }
  return entry;
}

export async function getSwapQuote(input: GetSwapQuoteInput): Promise<GetSwapQuoteResult> {
  const { direction, chain, from, to, amountOut } = input;

  // Polygon 的原生幣是 POL。Uniswap 的 native token 在那裡指 POL，不是 ETH，
  // 若照 ETH_TO_USDT / USDT_TO_ETH 處理會把 POL 當成 ETH。
  if (!hasNativeEth(chain)) {
    throw new Error(
      `Swaps between ETH and USDT are not supported on ${chain}: its native token is ${NATIVE_SYMBOL[chain]}, not ETH. Please use Ethereum, Arbitrum, Optimism or Base.`
    );
  }

  const chainId = CHAIN_IDS[chain];
  const usdtAddress = USDT_ADDRESSES[chain];

  const tokenIn = direction === "ETH_TO_USDT" ? NATIVE_ETH : usdtAddress;
  const tokenOut = direction === "ETH_TO_USDT" ? usdtAddress : NATIVE_ETH;

  // EXACT_OUTPUT: specify how much output token we want
  const amountRaw =
    direction === "ETH_TO_USDT"
      ? parseUnits(amountOut.toString(), USDT_DECIMALS).toString()
      : parseUnits(amountOut.toString(), 18).toString(); // ETH has 18 decimals

  const body = {
    type: "EXACT_OUTPUT",
    tokenInChainId: chainId,
    tokenOutChainId: chainId,
    tokenIn,
    tokenOut,
    amount: amountRaw,
    swapper: from,
    // swap 的輸出直接送給收款人，不需要再多一筆轉帳交易
    recipient: to,
  };

  let quoteResponse: Record<string, unknown>;
  try {
    quoteResponse = (await uniswapPost("/quote", body)) as Record<string, unknown>;
  } catch (err) {
    const e = err as { status?: number; body?: string };
    const status = e.status ?? 500;
    const rawBody = e.body ?? (err instanceof Error ? err.message : String(err));
    console.error(`[getSwapQuote] Uniswap API error ${status}: ${rawBody}`);
    throw new Error(classifyUniswapError(status, rawBody, chain, direction));
  }
  const quote = quoteResponse.quote as Record<string, unknown> | undefined;

  if (!quote) {
    throw new Error(`No swap route found on ${chain}. Please try a different amount or chain.`);
  }

  const quoteInput = quote.input as Record<string, unknown> | undefined;
  const amountInRaw = (quoteInput?.amount ?? quote.amountIn) as string | undefined;
  // EXACT_OUTPUT 時，實際成交的輸入量最多到 maximumAmount（含滑點）
  const maxAmountInRaw = quoteInput?.maximumAmount as string | undefined;
  if (!amountInRaw || !maxAmountInRaw) {
    throw new Error(`Uniswap quote on ${chain} is missing input amounts; please try again.`);
  }
  const gasFeeUSD = (quote.gasFeeUSD ?? quote.gasUseEstimateUSD ?? "0") as string;

  const format = (raw: string) =>
    direction === "ETH_TO_USDT"
      ? formatEther(BigInt(raw))
      : formatUnits(BigInt(raw), USDT_DECIMALS);

  // 不可預測的 id，避免被猜中他人的報價
  const quoteId = `${chain}-${direction}-${randomUUID()}`;

  const result: GetSwapQuoteResult = {
    direction,
    chain,
    amountIn: format(amountInRaw),
    amountOut: amountOut.toString(),
    gasFeeUSD,
    quoteId,
    maxAmountIn: format(maxAmountInRaw),
    recipient: to,
  };

  quoteCache.set(quoteId, {
    result,
    quoteResponse,
    bound: {
      chain,
      direction,
      swapper: from,
      recipient: to,
      amountOut,
      maxAmountInRaw: BigInt(maxAmountInRaw),
    },
    expiry: Date.now() + QUOTE_TTL_MS,
  });

  console.log(
    `[getSwapQuote] direction=${direction} chain=${chain} amountIn=${result.amountIn} maxAmountIn=${result.maxAmountIn} amountOut=${amountOut} recipient=${to} gasFeeUSD=${gasFeeUSD}`
  );

  return result;
}
