import { decodeFunctionData, erc20Abi } from "viem";
import { USDT_ADDRESSES, type SupportedChain } from "../web3/constants";
import { CHAIN_IDS, getClient } from "../web3/providers";
import { UNISWAP_PROXY_SPENDERS } from "../web3/uniswapApi";
import type { PaymentIntent } from "./intent";
import type { StepKind } from "./states";

/**
 * 預簽檢查：交易交給使用者簽名之前，由後端用「解碼後的實際內容」逐項比對鎖定的 intent。
 * 不信任任何上游（模型、Uniswap API、前端）給的描述，只信 calldata 本身。
 */
export class PreflightError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PreflightError";
  }
}

export interface PreparedTx {
  kind: StepKind;
  tx: { from: `0x${string}`; to: `0x${string}`; data: `0x${string}`; value: string };
}

export interface QuoteFacts {
  /** Uniswap 報價的滑點（百分比，2.5 = 2.5%） */
  slippagePercent?: number;
  priceImpactPercent?: number;
  /** 含滑點的最大輸入量（最小單位） */
  maxAmountInRaw: bigint;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const MAX_PRICE_IMPACT_PERCENT = 5;

function fail(code: string, message: string): never {
  throw new PreflightError(code, message);
}

/** 純檢查（不連網）：步驟內容必須與 intent 完全相符 */
export function verifyStepsMatchIntent(
  intent: PaymentIntent,
  user: string,
  steps: PreparedTx[],
  quote?: QuoteFacts
): void {
  if (steps.length === 0) fail("NO_STEPS", "No transactions were produced");
  const usdt = USDT_ADDRESSES[intent.chain];

  for (const s of steps) {
    if (!same(s.tx.from, user)) fail("WRONG_SENDER", "Transaction sender is not the paying wallet");
  }

  if (intent.route === "DIRECT") {
    if (steps.length !== 1 || steps[0].kind !== "TRANSFER") fail("UNEXPECTED_STEPS", "A direct payment must be exactly one transfer");
    const { tx } = steps[0];
    if (intent.token === "USDT") {
      if (!same(tx.to, usdt)) fail("WRONG_TOKEN_CONTRACT", "Transfer does not target the USDT contract on this chain");
      if (BigInt(tx.value) !== 0n) fail("UNEXPECTED_VALUE", "A USDT transfer must not send native value");
      let decoded;
      try {
        decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data });
      } catch {
        fail("BAD_CALLDATA", "Transfer calldata could not be decoded");
      }
      if (decoded.functionName !== "transfer") fail("BAD_CALLDATA", "Calldata is not an ERC-20 transfer");
      const [to, amount] = decoded.args as readonly [`0x${string}`, bigint];
      if (!same(to, intent.recipient.address)) fail("RECIPIENT_MISMATCH", "Transfer recipient differs from the confirmed intent");
      if (amount !== BigInt(intent.amount)) fail("AMOUNT_MISMATCH", "Transfer amount differs from the confirmed intent");
    } else {
      if (!same(tx.to, intent.recipient.address)) fail("RECIPIENT_MISMATCH", "ETH recipient differs from the confirmed intent");
      if (tx.data !== "0x") fail("UNEXPECTED_CALLDATA", "A plain ETH transfer must have empty calldata");
      if (BigInt(tx.value) !== BigInt(intent.amount)) fail("AMOUNT_MISMATCH", "ETH amount differs from the confirmed intent");
    }
    return;
  }

  // 換幣路徑：最後一步必須是 SWAP，前面只能是 CANCEL_APPROVAL / APPROVE
  const last = steps[steps.length - 1];
  if (last.kind !== "SWAP") fail("UNEXPECTED_STEPS", "The last step of a swap payment must be the swap");
  if (!quote) fail("MISSING_QUOTE", "Swap payments need quote facts to be verified");

  if (last.tx.data === "0x") fail("BAD_CALLDATA", "Swap calldata is empty");
  if (!last.tx.data.toLowerCase().includes(intent.recipient.address.slice(2).toLowerCase())) {
    fail("RECIPIENT_MISMATCH", "Swap calldata does not contain the confirmed recipient");
  }

  if (quote.slippagePercent !== undefined && quote.slippagePercent * 100 > intent.maxSlippageBps) {
    fail("SLIPPAGE_TOO_HIGH", `Quote slippage ${quote.slippagePercent}% exceeds the confirmed limit of ${intent.maxSlippageBps / 100}%`);
  }
  if (quote.priceImpactPercent !== undefined && quote.priceImpactPercent > MAX_PRICE_IMPACT_PERCENT) {
    fail("PRICE_IMPACT_TOO_HIGH", `Price impact ${quote.priceImpactPercent}% is above ${MAX_PRICE_IMPACT_PERCENT}%`);
  }

  if (intent.route === "SWAP_ETH_TO_USDT") {
    if (steps.length !== 1) fail("UNEXPECTED_STEPS", "ETH→USDT should be a single swap transaction");
    if (BigInt(last.tx.value) > quote.maxAmountInRaw) fail("VALUE_TOO_HIGH", "Swap would send more ETH than the quoted maximum");
    return;
  }

  // SWAP_USDT_TO_ETH
  if (BigInt(last.tx.value) !== 0n) fail("UNEXPECTED_VALUE", "A USDT swap must not send native value");
  for (const s of steps.slice(0, -1)) {
    if (s.kind !== "CANCEL_APPROVAL" && s.kind !== "APPROVE") fail("UNEXPECTED_STEPS", "Only approvals may precede the swap");
    if (!same(s.tx.to, usdt)) fail("WRONG_TOKEN_CONTRACT", "Approval does not target the USDT contract");
    let decoded;
    try {
      decoded = decodeFunctionData({ abi: erc20Abi, data: s.tx.data });
    } catch {
      fail("BAD_CALLDATA", "Approval calldata could not be decoded");
    }
    if (decoded.functionName !== "approve") fail("BAD_CALLDATA", "Calldata is not an ERC-20 approve");
    const [spender, amount] = decoded.args as readonly [`0x${string}`, bigint];
    if (!UNISWAP_PROXY_SPENDERS.has(spender.toLowerCase())) fail("SPENDER_NOT_ALLOWED", `Spender ${spender} is not an allowed Uniswap contract`);
    if (!same(spender, last.tx.to)) fail("SPENDER_MISMATCH", "Approval spender differs from the swap target");
    if (s.kind === "CANCEL_APPROVAL" && amount !== 0n) fail("BAD_CANCEL", "A reset must set the allowance to zero");
    if (s.kind === "APPROVE" && amount > quote.maxAmountInRaw) fail("APPROVAL_TOO_LARGE", "Approval exceeds the quoted maximum input");
  }
}

