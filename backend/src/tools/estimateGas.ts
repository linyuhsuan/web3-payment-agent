import { encodeFunctionData, formatEther, parseEther, parseUnits } from "viem";
import { publicActionsL2 } from "viem/op-stack";
import {
  ERC20_ABI,
  NATIVE_SYMBOL,
  USDT_ADDRESSES,
  USDT_DECIMALS,
  type NativeSymbol,
  type SupportedChain,
} from "../web3/constants";
import { getClient } from "../web3/providers";
import { getNativeUsdPrice } from "../web3/prices";
import { toDecimalString } from "../web3/amounts";

/**
 * L2 的 L1 data fee（以原生幣 wei 計）。
 * - Optimism / Base（OP Stack）：讀 GasPriceOracle 合約，用 viem 的 estimateL1Fee。
 *   不要用 eth_estimateL1Fee，公開 RPC 會拒絕。
 * - Arbitrum：eth_estimateGas 回傳的 gas limit 已經包含 L1 data 的 gas
 *   （實測 NodeInterface.gasEstimate 與 eth_estimateGas 相同），
 *   再加 gasEstimateForL1 會重複計算，所以額外費用為 0。
 * - Ethereum / Polygon：沒有 L1 data fee。
 * 查詢失敗時丟出錯誤，不回傳 0，避免低估手續費。
 */
async function estimateL1DataFeeWei(
  chain: SupportedChain,
  tx: { to: `0x${string}`; data: `0x${string}`; from: `0x${string}`; value: bigint }
): Promise<bigint> {
  if (chain !== "optimism" && chain !== "base") return 0n;

  const client = getClient(chain);
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const l2 = publicActionsL2()(client as any);
    // 型別上要求明確指定 chain 參數；client 本身已綁定鏈，這裡以 null 表示沿用。
    return await l2.estimateL1Fee({
      account: tx.from,
      to: tx.to,
      data: tx.data,
      value: tx.value,
      chain: null,
    });
  } catch (err) {
    throw new Error(
      `[estimateGas] ${chain} L1 data fee query failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export interface EstimateGasResult {
  chain: SupportedChain;
  gasLimit: string;
  maxFeePerGasWei: string;
  l1DataFeeWei: string;
  totalFeeWei: string;
  /** 以該鏈原生幣計價（Polygon 為 POL，其餘為 ETH） */
  totalFeeNative: string;
  nativeSymbol: NativeSymbol;
  /** 換算成 USD，跨鏈比較只能用這個欄位 */
  totalFeeUSD: number;
}

export interface EstimateGasInput {
  chain: SupportedChain;
  from: `0x${string}`;
  to: `0x${string}`;
  amountUSDT?: number;
  targetToken?: "USDT" | "ETH";
  amountETH?: number;
}

export async function estimateGas(input: EstimateGasInput): Promise<EstimateGasResult> {
  const { chain, from, to, amountUSDT, targetToken = "USDT", amountETH } = input;

  if (!from || from === "0x0000000000000000000000000000000000000000") {
    throw new Error(`[estimateGas] Invalid sender address: "${from}". Wallet not connected?`);
  }

  if (targetToken === "ETH" && NATIVE_SYMBOL[chain] !== "ETH") {
    throw new Error(
      `[estimateGas] ETH is not the native token on ${chain} (native is ${NATIVE_SYMBOL[chain]}); cannot estimate a native ETH transfer there`
    );
  }

  const client = getClient(chain);

  let txForEstimate: { from: `0x${string}`; to: `0x${string}`; data: `0x${string}`; value: bigint };

  if (targetToken === "ETH") {
    txForEstimate = {
      from,
      to,
      data: "0x",
      value: parseEther(toDecimalString(amountETH ?? 0)),
    };
  } else {
    const tokenAddress = USDT_ADDRESSES[chain] as `0x${string}`;
    const data = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: "transfer",
      args: [to, parseUnits(toDecimalString(amountUSDT ?? 0), USDT_DECIMALS)],
    });
    txForEstimate = {
      from,
      to: tokenAddress,
      data,
      value: 0n,
    };
  }

  // viem 用 account 指定發送者，傳 from 會被忽略：發送者變成零地址，ERC-20 transfer 就會 revert
  const gasLimit = await client.estimateGas({
    account: txForEstimate.from,
    to: txForEstimate.to,
    data: txForEstimate.data,
    value: txForEstimate.value,
  });
  const fees = await client.estimateFeesPerGas();
  const maxFeePerGas = fees.maxFeePerGas ?? fees.gasPrice;

  if (!maxFeePerGas) {
    throw new Error(`[estimateGas] ${chain} failed to get fee data`);
  }

  const l1DataFee = await estimateL1DataFeeWei(chain, txForEstimate);
  const totalFeeWei = maxFeePerGas * gasLimit + l1DataFee;
  const nativeSymbol = NATIVE_SYMBOL[chain];
  const totalFeeNative = formatEther(totalFeeWei);
  const totalFeeUSD = Number(totalFeeNative) * (await getNativeUsdPrice(nativeSymbol));
  const result: EstimateGasResult = {
    chain,
    gasLimit: gasLimit.toString(),
    maxFeePerGasWei: maxFeePerGas.toString(),
    l1DataFeeWei: l1DataFee.toString(),
    totalFeeWei: totalFeeWei.toString(),
    totalFeeNative,
    nativeSymbol,
    totalFeeUSD,
  };

  console.log(
    `[estimateGas] chain=${chain} totalFee=${totalFeeNative} ${nativeSymbol} (~$${totalFeeUSD.toFixed(4)}) maxFeePerGasWei=${result.maxFeePerGasWei}`
  );

  return result;
}
