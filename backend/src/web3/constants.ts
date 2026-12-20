export const USDT_ADDRESSES = {
  ethereum: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  arbitrum: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
  optimism: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
  base:     "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
  polygon:  "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
} as const;

export type SupportedChain = keyof typeof USDT_ADDRESSES;

export const SUPPORTED_CHAINS: SupportedChain[] = [
  "ethereum",
  "arbitrum",
  "optimism",
  "base",
  "polygon",
];

export type NativeSymbol = "ETH" | "POL";

/**
 * 各鏈的原生 gas 幣。Polygon 的原生幣是 POL，不是 ETH：
 * 那裡的 ETH 只是 ERC-20（WETH），不可當原生幣轉帳，也不能與 ETH 鏈的費用直接相加比較。
 */
export const NATIVE_SYMBOL: Record<SupportedChain, NativeSymbol> = {
  ethereum: "ETH",
  arbitrum: "ETH",
  optimism: "ETH",
  base: "ETH",
  polygon: "POL",
};

export function hasNativeEth(chain: SupportedChain): boolean {
  return NATIVE_SYMBOL[chain] === "ETH";
}

export const ERC20_ABI = [
  {
    name: "balanceOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "transfer",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    name: "approve",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

export const USDT_DECIMALS = 6;
