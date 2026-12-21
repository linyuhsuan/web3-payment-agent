import { randomUUID } from "node:crypto";
import { withTransaction } from "../db/pool";
import { paymentIntentSchema, toBaseUnits, type Route } from "./intent";
import { collectResolvedRecipients, evaluatePolicy, getPolicyLimits, PolicyViolationError } from "./policy";
import { createPayment } from "./repository";

/** 提議後多久內要確認；逾時由 Watcher 轉為 EXPIRED（階段 D） */
export const PAYMENT_TTL_MS = 15 * 60 * 1000;

export interface ProposeIntentInput {
  chain: "ethereum" | "arbitrum" | "optimism" | "base" | "polygon";
  token: "USDT" | "ETH";
  amount: number;
  recipient: `0x${string}`;
  route: Route;
}

/**
 * 模型呼叫的 proposeIntent：把模型的「提議」轉成伺服器核准、已存入資料庫的支付單（CREATED）。
 * 模型只提供人類可讀的幾個欄位；滑點、收款人解析方式、估值等都由伺服器決定，模型無法指定。
 * 內容只存在後端，前端與模型之後只拿 paymentId，沒有可以被改的內容。
 * 失敗（Policy 不允許）以 PolicyViolationError 回報，模型會看到原因並向使用者說明。
 */
export async function proposeIntent(
  input: ProposeIntentInput,
  ctx: { userAddress: string; messages: unknown[] }
) {
  const limits = getPolicyLimits();
  const parsed = paymentIntentSchema.safeParse({
    chain: input.chain,
    token: input.token,
    amount: toBaseUnits(input.token, input.amount),
    recipient: { address: input.recipient, source: "direct" },
    route: input.route,
    maxSlippageBps: input.route === "DIRECT" ? 0 : Math.min(300, limits.maxSlippageBps),
  });
  if (!parsed.success) {
    throw new PolicyViolationError(
      "INVALID_INTENT",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
    );
  }

  const { intent, warnings } = await evaluatePolicy(
    parsed.data,
    { userAddress: ctx.userAddress, resolvedRecipients: collectResolvedRecipients(ctx.messages) },
    limits
  );

  // 每次提議都是獨立的一筆：隨機 key。沒確認的提議不會有任何效果，只會過期。
  const { payment } = await withTransaction((c) =>
    createPayment(c, {
      userAddress: ctx.userAddress,
      idempotencyKey: `agent-${randomUUID()}`,
      intent,
      expiresAt: new Date(Date.now() + PAYMENT_TTL_MS),
    })
  );

  return {
    paymentId: payment.id,
    expiresAt: payment.expiresAt.toISOString(),
    summary: {
      chain: intent.chain,
      token: intent.token,
      amount: input.amount,
      recipient: intent.recipient.ensName ?? intent.recipient.address,
      route: intent.route,
      estimatedUsd: intent.estimatedUsd,
      warnings,
    },
  };
}
