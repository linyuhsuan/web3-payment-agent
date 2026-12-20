import { parseAbi } from "viem";
import { getClient } from "./providers";
import type { NativeSymbol } from "./constants";

/**
 * 原生幣的 USD 價格，取自 Chainlink 預言機（鏈上唯讀呼叫）。
 * 取不到、價格非正數或資料過期時一律丟出錯誤，不回傳預設值，
 * 否則手續費比較會在沒有警告的情況下失準。
 */
const FEEDS: Record<NativeSymbol, { chain: "ethereum" | "polygon"; address: `0x${string}`; pair: string; maxAgeSec: number }> = {
  // ETH/USD 心跳 1 小時；POL(MATIC)/USD 心跳 24 小時
  ETH: { chain: "ethereum", address: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", pair: "ETH / USD", maxAgeSec: 3 * 3600 },
  POL: { chain: "polygon", address: "0xab594600376ec9fd91f8e885dadf0ce036862de0", pair: "MATIC / USD", maxAgeSec: 36 * 3600 },
};

const feedAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

const CACHE_TTL_MS = 60_000;
const cache = new Map<NativeSymbol, { price: number; at: number }>();

export async function getNativeUsdPrice(symbol: NativeSymbol): Promise<number> {
  const hit = cache.get(symbol);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.price;

  const feed = FEEDS[symbol];
  const client = getClient(feed.chain);

  const [decimals, round, description] = await Promise.all([
    client.readContract({ address: feed.address, abi: feedAbi, functionName: "decimals" }),
    client.readContract({ address: feed.address, abi: feedAbi, functionName: "latestRoundData" }),
    client.readContract({ address: feed.address, abi: feedAbi, functionName: "description" }),
  ]);

  if (description !== feed.pair) {
    throw new Error(`[prices] ${symbol} feed mismatch: expected "${feed.pair}", got "${description}"`);
  }
  const [, answer, , updatedAt] = round;
  const ageSec = Math.floor(Date.now() / 1000) - Number(updatedAt);
  if (answer <= 0n) throw new Error(`[prices] ${symbol}/USD returned non-positive price`);
  if (ageSec > feed.maxAgeSec) {
    throw new Error(`[prices] ${symbol}/USD price is stale (${ageSec}s old)`);
  }

  const price = Number(answer) / 10 ** Number(decimals);
  cache.set(symbol, { price, at: Date.now() });
  return price;
}
