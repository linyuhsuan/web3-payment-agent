import { hasNativeEth, type SupportedChain } from "../web3/constants";
import { estimateGas, type EstimateGasResult } from "./estimateGas";
import { type GetBalancesResult } from "./getBalances";

export interface SelectChainInput {
  from: `0x${string}`;
  to: `0x${string}`;
  amountUSDT?: number;
  balances: GetBalancesResult;
  targetToken?: "USDT" | "ETH";
  amountETH?: number;
}

export interface SelectChainResult {
  selectedChain: SupportedChain;
  gasByChain: EstimateGasResult[];
}

export async function selectChain(input: SelectChainInput): Promise<SelectChainResult> {
  const { targetToken = "USDT", amountETH, amountUSDT } = input;

  // Gemini may pass the full GetBalancesResult or just the inner balances map
  const balancesMap: GetBalancesResult["balances"] =
    input.balances?.balances ?? (input.balances as unknown as GetBalancesResult["balances"]);

  const eligibleChains = Object.entries(balancesMap ?? {})
    .filter((entry): entry is [SupportedChain, GetBalancesResult["balances"][SupportedChain]] => {
      const [chain, balance] = entry as [SupportedChain, GetBalancesResult["balances"][SupportedChain]];
      if (balance.hasError) return false;
      if (targetToken === "ETH") {
        // Polygon 的原生幣是 POL，不能直接轉 ETH
        if (!hasNativeEth(chain)) return false;
        // Need enough ETH to cover transfer amount + ~5% buffer for gas
        return Number(balance.eth) >= (amountETH ?? 0) * 1.05;
      }
      // USDT 轉帳：需有足夠 USDT，並有該鏈原生幣（ETH 或 POL）付 gas
      return Number(balance.usdt) >= (amountUSDT ?? 0) && Number(balance.native) > 0;
    })
    .map(([chain]) => chain);

  if (!balancesMap || eligibleChains.length === 0) {
    const label = targetToken === "ETH"
      ? `ETH(${amountETH})`
      : `USDT(${amountUSDT})`;
    throw new Error(`[selectChain] No chain has enough ${label} and native token for gas`);
  }

  const gasResults = await Promise.allSettled(
    eligibleChains.map((chain) =>
      estimateGas({
        chain,
        from: input.from,
        to: input.to,
        targetToken,
        amountUSDT,
        amountETH,
      })
    )
  );

  const gasByChain = gasResults
    .filter((r): r is PromiseFulfilledResult<EstimateGasResult> => r.status === "fulfilled")
    .map((r) => r.value);

  gasResults.forEach((r, i) => {
    if (r.status === "rejected") {
      console.warn(`[selectChain] estimateGas failed on ${eligibleChains[i]}:`, r.reason);
    }
  });

  if (gasByChain.length === 0) {
    throw new Error(`[selectChain] Gas estimation failed on all eligible chains: ${eligibleChains.join(", ")}`);
  }

  // 各鏈原生幣不同（ETH / POL），wei 不能互比；一律以 USD 手續費排序
  gasByChain.sort((a, b) => a.totalFeeUSD - b.totalFeeUSD);

  const selectedChain = gasByChain[0].chain;
  console.log(
    `[selectChain] selected=${selectedChain} targetToken=${targetToken} candidates=${eligibleChains.join(",")} feesUSD=${gasByChain.map((g) => `${g.chain}:${g.totalFeeUSD.toFixed(4)}`).join(",")}`
  );

  return { selectedChain, gasByChain };
}
