import { decodeFunctionData, encodeFunctionData } from "viem";
import { ERC20_ABI, USDT_ADDRESSES, type SupportedChain } from "../web3/constants";
import { CHAIN_IDS, getClient } from "../web3/providers";
import { getCachedQuote } from "./getSwapQuote";
import { UNISWAP_PROXY_SPENDERS, uniswapPost } from "../web3/uniswapApi";

export interface UnsignedTx {
  from: `0x${string}`;
  to: `0x${string}`;
  data: `0x${string}`;
  value: string;
}

/**
 * cancel：先把既有授權歸零（部分代幣要求先重設才能改額度）
 * approve：授權 Uniswap proxy 動用 USDT
 * swap：換幣，輸出直接送給收款人
 */
export type SwapStepPhase = "cancel" | "approve" | "swap";

export interface SwapStep {
  phase: SwapStepPhase;
  tx: UnsignedTx;
}

export interface BuildSwapTxInput {
  quoteId: string;
  chain: SupportedChain;
  from: `0x${string}`;
  transferTo: `0x${string}`;
  transferAmount: number;
  direction: "ETH_TO_USDT" | "USDT_TO_ETH";
}

export interface BuildSwapTxResult {
  direction: "ETH_TO_USDT" | "USDT_TO_ETH";
  chain: SupportedChain;
  /** swap 的輸出直接送到這個地址，沒有額外的轉帳交易 */
  recipient: `0x${string}`;
  transferAmount: number;
  txCount: number;
  /** 依序簽名與送出；前一筆確認後才能送下一筆 */
  steps: SwapStep[];
}

