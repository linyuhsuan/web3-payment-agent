/**
 * 3a 交易狀態機驗證腳本（不是測試框架：直接跑，印出每項結果與關鍵計數）。
 * 需要 Postgres 在跑並已套用 migration：npm run db:up && npm run migrate:up
 * 執行：npm run verify:3a
 */
import "dotenv/config";
process.env.DATABASE_URL ??= "postgresql://payagent:payagent@localhost:5440/payagent";

import { randomBytes } from "node:crypto";
import { closePool, getPool, withTransaction } from "../../src/db/pool";
import {
  addSteps,
  createPayment,
  getSteps,
  transitionPayment,
  transitionStep,
} from "../../src/payments/repository";
import {
  IdempotencyConflictError,
  InvalidTransitionError,
  PaymentNotActiveError,
  StaleStateError,
  StepOrderError,
} from "../../src/payments/states";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

const rnd = () => "0x" + randomBytes(20).toString("hex");
const intent = (amount = "50") => ({ chain: "arbitrum", token: "USDT", amount, recipient: rnd() });
const inOneHour = () => new Date(Date.now() + 3600_000);

async function expectError(fn: () => Promise<unknown>, ctor: new (...a: never[]) => Error) {
  try {
    await fn();
    return false;
  } catch (e) {
    return e instanceof ctor;
  }
}

async function expectPgError(fn: () => Promise<unknown>, code: string) {
  try {
    await fn();
    return false;
  } catch (e) {
    return (e as { code?: string }).code === code;
  }
}

const fakeStep = (from: string, i: number) => ({
  kind: "TRANSFER" as const,
  chainId: 42161,
  expectedFrom: from,
  expectedTo: rnd(),
  expectedData: "0x",
  expectedValue: String(1000 + i),
});

