import { z } from "zod";
import { getAddress, isAddress } from "viem";
import { USDT_DECIMALS } from "../web3/constants";
import { hasAtMostDecimals } from "../web3/amounts";

/**
 * Gemini 呼叫工具時傳來的參數一律視為不可信輸入，進入工具前先用這裡的 schema 驗證與正規化。
 * 驗證失敗會以 INVALID_TOOL_INPUT 錯誤回給模型，讓它修正後重試，而不是讓壞資料進到鏈上呼叫。
 */

// 位址必須是有效的 0x 地址；混合大小寫時校驗碼必須正確（可擋下打錯字），最後統一成 checksum 格式
const address = z
  .string()
  .refine((v) => isAddress(v), "must be a valid 0x address (checksum must match if mixed-case)")
  .transform((v) => getAddress(v) as `0x${string}`);

const chain = z.enum(["ethereum", "arbitrum", "optimism", "base", "polygon"]);
const token = z.enum(["USDT", "ETH"]);
const direction = z.enum(["ETH_TO_USDT", "USDT_TO_ETH"]);

const MAX_AMOUNT = 1e12;
const amountUSDT = z
  .number()
  .positive()
  .finite()
  .max(MAX_AMOUNT)
  .refine((v) => hasAtMostDecimals(v, USDT_DECIMALS), `USDT supports at most ${USDT_DECIMALS} decimal places`);
const amountETH = z
  .number()
  .positive()
  .finite()
  .max(MAX_AMOUNT)
  .refine((v) => hasAtMostDecimals(v, 18), "ETH supports at most 18 decimal places");

/** 依 targetToken 要求對應的金額欄位 */
function requireAmountFor<T extends { targetToken: "USDT" | "ETH"; amountUSDT?: number; amountETH?: number }>(
  v: T,
  ctx: z.RefinementCtx
) {
  if (v.targetToken === "USDT" && v.amountUSDT === undefined) {
    ctx.addIssue({ code: "custom", path: ["amountUSDT"], message: "amountUSDT is required when targetToken is USDT" });
  }
  if (v.targetToken === "ETH" && v.amountETH === undefined) {
    ctx.addIssue({ code: "custom", path: ["amountETH"], message: "amountETH is required when targetToken is ETH" });
  }
}

const transferFields = {
  from: address,
  to: address,
  targetToken: token.default("USDT"),
  amountUSDT: amountUSDT.optional(),
  amountETH: amountETH.optional(),
};

export const toolSchemas = {
  resolveIdentity: z.object({ identifier: z.string().trim().min(1).max(255) }),

  getBalances: z.object({ address }),

  selectChain: z
    .object({
      ...transferFields,
      // 模型把 getBalances 的結果原樣傳回；內容在 selectChain 內再解讀
      balances: z.record(z.string(), z.unknown()),
    })
    .superRefine(requireAmountFor),

  estimateGas: z
    .object({ chain, ...transferFields })
    .superRefine(requireAmountFor),

  createTransaction: z
    .object({ chain, ...transferFields })
    .superRefine(requireAmountFor),

  getSwapQuote: z.object({
    direction,
    chain,
    from: address,
    to: address,
    // 取得輸出幣別的小數位上限：ETH_TO_USDT 輸出 USDT(6)，USDT_TO_ETH 輸出 ETH(18)
    amountOut: z.number().positive().finite().max(MAX_AMOUNT),
  }).superRefine((v, ctx) => {
    const decimals = v.direction === "ETH_TO_USDT" ? USDT_DECIMALS : 18;
    if (!hasAtMostDecimals(v.amountOut, decimals)) {
      ctx.addIssue({ code: "custom", path: ["amountOut"], message: `amountOut supports at most ${decimals} decimal places` });
    }
  }),

  // 模型只能「提議」一筆付款：以人類可讀的數字描述，伺服器換算成最小單位並套用 Policy。
  // 注意沒有 slippage、解析方式等欄位：那些由伺服器決定，模型不能指定。
  proposeIntent: z
    .object({
      chain,
      token,
      amount: z.number().positive().finite().max(MAX_AMOUNT),
      recipient: address,
      route: z.enum(["DIRECT", "SWAP_ETH_TO_USDT", "SWAP_USDT_TO_ETH"]),
    })
    .superRefine((v, ctx) => {
      const decimals = v.token === "USDT" ? USDT_DECIMALS : 18;
      if (!hasAtMostDecimals(v.amount, decimals)) {
        ctx.addIssue({ code: "custom", path: ["amount"], message: `${v.token} supports at most ${decimals} decimal places` });
      }
    }),

  buildSwapTx: z.object({
    quoteId: z.string().min(1).max(160),
    chain,
    from: address,
    transferTo: address,
    transferAmount: z.number().positive().finite().max(MAX_AMOUNT),
    direction,
  }),
} as const;

export type ToolName = keyof typeof toolSchemas;

export function invalidToolInput(tool: string, err: z.ZodError): Error {
  const detail = err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
  return Object.assign(new Error(`Invalid arguments for ${tool}: ${detail}`), { code: "INVALID_TOOL_INPUT" });
}
