import { formatUnits, formatEther } from "viem";
import { getClient } from "../web3/providers";
import {
  USDT_ADDRESSES,
  SUPPORTED_CHAINS,
  ERC20_ABI,
  USDT_DECIMALS,
  NATIVE_SYMBOL,
  type NativeSymbol,
  type SupportedChain,
} from "../web3/constants";

export interface ChainBalance {
  usdt: string;
  /** 可當作「ETH」使用的餘額：只有原生幣為 ETH 的鏈才有值，Polygon 固定為 "0"（那裡的原生幣是 POL）。 */
  eth: string;
  /** 該鏈原生 gas 幣餘額（Polygon 為 POL），用來檢查付 gas 的能力。 */
  native: string;
  nativeSymbol: NativeSymbol;
  hasError: boolean;
}

export interface GetBalancesResult {
  balances: Record<SupportedChain, ChainBalance>;
  totalUSDT: string;
  totalETH: string;
  availableChains: SupportedChain[];
}

async function fetchChainBalance(
  chain: SupportedChain,
  address: `0x${string}`
): Promise<ChainBalance> {
  const client = getClient(chain);

  const [usdtRaw, ethRaw] = await Promise.all([
    client.readContract({
      address: USDT_ADDRESSES[chain] as `0x${string}`,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [address],
    }),
    client.getBalance({ address }),
  ]);

  const nativeSymbol = NATIVE_SYMBOL[chain];
  const native = formatEther(ethRaw as bigint);

  return {
    usdt: formatUnits(usdtRaw as bigint, USDT_DECIMALS),
    eth: nativeSymbol === "ETH" ? native : "0",
    native,
    nativeSymbol,
    hasError: false,
  };
}

export async function getBalances(
  address: `0x${string}`,
  chains: SupportedChain[] = SUPPORTED_CHAINS
): Promise<GetBalancesResult> {
  const results = await Promise.allSettled(
    chains.map((chain) => fetchChainBalance(chain, address))
  );

  const balances = {} as Record<SupportedChain, ChainBalance>;
  let totalUSDT = 0;
  let totalETH = 0;
  const availableChains: SupportedChain[] = [];

  results.forEach((result, i) => {
    const chain = chains[i];
    if (result.status === "fulfilled") {
      balances[chain] = result.value;
      const usdtAmount = parseFloat(result.value.usdt);
      const ethAmount = parseFloat(result.value.eth);
      totalETH += ethAmount;
      if (usdtAmount > 0) {
        totalUSDT += usdtAmount;
        availableChains.push(chain);
      }
    } else {
      console.error(`[getBalances] ${chain} failed:`, result.reason);
      balances[chain] = {
        usdt: "0",
        eth: "0",
        native: "0",
        nativeSymbol: NATIVE_SYMBOL[chain],
        hasError: true,
      };
    }
  });

  return {
    balances,
    totalUSDT: totalUSDT.toFixed(6),
    totalETH: totalETH.toFixed(6),
    availableChains,
  };
}
