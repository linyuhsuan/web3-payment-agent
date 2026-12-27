import { randomUUID } from "node:crypto";
import { getPool, withTransaction } from "../db/pool";
import { hashObject } from "./hash";
import { paymentIntentSchema, toBaseUnits, type PaymentIntent, type Route } from "./intent";
import { collectResolvedRecipients, evaluatePolicy, getPolicyLimits, PolicyViolationError } from "./policy";
import { createPayment, findPaymentByKey, type Payment } from "./repository";
import { IdempotencyConflictError } from "./states";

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
/**
 * 可重現的 idempotency key：同一則使用者訊息、同樣的付款內容 → 同一個 key。
 * - 模型在同一輪重試 proposeIntent、前端重送同一則訊息：回傳原本那筆，不會多一張提議卡片
 * - 同一則訊息裡付給不同人（付 Alice 又付 Bob）：內容不同 → 不同的 key
 * - 下一則訊息再說一次「付 Alice 10」：messageId 不同 → 新的一筆（使用者真的可能要付兩次）
 * 只用模型提供的欄位，不用伺服器算出的 estimatedUsd：ETH 價格在重試之間變動也不會變成兩筆。
 * 不能用 Gemini 的 tool call id：模型重試時每次都是新的 id。
 */
function proposalKey(input: ProposeIntentInput, messageId: string | undefined): string {
  if (!messageId) return `agent-${randomUUID()}`;
  return `agent-${hashObject({
    messageId,
    chain: input.chain,
    token: input.token,
    amount: toBaseUnits(input.token, input.amount),
    recipient: input.recipient.toLowerCase(),
    route: input.route,
  })}`;
}

function proposalResult(payment: Payment, input: ProposeIntentInput, warnings: string[], alreadyProposed: boolean) {
  const intent = payment.intent as PaymentIntent;
  return {
    paymentId: payment.id,
    expiresAt: payment.expiresAt.toISOString(),
    // 已經提議過：告訴模型這是同一筆，不要對使用者說「又建立了一筆」
    alreadyProposed,
    status: payment.status,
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

export async function proposeIntent(
  input: ProposeIntentInput,
  ctx: { userAddress: string; messages: unknown[]; messageId?: string }
) {
  const key = proposalKey(input, ctx.messageId);
  if (ctx.messageId) {
    const existing = await findPaymentByKey(getPool(), ctx.userAddress, key);
    if (existing) return proposalResult(existing, input, [], true);
  }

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

  try {
    const { payment, created } = await withTransaction((c) =>
      createPayment(c, {
        userAddress: ctx.userAddress,
        idempotencyKey: key,
        intent,
        expiresAt: new Date(Date.now() + PAYMENT_TTL_MS),
      })
    );
    return proposalResult(payment, input, warnings, !created);
  } catch (e) {
    // 併發的兩次提議同時通過上面的查詢：一筆先寫入，另一筆因 estimatedUsd 不同而 request_hash 不符。
    // 兩者是同一則訊息的同一個提議，回傳先寫入的那筆。
    if (e instanceof IdempotencyConflictError) {
      const existing = await findPaymentByKey(getPool(), ctx.userAddress, key);
      if (existing) return proposalResult(existing, input, warnings, true);
    }
    throw e;
  }
}
