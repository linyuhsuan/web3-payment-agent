import { createHmac, timingSafeEqual } from "node:crypto";
import { getAuthConfig } from "../config";
import { canonicalJson } from "./hash";
import { paymentIntentSchema, type PaymentIntent } from "./intent";
import { AppError } from "../middleware/errors";

/**
 * 付款草稿簽章。
 * 草稿由 Agent 的 proposeIntent 產生，且已通過 schema 與 Policy。
 * 之後前端用草稿呼叫 POST /payments 建立支付單：若不簽章，後端就只能盲目相信前端送來的 intent，
 * 任何人都能直接 POST 一份沒經過 Policy 的 intent。簽章把「這份 intent 確實由後端核准過、屬於這個使用者、尚未過期」
 * 變成可驗證的事實。用 HMAC（JWT_SECRET）即可，不需要公開驗證。
 */
export const DRAFT_TTL_MS = 10 * 60 * 1000;

export interface PaymentDraft {
  intent: PaymentIntent;
  warnings: string[];
  /** 到期時間（毫秒時間戳） */
  exp: number;
}

function mac(user: string, draft: PaymentDraft): string {
  const payload = canonicalJson({ v: 1, user: user.toLowerCase(), intent: draft.intent, warnings: draft.warnings, exp: draft.exp });
  return createHmac("sha256", getAuthConfig().JWT_SECRET).update(payload).digest("hex");
}

export function signDraft(user: string, intent: PaymentIntent, warnings: string[]): { draft: PaymentDraft; signature: string } {
  const draft: PaymentDraft = { intent, warnings, exp: Date.now() + DRAFT_TTL_MS };
  return { draft, signature: mac(user, draft) };
}

/** 驗證簽章、使用者與到期，回傳可信的 intent；任何不符一律 400/401，不透露細節 */
export function verifyDraft(user: string, rawDraft: unknown, signature: unknown): PaymentDraft {
  if (typeof signature !== "string" || !/^[0-9a-f]{64}$/.test(signature)) {
    throw new AppError(400, "Invalid draft signature");
  }
  const d = rawDraft as Partial<PaymentDraft> | null;
  if (!d || typeof d.exp !== "number" || !Array.isArray(d.warnings)) {
    throw new AppError(400, "Malformed draft");
  }
  const parsed = paymentIntentSchema.safeParse(d.intent);
  if (!parsed.success) throw new AppError(400, "Malformed draft intent");

  const draft: PaymentDraft = { intent: parsed.data, warnings: d.warnings.map(String), exp: d.exp };
  const expected = Buffer.from(mac(user, draft), "hex");
  const given = Buffer.from(signature, "hex");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw new AppError(401, "Draft signature does not match");
  }
  if (Date.now() > draft.exp) throw new AppError(410, "Draft has expired; please ask the agent again");
  return draft;
}
