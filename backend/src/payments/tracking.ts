import {
  getSteps,
  lockPayment,
  transitionPayment,
  transitionStep,
  type Db,
  type Payment,
  type PaymentStep,
} from "./repository";
import { PaymentNotActiveError, type Actor, type PaymentStatus } from "./states";

/**
 * 交易追蹤共用的寫入邏輯，API（使用者回報）與 Watcher（查鏈）都走這裡。
 * 呼叫者必須已經在 withTransaction 裡，並且先呼叫過 lockPayment：
 * 所有同時動到支付單與步驟的寫入都是「先鎖支付單、再動步驟」。
 */

/**
 * 步驟送出上鏈（SIGNING / UNKNOWN → SUBMITTED）。
 * 第一個步驟送出時，支付單同時轉 PROCESSING：從這一刻起錢可能已經在移動，
 * 過期清理與取消都不能再碰這筆支付單。
 */
export async function submitStep(
  db: Db,
  payment: Payment,
  step: PaymentStep,
  input: { txHash: string; actor: Actor; detail?: unknown }
): Promise<{ payment: Payment; step: PaymentStep }> {
  if (payment.status !== "AWAITING_SIGNATURE" && payment.status !== "PROCESSING") {
    throw new PaymentNotActiveError(payment.id, payment.status);
  }
  const submitted = await transitionStep(db, {
    id: step.id,
    to: "SUBMITTED",
    expectedVersion: step.version,
    actor: input.actor,
    txHash: input.txHash,
    detail: input.detail,
  });
  let p = payment;
  if (p.status === "AWAITING_SIGNATURE") {
    p = await transitionPayment(db, {
      id: p.id,
      to: "PROCESSING",
      expectedVersion: p.version,
      actor: input.actor,
      detail: { firstTxHash: input.txHash.toLowerCase() },
    });
  }
  return { payment: p, step: submitted };
}

/**
 * 依步驟狀態決定支付單是否結束（在步驟狀態改變後呼叫）：
 * - 有步驟 REVERTED：前面已有步驟上鏈（例如 approve 成功、swap 失敗）→ PARTIALLY_COMPLETED，否則 FAILED
 * - 全部 FINALIZED → COMPLETED。只看 CONFIRMED 不夠：COMPLETED 是終態，之後若 reorg 就退不回去
 * 只處理 PROCESSING 的支付單；NEEDS_REVIEW 等人工處理，不自動改。
 */
export async function settlePayment(db: Db, payment: Payment, actor: Actor): Promise<Payment> {
  if (payment.status !== "PROCESSING") return payment;
  const steps = await getSteps(db, payment.id);

  let to: PaymentStatus | null = null;
  if (steps.some((s) => s.status === "REVERTED")) {
    const landed = steps.some((s) => s.status === "CONFIRMED" || s.status === "FINALIZED");
    to = landed ? "PARTIALLY_COMPLETED" : "FAILED";
  } else if (steps.length > 0 && steps.every((s) => s.status === "FINALIZED")) {
    to = "COMPLETED";
  }
  if (!to) return payment;

  return transitionPayment(db, {
    id: payment.id,
    to,
    expectedVersion: payment.version,
    actor,
    detail: { steps: steps.map((s) => ({ index: s.stepIndex, status: s.status, txHash: s.txHash })) },
  });
}

/** 方便呼叫者：鎖支付單 → 讀最新的步驟（鎖之後再讀，才是最新版本） */
export async function lockPaymentAndStep(
  db: Db,
  paymentId: string,
  stepId: string
): Promise<{ payment: Payment; step: PaymentStep | undefined }> {
  const payment = await lockPayment(db, paymentId);
  const step = (await getSteps(db, paymentId)).find((s) => s.id === stepId);
  return { payment, step };
}