interface UniswapApprovalTx {
  to?: string;
  from?: string;
  data?: string;
  value?: string;
  chainId?: number;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** 十六進位或十進位字串的 value 一律轉成十進位字串，前端以 BigInt 解析 */
function normalizeValue(value: unknown): string {
  if (value === undefined || value === null || value === "") return "0";
  return BigInt(value as string).toString();
}

/** 解碼 approve calldata，並要求目標合約是預期的代幣 */
function decodeApprove(tx: UniswapApprovalTx, token: `0x${string}`, label: string) {
  if (!tx.to || !tx.data || !same(tx.to, token)) {
    throw new Error(`[buildSwapTx] ${label}: transaction does not target the expected token contract`);
  }
  try {
    const decoded = decodeFunctionData({ abi: ERC20_ABI, data: tx.data as `0x${string}` });
    if (decoded.functionName !== "approve") throw new Error("not approve");
    const [spender, amount] = decoded.args as readonly [`0x${string}`, bigint];
    return { spender, amount };
  } catch {
    throw new Error(`[buildSwapTx] ${label}: unexpected calldata (not an ERC-20 approve)`);
  }
}

export async function buildSwapTx(input: BuildSwapTxInput): Promise<BuildSwapTxResult> {
  const { quoteId, chain, from, transferTo, transferAmount, direction } = input;

  // Retrieve cached quote; reject if expired so user sees current prices
  const cached = await getCachedQuote(quoteId);
  if (!cached) {
    throw new Error(
      "Swap quote has expired (quotes are valid for 30 seconds). Please send your request again to get a fresh quote."
    );
  }

  // 報價綁定：與取價時的鏈、方向、錢包、收款人、金額必須完全一致
  const { bound } = cached;
  if (
    bound.chain !== chain ||
    bound.direction !== direction ||
    !same(bound.swapper, from) ||
    !same(bound.recipient, transferTo) ||
    bound.amountOut !== transferAmount
  ) {
    throw new Error(
      "[buildSwapTx] Parameters do not match the quote (chain, direction, wallet, recipient or amount). Please request a new quote."
    );
  }

  const quote = (cached.quoteResponse as { quote?: unknown }).quote;
  if (!quote) throw new Error("[buildSwapTx] Cached quote is missing quote data");

  const swapResponse = (await uniswapPost("/swap", { quote })) as { swap?: UniswapApprovalTx };
  const swap = swapResponse.swap;
  if (!swap?.data || swap.data === "0x" || !swap.to) {
    throw new Error("[buildSwapTx] Swap data is empty — quote may have expired");
  }

  // 目標必須是合約（不是一般地址）
  const code = await getClient(chain).getCode({ address: swap.to as `0x${string}` });
  if (!code || code === "0x") {
    throw new Error(`[buildSwapTx] Swap target ${swap.to} on ${chain} is not a contract`);
  }
  // 輸出必須送給收款人：calldata 內要能找到收款人地址
  if (!swap.data.toLowerCase().includes(transferTo.slice(2).toLowerCase())) {
    throw new Error("[buildSwapTx] Swap calldata does not contain the expected recipient");
  }

  const swapValue = normalizeValue(swap.value);
  if (direction === "ETH_TO_USDT") {
    // 付出的 ETH 不可超過報價含滑點的上限
    if (BigInt(swapValue) > bound.maxAmountInRaw) {
      throw new Error("[buildSwapTx] Swap value exceeds the quoted maximum input");
    }
  } else if (BigInt(swapValue) !== 0n) {
    throw new Error("[buildSwapTx] USDT swap must not send native value");
  }

  const swapStep: SwapStep = {
    phase: "swap",
    tx: { from, to: swap.to as `0x${string}`, data: swap.data as `0x${string}`, value: swapValue },
  };

  if (direction === "ETH_TO_USDT") {
    console.log(`[buildSwapTx] ETH_TO_USDT chain=${chain} txCount=1 recipient=${transferTo}`);
    return { direction, chain, recipient: transferTo, transferAmount, txCount: 1, steps: [swapStep] };
  }

  // USDT_TO_ETH 需要授權：授權對象（也是 swap 目標）必須是已知的 Uniswap proxy 白名單。
  // ETH_TO_USDT 用原生 ETH 付款，沒有授權，Uniswap 回傳的是各鏈不同的 Router，所以不套用此白名單。
  if (!UNISWAP_PROXY_SPENDERS.has(swap.to.toLowerCase())) {
    throw new Error(`[buildSwapTx] Swap target ${swap.to} on ${chain} is not a known Uniswap proxy contract; refusing to approve it`);
  }

  // 視授權狀況加上 cancel / approve
  const usdt = USDT_ADDRESSES[chain] as `0x${string}`;
  const approvalResponse = (await uniswapPost("/check_approval", {
    walletAddress: from,
    token: usdt,
    // 授權額度要涵蓋含滑點的上限，否則價格波動時 swap 會因額度不足 revert
    amount: bound.maxAmountInRaw.toString(),
    chainId: CHAIN_IDS[chain],
  })) as { approval?: UniswapApprovalTx | null; cancel?: UniswapApprovalTx | null };

  const steps: SwapStep[] = [];

  if (approvalResponse.cancel) {
    const c = decodeApprove(approvalResponse.cancel, usdt, "cancel");
    if (!same(c.spender, swap.to) || c.amount !== 0n) {
      throw new Error("[buildSwapTx] cancel transaction is not a zero-allowance reset for the swap contract");
    }
    steps.push({
      phase: "cancel",
      tx: { from, to: usdt, data: approvalResponse.cancel.data as `0x${string}`, value: "0" },
    });
  }

  if (approvalResponse.approval) {
    const a = decodeApprove(approvalResponse.approval, usdt, "approve");
    if (!same(a.spender, swap.to)) {
      throw new Error(`[buildSwapTx] approval spender ${a.spender} does not match the swap contract ${swap.to}`);
    }
    // 不採用 API 給的無限額度，改以精確的最大輸入量授權
    const data = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: "approve",
      args: [swap.to as `0x${string}`, bound.maxAmountInRaw],
    });
    steps.push({ phase: "approve", tx: { from, to: usdt, data, value: "0" } });
  }

  steps.push(swapStep);

  console.log(
    `[buildSwapTx] USDT_TO_ETH chain=${chain} txCount=${steps.length} phases=${steps.map((s) => s.phase).join(">")} recipient=${transferTo}`
  );
  return { direction, chain, recipient: transferTo, transferAmount, txCount: steps.length, steps };
}
