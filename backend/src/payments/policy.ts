import { zeroAddress } from "viem";
import type { Pool, PoolClient } from "pg";
import { getPool } from "../db/pool";
import { USDT_ADDRESSES } from "../web3/constants";
import { getNativeUsdPrice } from "../web3/prices";
import { fromBaseUnits, type PaymentIntent } from "./intent";

/**
 * Policy：確定性的付款規則，不依賴模型判斷。
 * 模型只能「提議」，是否允許由這裡決定；每條規則都可以獨立檢查。
 */
export class PolicyViolationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PolicyViolationError";
  }
}

export interface PolicyLimits {
  maxUsdPerPayment: number;
  maxUsdPerDay: number;
  maxSlippageBps: number;
  blockedAddresses: Set<string>;
}

export function getPolicyLimits(): PolicyLimits {
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    maxUsdPerPayment: num(process.env.POLICY_MAX_USD_PER_PAYMENT, 1000),
    maxUsdPerDay: num(process.env.POLICY_MAX_USD_PER_DAY, 5000),
    maxSlippageBps: num(process.env.POLICY_MAX_SLIPPAGE_BPS, 300),
    blockedAddresses: new Set(
      (process.env.POLICY_BLOCKED_ADDRESSES ?? "")
        .split(",")
        .map((a) => a.trim().toLowerCase())
        .filter(Boolean)
    ),
  };
}

/**
 * 24 小時累計上限：只計「已確認」的支付單（離開 CREATED 之後），
 * 否則使用者多提議幾次、卻沒有確認，就會被誤擋。
 * 提議時先檢查一次讓使用者早點知道；確認時（在鎖內）還要再檢查一次，那次才是有效的防線。
 */
export async function checkDailyLimit(
  db: Pool | PoolClient,
  userAddress: string,
  usd: number,
  limits: PolicyLimits = getPolicyLimits(),
  excludePaymentId?: string
): Promise<void> {
  const day = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM((intent->>'estimatedUsd')::numeric), 0) AS total
       FROM payments
      WHERE user_address = $1 AND created_at > now() - interval '24 hours'
        AND status NOT IN ('CREATED', 'CANCELLED', 'EXPIRED', 'FAILED')
        AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [userAddress.toLowerCase(), excludePaymentId ?? null]
  );
  if (Number(day.rows[0].total) + usd > limits.maxUsdPerDay) {
    throw new PolicyViolationError("DAILY_LIMIT_EXCEEDED", `This payment would exceed the 24-hour limit of $${limits.maxUsdPerDay}`);
  }
}

/** 本次對話中由 resolveIdentity 解析過的收款人（地址 → 解析方式） */
export type ResolvedRecipients = Map<string, { source: "ens" | "direct"; displayName: string }>;

export interface PolicyResult {
  /** 補上伺服器端欄位（解析方式、估值）後的 intent；之後鎖定與雜湊都以它為準 */
  intent: PaymentIntent;
  warnings: string[];
}

export async function evaluatePolicy(
  intent: PaymentIntent,
  ctx: { userAddress: string; resolvedRecipients: ResolvedRecipients },
  limits: PolicyLimits = getPolicyLimits()
): Promise<PolicyResult> {
  const warnings: string[] = [];
  const recipient = intent.recipient.address.toLowerCase();

  // 1. 收款人必須來自 resolveIdentity 的結果，不能是模型自己填的字串
  const resolved = ctx.resolvedRecipients.get(recipient);
  if (!resolved) {
    throw new PolicyViolationError(
      "RECIPIENT_NOT_RESOLVED",
      "Recipient was not resolved with resolveIdentity in this conversation"
    );
  }

  // 2. 不可寄到明顯錯誤或被封鎖的地址
  const tokenContracts = new Set(Object.values(USDT_ADDRESSES).map((a) => a.toLowerCase()));
  if (recipient === zeroAddress || tokenContracts.has(recipient)) {
    throw new PolicyViolationError("RECIPIENT_FORBIDDEN", "Recipient is the zero address or a token contract; funds would be lost");
  }
  if (limits.blockedAddresses.has(recipient)) {
    throw new PolicyViolationError("RECIPIENT_BLOCKED", "Recipient address is blocked");
  }
  if (recipient === ctx.userAddress.toLowerCase()) warnings.push("SELF_TRANSFER");

  // 3. 滑點上限
  if (intent.maxSlippageBps > limits.maxSlippageBps) {
    throw new PolicyViolationError("SLIPPAGE_TOO_HIGH", `Slippage ${intent.maxSlippageBps}bps exceeds the limit of ${limits.maxSlippageBps}bps`);
  }

  // 4. 金額上限（以 USD 計）：單筆與 24 小時累計
  const units = fromBaseUnits(intent.token, intent.amount);
  const usd = intent.token === "USDT" ? units : units * (await getNativeUsdPrice("ETH"));
  if (usd > limits.maxUsdPerPayment) {
    throw new PolicyViolationError("AMOUNT_TOO_HIGH", `Amount ~$${usd.toFixed(2)} exceeds the per-payment limit of $${limits.maxUsdPerPayment}`);
  }
  await checkDailyLimit(getPool(), ctx.userAddress, usd, limits);

  // 5. 首次收款人提醒（不阻擋，讓使用者在確認畫面看到）
  const seen = await getPool().query(
    `SELECT 1 FROM payments
      WHERE user_address = $1 AND status = 'COMPLETED' AND lower(intent->'recipient'->>'address') = $2
      LIMIT 1`,
    [ctx.userAddress.toLowerCase(), recipient]
  );
  if (seen.rowCount === 0) warnings.push("FIRST_TIME_RECIPIENT");

  return {
    intent: {
      ...intent,
      recipient: { address: intent.recipient.address, source: resolved.source, ensName: resolved.source === "ens" ? resolved.displayName : undefined },
      estimatedUsd: Math.round(usd * 100) / 100,
    },
    warnings,
  };
}

/** 從對話歷史找出 resolveIdentity 的結果，作為「可信的收款人」清單 */
export function collectResolvedRecipients(messages: unknown[]): ResolvedRecipients {
  const out: ResolvedRecipients = new Map();
  for (const m of messages) {
    const parts = (m as { parts?: unknown[] }).parts ?? [];
    for (const p of parts) {
      const fr = (p as { functionResponse?: { name?: string; response?: { result?: unknown } } }).functionResponse;
      if (fr?.name !== "resolveIdentity") continue;
      const r = fr.response?.result as { address?: string; displayName?: string; resolvedVia?: "ens" | "direct" } | undefined;
      if (r?.address && r.resolvedVia) {
        out.set(r.address.toLowerCase(), { source: r.resolvedVia, displayName: r.displayName ?? r.address });
      }
    }
  }
  return out;
}
