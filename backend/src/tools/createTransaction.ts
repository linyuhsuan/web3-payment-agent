import { encodeFunctionData, parseEther, parseUnits } from "viem";
import {
  ERC20_ABI,
  NATIVE_SYMBOL,
  USDT_ADDRESSES,
  USDT_DECIMALS,
  type SupportedChain,
} from "../web3/constants";
import { estimateGas } from "./estimateGas";
import { getBalances } from "./getBalances";
import { toDecimalString } from "../web3/amounts";

export interface CreateTransactionInput {
  from: `0x${string}`;
  to: `0x${string}`;
  chain: SupportedChain;
  targetToken?: "USDT" | "ETH";
  amountUSDT?: number;
  amountETH?: number;
}

export interface CreateTransactionResult {
  chain: SupportedChain;
  targetToken: "USDT" | "ETH";
  tokenAddress?: `0x${string}`;
  amountRaw: string;
  tx: {
    from: `0x${string}`;
    to: `0x${string}`;
    data: `0x${string}`;
    value: string;
  };
  gasEstimate: Awaited<ReturnType<typeof estimateGas>>;
}

export async function createTransaction(
  input: CreateTransactionInput
): Promise<CreateTransactionResult> {
  const { chain, from, to, targetToken = "USDT", amountUSDT, amountETH } = input;

  if (!from || from === "0x0000000000000000000000000000000000000000") {
    throw new Error(`[createTransaction] Invalid sender address: "${from}". Wallet not connected?`);
  }

  const latestBalances = await getBalances(from, [chain]);
  const chainBalance = latestBalances.balances[chain];

  if (chainBalance.hasError) {
    throw new Error(`[createTransaction] Balance check failed on ${chain}`);
  }

  if (targetToken === "ETH") {
    if (NATIVE_SYMBOL[chain] !== "ETH") {
      throw new Error(
        `[createTransaction] ETH is not the native token on ${chain} (native is ${NATIVE_SYMBOL[chain]}). Choose a different chain for an ETH transfer.`
      );
    }
    const amount = amountETH ?? 0;
    if (Number(chainBalance.eth) < amount) {
      throw new Error(
        `[createTransaction] Insufficient ETH on ${chain}. need=${amount}, have=${chainBalance.eth}`
      );
    }
    const amountRaw = parseEther(toDecimalString(amount));
    const gasEstimate = await estimateGas({ chain, from, to, targetToken: "ETH", amountETH: amount });
    console.log(`[createTransaction] ETH chain=${chain} from=${from} to=${to} amountETH=${amount}`);
    return {
      chain,
      targetToken: "ETH",
      amountRaw: amountRaw.toString(),
      tx: { from, to, data: "0x", value: amountRaw.toString() },
      gasEstimate,
    };
  }

  // USDT path
  const amount = amountUSDT ?? 0;
  if (Number(chainBalance.usdt) < amount) {
    throw new Error(
      `[createTransaction] Insufficient USDT on ${chain}. need=${amount}, have=${chainBalance.usdt}`
    );
  }
  if (Number(chainBalance.native) <= 0) {
    throw new Error(
      `[createTransaction] Insufficient ${chainBalance.nativeSymbol} for gas on ${chain}`
    );
  }

  const amountRaw = parseUnits(toDecimalString(amount), USDT_DECIMALS);
  const tokenAddress = USDT_ADDRESSES[chain] as `0x${string}`;
  const data = encodeFunctionData({
    abi: ERC20_ABI,
    functionName: "transfer",
    args: [to, amountRaw],
  });
  const gasEstimate = await estimateGas({ chain, from, to, targetToken: "USDT", amountUSDT: amount });
  console.log(`[createTransaction] USDT chain=${chain} from=${from} to=${to} amountUSDT=${amount}`);

  return {
    chain,
    targetToken: "USDT",
    tokenAddress,
    amountRaw: amountRaw.toString(),
    tx: { from, to: tokenAddress, data, value: "0" },
    gasEstimate,
  };
}