/**
 * 連網檢查：以使用者目前的鏈上狀態驗證能否執行。
 * - 餘額：付款幣別與 gas 用的原生幣都要足夠
 * - 模擬：用 eth_call 在目前狀態模擬第一步（後面的步驟依賴前一步的結果，無法獨立模擬）
 */
export async function simulateAndCheckBalances(
  chain: SupportedChain,
  user: `0x${string}`,
  intent: PaymentIntent,
  steps: PreparedTx[],
  quote?: QuoteFacts
): Promise<{ simulatedSteps: number }> {
  const client = getClient(chain);
  if (CHAIN_IDS[chain] === undefined) fail("UNSUPPORTED_CHAIN", `Unsupported chain ${chain}`);

  const totalValue = steps.reduce((sum, s) => sum + BigInt(s.tx.value), 0n);
  const native = await client.getBalance({ address: user });

  // 付款幣別
  const usdt = USDT_ADDRESSES[chain] as `0x${string}`;
  const needUsdt =
    intent.route === "DIRECT" && intent.token === "USDT"
      ? BigInt(intent.amount)
      : intent.route === "SWAP_USDT_TO_ETH"
        ? quote?.maxAmountInRaw ?? 0n
        : 0n;
  if (needUsdt > 0n) {
    const have = await client.readContract({ address: usdt, abi: erc20Abi, functionName: "balanceOf", args: [user] });
    if (have < needUsdt) fail("INSUFFICIENT_USDT", "Not enough USDT on this chain for this payment");
  }

  // 模擬第一步並估算 gas
  const first = steps[0].tx;
  let gasCost = 0n;
  try {
    const gas = await client.estimateGas({ account: user, to: first.to, data: first.data, value: BigInt(first.value) });
    const fees = await client.estimateFeesPerGas();
    gasCost = gas * (fees.maxFeePerGas ?? fees.gasPrice ?? 0n);
    await client.call({ account: user, to: first.to, data: first.data, value: BigInt(first.value) });
  } catch (err) {
    const msg = (err as { shortMessage?: string }).shortMessage ?? (err instanceof Error ? err.message : String(err));
    fail("SIMULATION_FAILED", `The transaction would fail on-chain: ${msg}`);
  }

  // 粗估所有步驟的 gas：第一步的成本乘以步驟數（保守估計，避免簽到一半沒 gas）
  const needNative = totalValue + gasCost * BigInt(steps.length);
  if (native < needNative) fail("INSUFFICIENT_GAS", "Not enough native token to cover the amount and gas for every step");

  return { simulatedSteps: 1 };
}
