import { z } from "zod";
import { getAddress, isAddress, parseUnits } from "viem";
import { USDT_DECIMALS, hasNativeEth } from "../web3/constants";
import { toDecimalString } from "../web3/amounts";

/**
 * PaymentIntent：一筆付款「要發生什麼」的完整描述。
 * - 模型只能提出草稿（proposeIntent），草稿通過 schema 與 Policy 後才會進入支付流程。
 * - 使用者確認時整份 intent 被雜湊並鎖定，之後任何欄位都不能被改。
 * 金額一律是最小單位的整數字串（USDT 6 位、ETH 18 位），避免浮點數。
 */
export const CHAINS = ["ethereum", "arbitrum", "optimism", "base", "polygon"] as const;
export const ROUTES = ["DIRECT", "SWAP_ETH_TO_USDT", "SWAP_USDT_TO_ETH"] as const;
export type Route = (typeof ROUTES)[number];

const checksumAddress = z
  .string()
  .refine((v) => isAddress(v), "must be a valid address")
  .transform((v) => getAddress(v) as `0x${string}`);

export const paymentIntentSchema = z
  .object({
    chain: z.enum(CHAINS),
    /** 收款人收到的幣別 */
    token: z.enum(["USDT", "ETH"]),
    /** 收款人收到的數量（最小單位） */
    amount: z.string().regex(/^[1-9]\d*$/, "amount must be a positive integer string in base units"),
    recipient: z.object({
      address: checksumAddress,
      source: z.enum(["ens", "direct"]),
      ensName: z.string().max(255).optional(),
    }),
    route: z.enum(ROUTES),
    /** 換幣的最大滑點（基點，100 = 1%）；DIRECT 路徑固定為 0 */
    maxSlippageBps: z.number().int().min(0).max(1000),
    /** 由伺服器依 Policy 估算，非模型提供；納入雜湊一起鎖定 */
    estimatedUsd: z.number().nonnegative().optional(),
  })
  .superRefine((v, ctx) => {
    const expectToken = v.route === "SWAP_ETH_TO_USDT" ? "USDT" : v.route === "SWAP_USDT_TO_ETH" ? "ETH" : v.token;
    if (v.token !== expectToken) {
      ctx.addIssue({ code: "custom", path: ["token"], message: `route ${v.route} delivers ${expectToken}, not ${v.token}` });
    }
    if (v.token === "ETH" && !hasNativeEth(v.chain)) {
      ctx.addIssue({ code: "custom", path: ["chain"], message: `ETH is not the native token on ${v.chain}` });
    }
    if (v.route !== "DIRECT" && !hasNativeEth(v.chain)) {
      ctx.addIssue({ code: "custom", path: ["route"], message: `swaps are not supported on ${v.chain}` });
    }
    if (v.route === "DIRECT" && v.maxSlippageBps !== 0) {
      ctx.addIssue({ code: "custom", path: ["maxSlippageBps"], message: "direct transfers have no slippage" });
    }
    if (v.route !== "DIRECT" && v.maxSlippageBps === 0) {
      ctx.addIssue({ code: "custom", path: ["maxSlippageBps"], message: "swaps need a slippage limit" });
    }
  });

export type PaymentIntent = z.infer<typeof paymentIntentSchema>;

export function decimalsOf(token: "USDT" | "ETH"): number {
  return token === "USDT" ? USDT_DECIMALS : 18;
}

/** 人類可讀的數字 → 最小單位字串 */
export function toBaseUnits(token: "USDT" | "ETH", amount: number): string {
  return parseUnits(toDecimalString(amount), decimalsOf(token)).toString();
}

/** 最小單位字串 → 工具使用的 number（Policy 的金額上限保證不會超出 double 的精確範圍） */
export function fromBaseUnits(token: "USDT" | "ETH", amount: string): number {
  const d = decimalsOf(token);
  const s = amount.padStart(d + 1, "0");
  return Number(`${s.slice(0, s.length - d)}.${s.slice(s.length - d)}`);
}
