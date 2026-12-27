/**
 * 支付單與交易步驟的狀態與合法轉移（對應系統設計 §6）。
 * 這個檔案只有純資料與純函式，沒有 I/O，改規則只需要改這裡。
 */

export const PAYMENT_STATUSES = [
  "CREATED",
  "AWAITING_SIGNATURE",
  "PROCESSING",
  "COMPLETED",
  "CANCELLED",
  "EXPIRED",
  "FAILED",
  "PARTIALLY_COMPLETED",
  "NEEDS_REVIEW",
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const STEP_STATUSES = [
  "READY",
  "SIGNING",
  "SUBMITTED",
  "CONFIRMED",
  "FINALIZED",
  "REJECTED",
  "REVERTED",
  "REPLACED",
  "UNKNOWN",
] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const STEP_KINDS = ["CANCEL_APPROVAL", "APPROVE", "SWAP", "TRANSFER"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export type Actor = "user" | "watcher" | "system";

export const PAYMENT_TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  CREATED: ["AWAITING_SIGNATURE", "CANCELLED", "EXPIRED"],
  AWAITING_SIGNATURE: ["PROCESSING", "CANCELLED", "EXPIRED"],
  PROCESSING: ["COMPLETED", "PARTIALLY_COMPLETED", "FAILED", "NEEDS_REVIEW"],
  PARTIALLY_COMPLETED: ["PROCESSING"],
  NEEDS_REVIEW: ["PROCESSING", "FAILED"],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
  EXPIRED: [],
};

export const STEP_TRANSITIONS: Record<StepStatus, readonly StepStatus[]> = {
  READY: ["SIGNING"],
  SIGNING: ["SUBMITTED", "REJECTED", "UNKNOWN"],
  UNKNOWN: ["SUBMITTED", "READY"],
  SUBMITTED: ["CONFIRMED", "REVERTED", "REPLACED"],
  REPLACED: ["SUBMITTED", "REVERTED"],
  CONFIRMED: ["FINALIZED", "SUBMITTED"], // 退回 SUBMITTED 代表 reorg
  REJECTED: ["READY"],
  FINALIZED: [],
  REVERTED: [],
};

export const PAYMENT_TERMINAL: readonly PaymentStatus[] = ["COMPLETED", "FAILED", "CANCELLED", "EXPIRED"];
export const STEP_TERMINAL: readonly StepStatus[] = ["FINALIZED", "REVERTED"];

/**
 * 這些狀態下「簽名請求可能已經送到使用者錢包」，絕對不能再發新的簽名請求，
 * 否則同一筆付款可能被簽兩次。只有確認 nonce 未被使用後退回 READY 才能再簽。
 */
export const STEP_SIGNATURE_LOCKED: readonly StepStatus[] = ["SIGNING", "UNKNOWN", "SUBMITTED", "CONFIRMED"];

export function canTransitionPayment(from: PaymentStatus, to: PaymentStatus): boolean {
  return PAYMENT_TRANSITIONS[from].includes(to);
}

export function canTransitionStep(from: StepStatus, to: StepStatus): boolean {
  return STEP_TRANSITIONS[from].includes(to);
}

export class InvalidTransitionError extends Error {
  constructor(
    readonly entity: "payment" | "step",
    readonly from: string,
    readonly to: string
  ) {
    super(`Invalid ${entity} transition: ${from} -> ${to}`);
    this.name = "InvalidTransitionError";
  }
}

/** 樂觀鎖失敗：資料已被別人改過（狀態或版本號不符） */
export class StaleStateError extends Error {
  constructor(readonly entity: "payment" | "step", readonly id: string) {
    super(`Stale ${entity} state: ${id} was modified concurrently`);
    this.name = "StaleStateError";
  }
}

/** 同一個 idempotency key 搭配了不同的請求內容 */
export class IdempotencyConflictError extends Error {
  constructor(readonly key: string) {
    super(`Idempotency key "${key}" was already used with a different request`);
    this.name = "IdempotencyConflictError";
  }
}

/** 步驟必須依序執行：前一步未完成就不能開始下一步 */
export class StepOrderError extends Error {
  constructor(readonly stepIndex: number) {
    super(`Step ${stepIndex} cannot start before the previous steps are complete`);
    this.name = "StepOrderError";
  }
}

/** 支付單不在可簽名的狀態（已取消、過期、完成等），不能再對它的步驟發起簽名 */
export class PaymentNotActiveError extends Error {
  constructor(readonly paymentId: string, readonly status: string) {
    super(`Payment ${paymentId} is ${status}; its steps cannot be signed`);
    this.name = "PaymentNotActiveError";
  }
}

/** 支付單已過期（確認後的簽名期限已過），不能再開始簽名 */
export class PaymentExpiredError extends Error {
  constructor(readonly paymentId: string) {
    super(`Payment ${paymentId} has expired; please create a new one`);
    this.name = "PaymentExpiredError";
  }
}

export class NotFoundError extends Error {
  constructor(readonly entity: "payment" | "step", readonly id: string) {
    super(`${entity} not found: ${id}`);
    this.name = "NotFoundError";
  }
}

/** 依步驟狀態集合，推算支付單應該進入哪個狀態；沒有可推進的結論時回傳 null */
export function derivePaymentStatus(steps: readonly StepStatus[]): PaymentStatus | null {
  if (steps.length === 0) return null;
  if (steps.every((s) => s === "FINALIZED")) return "COMPLETED";
  if (steps.some((s) => s === "UNKNOWN")) return "NEEDS_REVIEW";
  // 已上鏈成功的步驟（CONFIRMED 也算：它已被執行，只是確認數還沒到 FINALIZED）
  const succeeded = steps.filter((s) => s === "FINALIZED" || s === "CONFIRMED").length;
  if (steps.some((s) => s === "REVERTED")) {
    // 第一步就失敗，什麼都沒發生；之後才失敗則資產停在中間狀態
    return succeeded === 0 ? "FAILED" : "PARTIALLY_COMPLETED";
  }
  return null;
}
