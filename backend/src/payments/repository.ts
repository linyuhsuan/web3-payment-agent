import type { Pool, PoolClient } from "pg";
import { hashObject } from "./hash";
import {
  IdempotencyConflictError,
  InvalidTransitionError,
  NotFoundError,
  PaymentNotActiveError,
  StaleStateError,
  StepOrderError,
  canTransitionPayment,
  canTransitionStep,
  type Actor,
  type PaymentStatus,
  type StepKind,
  type StepStatus,
} from "./states";

/**
 * 支付單與交易步驟的資料存取。
 * 所有寫入函式都要求呼叫者傳入 PoolClient 並自己包在 withTransaction 裡：
 * 「狀態轉移 + 稽核事件」必須在同一個資料庫交易內，不能只成功一半。
 */
export type Db = Pool | PoolClient;

export interface Payment {
  id: string;
  userAddress: string;
  idempotencyKey: string;
  requestHash: string;
  status: PaymentStatus;
  intent: unknown;
  intentHash: string | null;
  version: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface PaymentStep {
  id: string;
  paymentId: string;
  stepIndex: number;
  kind: StepKind;
  chainId: number;
  expectedFrom: string;
  expectedTo: string;
  expectedData: string;
  /** NUMERIC(78,0)，以字串傳遞避免精度遺失 */
  expectedValue: string;
  expectedNonce: string | null;
  txHash: string | null;
  status: StepStatus;
  confirmations: number;
  revertReason: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function toPayment(r: any): Payment {
  return {
    id: r.id,
    userAddress: r.user_address,
    idempotencyKey: r.idempotency_key,
    requestHash: r.request_hash,
    status: r.status,
    intent: r.intent,
    intentHash: r.intent_hash,
    version: r.version,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toStep(r: any): PaymentStep {
  return {
    id: r.id,
    paymentId: r.payment_id,
    stepIndex: r.step_index,
    kind: r.kind,
    chainId: r.chain_id,
    expectedFrom: r.expected_from,
    expectedTo: r.expected_to,
    expectedData: r.expected_data,
    expectedValue: r.expected_value,
    expectedNonce: r.expected_nonce,
    txHash: r.tx_hash,
    status: r.status,
    confirmations: r.confirmations,
    revertReason: r.revert_reason,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const lower = (s: string) => s.toLowerCase();

export async function appendEvent(
  db: Db,
  e: {
    paymentId: string;
    stepId?: string | null;
    from: string | null;
    to: string;
    actor: Actor;
    detail?: unknown;
  }
): Promise<void> {
  await db.query(
    `INSERT INTO payment_events (payment_id, step_id, from_status, to_status, actor, detail)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [e.paymentId, e.stepId ?? null, e.from, e.to, e.actor, e.detail === undefined ? null : JSON.stringify(e.detail)]
  );
}

/* ------------------------------ payments ------------------------------ */

export interface CreatePaymentInput {
  userAddress: string;
  idempotencyKey: string;
  intent: unknown;
  expiresAt: Date;
}

/**
 * 建立支付單，具備 idempotency：
 * 同一 (user, key) 重複呼叫只會有一筆；內容相同回傳既有那筆，內容不同則拒絕。
 * 併發時由唯一約束決定誰先寫入，輸的那方在 ON CONFLICT 後讀回贏家的資料列。
 */
export async function createPayment(
  db: Db,
  input: CreatePaymentInput
): Promise<{ payment: Payment; created: boolean }> {
  const userAddress = lower(input.userAddress);
  const requestHash = hashObject({ intent: input.intent });

  const inserted = await db.query(
    `INSERT INTO payments (user_address, idempotency_key, request_hash, status, intent, expires_at)
     VALUES ($1, $2, $3, 'CREATED', $4, $5)
     ON CONFLICT (user_address, idempotency_key) DO NOTHING
     RETURNING *`,
    [userAddress, input.idempotencyKey, requestHash, JSON.stringify(input.intent), input.expiresAt]
  );

  if (inserted.rowCount === 1) {
    const payment = toPayment(inserted.rows[0]);
    await appendEvent(db, { paymentId: payment.id, from: null, to: "CREATED", actor: "user" });
    return { payment, created: true };
  }

  const existing = await db.query(
    `SELECT * FROM payments WHERE user_address = $1 AND idempotency_key = $2`,
    [userAddress, input.idempotencyKey]
  );
  const payment = toPayment(existing.rows[0]);
  if (payment.requestHash !== requestHash) {
    throw new IdempotencyConflictError(input.idempotencyKey);
  }
  return { payment, created: false };
}

export async function getPayment(db: Db, id: string): Promise<Payment | null> {
  const r = await db.query(`SELECT * FROM payments WHERE id = $1`, [id]);
  return r.rowCount ? toPayment(r.rows[0]) : null;
}

export async function listPayments(
  db: Db,
  userAddress: string,
  limit = 20,
  before?: Date
): Promise<Payment[]> {
  const r = await db.query(
    `SELECT * FROM payments
      WHERE user_address = $1 AND ($3::timestamptz IS NULL OR created_at < $3)
      ORDER BY created_at DESC LIMIT $2`,
    [lower(userAddress), Math.min(Math.max(limit, 1), 100), before ?? null]
  );
  return r.rows.map(toPayment);
}

export interface TransitionPaymentInput {
  id: string;
  to: PaymentStatus;
  /** 呼叫者讀到資料時的版本號；與資料庫不符代表有人先改過（樂觀鎖） */
  expectedVersion: number;
  actor: Actor;
  detail?: unknown;
  /** 使用者確認時鎖定 intent；進入 CREATED / CANCELLED / EXPIRED 以外的狀態一定要有 */
  intentHash?: string;
}

export async function transitionPayment(db: Db, input: TransitionPaymentInput): Promise<Payment> {
  const current = await getPayment(db, input.id);
  if (!current) throw new NotFoundError("payment", input.id);
  if (current.version !== input.expectedVersion) throw new StaleStateError("payment", input.id);
  if (!canTransitionPayment(current.status, input.to)) {
    throw new InvalidTransitionError("payment", current.status, input.to);
  }

  // WHERE 同時比對 status 與 version：兩個併發呼叫讀到同一版本時，只有一個能更新成功
  const updated = await db.query(
    `UPDATE payments
        SET status = $1,
            version = version + 1,
            intent_hash = COALESCE($2, intent_hash),
            updated_at = now()
      WHERE id = $3 AND status = $4 AND version = $5
      RETURNING *`,
    [input.to, input.intentHash ?? null, input.id, current.status, input.expectedVersion]
  );
  if (updated.rowCount !== 1) throw new StaleStateError("payment", input.id);

  await appendEvent(db, {
    paymentId: input.id,
    from: current.status,
    to: input.to,
    actor: input.actor,
    detail: input.detail,
  });
  return toPayment(updated.rows[0]);
}

/* ------------------------------- steps -------------------------------- */

export interface NewStep {
  kind: StepKind;
  chainId: number;
  expectedFrom: string;
  expectedTo: string;
  expectedData: string;
  expectedValue: string;
}

/** 建立一個支付單的所有交易步驟（初始狀態 READY），step_index 依傳入順序從 0 開始 */
export async function addSteps(
  db: Db,
  paymentId: string,
  steps: NewStep[],
  startIndex = 0
): Promise<PaymentStep[]> {
  const out: PaymentStep[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const r = await db.query(
      `INSERT INTO payment_transactions
         (payment_id, step_index, kind, chain_id, expected_from, expected_to,
          expected_data, expected_value, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'READY')
       RETURNING *`,
      [
        paymentId,
        startIndex + i,
        s.kind,
        s.chainId,
        lower(s.expectedFrom),
        lower(s.expectedTo),
        s.expectedData,
        s.expectedValue,
      ]
    );
    const step = toStep(r.rows[0]);
    await appendEvent(db, { paymentId, stepId: step.id, from: null, to: "READY", actor: "system" });
    out.push(step);
  }
  return out;
}

export async function getSteps(db: Db, paymentId: string): Promise<PaymentStep[]> {
  const r = await db.query(
    `SELECT * FROM payment_transactions WHERE payment_id = $1 ORDER BY step_index`,
    [paymentId]
  );
  return r.rows.map(toStep);
}

export async function getStep(db: Db, id: string): Promise<PaymentStep | null> {
  const r = await db.query(`SELECT * FROM payment_transactions WHERE id = $1`, [id]);
  return r.rowCount ? toStep(r.rows[0]) : null;
}

export interface TransitionStepInput {
  id: string;
  to: StepStatus;
  expectedVersion: number;
  actor: Actor;
  detail?: unknown;
  txHash?: string;
  confirmations?: number;
  revertReason?: string;
  expectedNonce?: string;
}

export async function transitionStep(db: Db, input: TransitionStepInput): Promise<PaymentStep> {
  const current = await getStep(db, input.id);
  if (!current) throw new NotFoundError("step", input.id);
  if (current.version !== input.expectedVersion) throw new StaleStateError("step", input.id);
  if (!canTransitionStep(current.status, input.to)) {
    throw new InvalidTransitionError("step", current.status, input.to);
  }

  if (input.to === "SIGNING") {
    // 已取消、過期或結束的支付單，不能再要求使用者簽名
    // FOR SHARE：與取消支付單（FOR UPDATE）互斥。兩者同時發生時，其中一方會等另一方提交，
    // 之後再看到最新狀態，所以不會出現「支付單已取消、步驟卻在簽名中」。
    const pr = await db.query(`SELECT * FROM payments WHERE id = $1 FOR SHARE`, [current.paymentId]);
    if (pr.rowCount === 0) throw new NotFoundError("payment", current.paymentId);
    const p = toPayment(pr.rows[0]);
    if (p.status !== "AWAITING_SIGNATURE" && p.status !== "PROCESSING") {
      throw new PaymentNotActiveError(p.id, p.status);
    }
    // 步驟必須依序：前面的步驟都已上鏈成功（CONFIRMED 或 FINALIZED）才能開始這一步
    const blocking = await db.query(
      `SELECT 1 FROM payment_transactions
        WHERE payment_id = $1 AND step_index < $2
          AND status NOT IN ('CONFIRMED', 'FINALIZED')
        LIMIT 1`,
      [current.paymentId, current.stepIndex]
    );
    if (blocking.rowCount) throw new StepOrderError(current.stepIndex);
  }

  const updated = await db.query(
    `UPDATE payment_transactions
        SET status = $1,
            version = version + 1,
            tx_hash = COALESCE($2, tx_hash),
            confirmations = COALESCE($3, confirmations),
            revert_reason = COALESCE($4, revert_reason),
            expected_nonce = COALESCE($5, expected_nonce),
            updated_at = now()
      WHERE id = $6 AND status = $7 AND version = $8
      RETURNING *`,
    [
      input.to,
      input.txHash ? lower(input.txHash) : null,
      input.confirmations ?? null,
      input.revertReason ?? null,
      input.expectedNonce ?? null,
      input.id,
      current.status,
      input.expectedVersion,
    ]
  );
  if (updated.rowCount !== 1) throw new StaleStateError("step", input.id);

  await appendEvent(db, {
    paymentId: current.paymentId,
    stepId: current.id,
    from: current.status,
    to: input.to,
    actor: input.actor,
    detail: input.detail,
  });
  return toStep(updated.rows[0]);
}