async function main() {
  const user = rnd();

  // 1. 併發建立：50 個請求、同一個 idempotency key
  const key = "idem-" + randomBytes(6).toString("hex");
  const sameIntent = intent();
  const N = 50;
  const results = await Promise.all(
    Array.from({ length: N }, () =>
      withTransaction((c) =>
        createPayment(c, { userAddress: user, idempotencyKey: key, intent: sameIntent, expiresAt: inOneHour() })
      )
    )
  );
  const ids = new Set(results.map((r) => r.payment.id));
  const createdCount = results.filter((r) => r.created).length;
  const rows = await getPool().query("SELECT count(*)::int AS n FROM payments WHERE user_address = $1", [user]);
  check(`${N} 個併發請求同 key 只建立 1 筆`, createdCount === 1 && ids.size === 1 && rows.rows[0].n === 1,
    `created=${createdCount} distinctIds=${ids.size} dbRows=${rows.rows[0].n}`);

  // 2. 同 key 不同內容要拒絕
  check("同 key 不同內容 → IdempotencyConflictError",
    await expectError(() => withTransaction((c) =>
      createPayment(c, { userAddress: user, idempotencyKey: key, intent: intent("999"), expiresAt: inOneHour() })), IdempotencyConflictError));

  // 3. 不同使用者同 key 互不影響
  const other = await withTransaction((c) =>
    createPayment(c, { userAddress: rnd(), idempotencyKey: key, intent: sameIntent, expiresAt: inOneHour() }));
  check("不同使用者可用相同 key", other.created && other.payment.id !== results[0].payment.id);

  // 4. 狀態轉移
  let p = results[0].payment;
  check("初始狀態 CREATED、version 0", p.status === "CREATED" && p.version === 0);

  check("非法轉移 CREATED → COMPLETED 被拒",
    await expectError(() => withTransaction((c) =>
      transitionPayment(c, { id: p.id, to: "COMPLETED", expectedVersion: 0, actor: "system" })), InvalidTransitionError));

  check("進入 AWAITING_SIGNATURE 沒有 intent_hash → 資料庫 CHECK 擋下 (23514)",
    await expectPgError(() => withTransaction((c) =>
      transitionPayment(c, { id: p.id, to: "AWAITING_SIGNATURE", expectedVersion: 0, actor: "user" })), "23514"));

  p = await withTransaction((c) =>
    transitionPayment(c, { id: p.id, to: "AWAITING_SIGNATURE", expectedVersion: 0, actor: "user", intentHash: "hash-" + p.id }));
  check("確認並鎖定 intent_hash，version 遞增為 1", p.status === "AWAITING_SIGNATURE" && p.version === 1 && !!p.intentHash);

  // 5. 樂觀鎖：20 個併發轉移，都以 version=1 為準
  const M = 20;
  const race = await Promise.allSettled(
    Array.from({ length: M }, () =>
      withTransaction((c) => transitionPayment(c, { id: p.id, to: "PROCESSING", expectedVersion: 1, actor: "user" }))
    )
  );
  const ok = race.filter((r) => r.status === "fulfilled").length;
  const stale = race.filter((r) => r.status === "rejected" && r.reason instanceof StaleStateError).length;
  check(`${M} 個併發轉移同版本號只有 1 個成功`, ok === 1 && stale === M - 1, `success=${ok} stale=${stale}`);

  // 6. 交易步驟
  const from = rnd();
  const [s0, s1] = await withTransaction((c) => addSteps(c, p.id, [fakeStep(from, 0), fakeStep(from, 1)]));
  check("建立 2 個步驟，初始 READY", s0.status === "READY" && s1.status === "READY" && s1.stepIndex === 1);

  check("前一步未完成，不能開始第二步 → StepOrderError",
    await expectError(() => withTransaction((c) =>
      transitionStep(c, { id: s1.id, to: "SIGNING", expectedVersion: 0, actor: "user" })), StepOrderError));

  const s0Signing = await withTransaction((c) =>
    transitionStep(c, { id: s0.id, to: "SIGNING", expectedVersion: 0, actor: "user", expectedNonce: "7" }));
  check("第一步 READY → SIGNING，記下預期 nonce", s0Signing.status === "SIGNING" && s0Signing.expectedNonce === "7");

  check("SIGNING 中不可再次要求簽名（防重複簽名）→ InvalidTransitionError",
    await expectError(() => withTransaction((c) =>
      transitionStep(c, { id: s0.id, to: "SIGNING", expectedVersion: 1, actor: "user" })), InvalidTransitionError));

  check("SUBMITTED 沒有 tx_hash → 資料庫 CHECK 擋下 (23514)",
    await expectPgError(() => withTransaction((c) =>
      transitionStep(c, { id: s0.id, to: "SUBMITTED", expectedVersion: 1, actor: "user" })), "23514"));

  const hash = "0x" + randomBytes(32).toString("hex");
  let cur = await withTransaction((c) =>
    transitionStep(c, { id: s0.id, to: "SUBMITTED", expectedVersion: 1, actor: "user", txHash: hash }));
  check("回報 txHash 後 SUBMITTED", cur.status === "SUBMITTED" && cur.txHash === hash);

  check("SUBMITTED 中不可再要求簽名 → InvalidTransitionError",
    await expectError(() => withTransaction((c) =>
      transitionStep(c, { id: s0.id, to: "SIGNING", expectedVersion: 2, actor: "user" })), InvalidTransitionError));

  check("第二步仍被擋（第一步只有 SUBMITTED）→ StepOrderError",
    await expectError(() => withTransaction((c) =>
      transitionStep(c, { id: s1.id, to: "SIGNING", expectedVersion: 0, actor: "user" })), StepOrderError));

  cur = await withTransaction((c) =>
    transitionStep(c, { id: s0.id, to: "CONFIRMED", expectedVersion: 2, actor: "watcher", confirmations: 1 }));
  const s1Signing = await withTransaction((c) =>
    transitionStep(c, { id: s1.id, to: "SIGNING", expectedVersion: 0, actor: "user" }));
  check("第一步 CONFIRMED 後，第二步可以開始簽名", cur.status === "CONFIRMED" && s1Signing.status === "SIGNING");

  check("同一條鏈同一個 txHash 不能被兩個步驟使用 (23505)",
    await expectPgError(() => withTransaction((c) =>
      transitionStep(c, { id: s1.id, to: "SUBMITTED", expectedVersion: 1, actor: "user", txHash: hash })), "23505"));

  // 7. 已取消的支付單不能簽名
  const cancelled = await withTransaction(async (c) => {
    const { payment } = await createPayment(c, { userAddress: rnd(), idempotencyKey: "cancel-" + randomBytes(5).toString("hex"), intent: intent(), expiresAt: inOneHour() });
    const [step] = await addSteps(c, payment.id, [fakeStep(from, 9)]);
    await transitionPayment(c, { id: payment.id, to: "CANCELLED", expectedVersion: 0, actor: "user" });
    return step;
  });
  check("已取消的支付單，步驟不能要求簽名 → PaymentNotActiveError",
    await expectError(() => withTransaction((c) =>
      transitionStep(c, { id: cancelled.id, to: "SIGNING", expectedVersion: 0, actor: "user" })), PaymentNotActiveError));

  // 8. 稽核紀錄只新增
  const events = await getPool().query("SELECT id, to_status FROM payment_events WHERE payment_id = $1 ORDER BY id", [p.id]);
  check("稽核事件已寫入", events.rowCount! >= 8, `events=${events.rowCount}`);
  check("payment_events 不可 UPDATE",
    await expectPgError(() => getPool().query("UPDATE payment_events SET actor = 'user' WHERE id = $1", [events.rows[0].id]), "P0001"));
  check("payment_events 不可 DELETE",
    await expectPgError(() => getPool().query("DELETE FROM payment_events WHERE id = $1", [events.rows[0].id]), "P0001"));

  const steps = await getSteps(getPool(), p.id);
  check("步驟依 step_index 排序讀回", steps.map((s) => s.stepIndex).join(",") === "0,1");
}

main()
  .catch((e) => {
    console.error("腳本本身出錯：", e);
    failures++;
  })
  .finally(async () => {
    await closePool();
    console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
    process.exit(failures === 0 ? 0 : 1);
  });
