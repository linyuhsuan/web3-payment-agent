import { createPublicClient, http, fallback } from "viem";
import { mainnet, arbitrum, optimism, base, polygon } from "viem/chains";
import type { SupportedChain } from "./constants";

const ALCHEMY_API_KEY = process.env.ALCHEMY_API_KEY;

function alchemyUrl(network: string): string {
  return `https://${network}.g.alchemy.com/v2/${ALCHEMY_API_KEY}`;
}

const PUBLIC_RPC: Record<SupportedChain, string> = {
  ethereum: "https://cloudflare-eth.com",
  arbitrum: "https://arb1.arbitrum.io/rpc",
  optimism: "https://mainnet.optimism.io",
  base: "https://mainnet.base.org",
  polygon: "https://polygon-bor-rpc.publicnode.com",
};

/**
 * 每條鏈都可以用 RPC_URL_<CHAIN>（例如 RPC_URL_ARBITRUM）覆寫成單一節點。
 * 用於本機 mainnet fork（Anvil）的端到端測試：設定後只連這個節點，不再 fallback 到主網。
 */
function overrideUrl(chain: SupportedChain): string | undefined {
  return process.env[`RPC_URL_${chain.toUpperCase()}`] || undefined;
}

function chainTransport(chain: SupportedChain, alchemyNetwork: string) {
  const override = overrideUrl(chain);
  if (override) return http(override);
  const publicTransport = http(PUBLIC_RPC[chain]);
  if (!ALCHEMY_API_KEY) return publicTransport;
  return fallback([http(alchemyUrl(alchemyNetwork)), publicTransport]);
}

// Lazy singletons — created on first access
let _clients: ReturnType<typeof buildClients> | null = null;

function buildClients() {
  return {
    ethereum: createPublicClient({ chain: mainnet,  transport: chainTransport("ethereum", "eth-mainnet") }),
    arbitrum: createPublicClient({ chain: arbitrum, transport: chainTransport("arbitrum", "arb-mainnet") }),
    optimism: createPublicClient({ chain: optimism, transport: chainTransport("optimism", "opt-mainnet") }),
    base:     createPublicClient({ chain: base,     transport: chainTransport("base",     "base-mainnet") }),
    polygon:  createPublicClient({ chain: polygon,  transport: chainTransport("polygon",  "polygon-mainnet") }),
  };
}

export function getClients() {
  if (!_clients) _clients = buildClients();
  return _clients;
}

export function getClient(chain: SupportedChain) {
  return getClients()[chain];
}

export const CHAIN_IDS: Record<SupportedChain, number> = {
  ethereum: mainnet.id,
  arbitrum: arbitrum.id,
  optimism: optimism.id,
  base:     base.id,
  polygon:  polygon.id,
};
