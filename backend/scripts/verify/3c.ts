/**
 * 3c 失敗恢復驗證腳本（故障注入）：取消、DB timeout、過期、提議 idempotency、重試、對帳單結案、完成後對帳。
 * 需要 Postgres 在跑並已套用 migration：npm run db:up && npm run migrate:up
 * 執行：npm run verify:3c
 */
import "dotenv/config";
process.env.DATABASE_URL ??= "postgresql://payagent:payagent@localhost:5440/payagent";
// 把上限調小，故障能在一秒內重現
process.env.DB_LOCK_TIMEOUT_MS = "500";
process.env.DB_IDLE_TX_TIMEOUT_MS = "800";

import { randomBytes, randomUUID } from "node:crypto";
import { encodeAbiParameters, pad, parseAbiItem, toEventSelector } from "viem";
import { closePool, getPool, withTransaction } from "../../src/db/pool";
import {
  addSteps,
  createPayment,
  getPayment,
  getStep,
  lockPayment,
  openReconciliationIssue,
  transitionPayment,
  transitionStep,
  type PaymentStep,
} from "../../src/payments/repository";
import { cancelPayment } from "../../src/payments/orchestrator";
import { proposeIntent } from "../../src/payments/propose";
import { autoResolveIssues, expireStalePayments, reconcileCompletedPayments, verifySettlement } from "../../src/payments/maintenance";
import { PaymentExpiredError } from "../../src/payments/states";
import { parseRetryAfter, withRetry } from "../../src/lib/retry";
import { USDT_ADDRESSES } from "../../src/web3/constants";
import type { ChainReader, ChainReceipt } from "../../src/watcher/chain";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

const CHAIN = 42161;
const hex = (n: number) => randomBytes(n).toString("hex");
const rnd = () => "0x" + hex(20);
const rndHash = () => "0x" + hex(32);
const USDT = USDT_ADDRESSES.arbitrum.toLowerCase();

async function rejects(fn: () => Promise<unknown>, test: (e: unknown) => boolean) {
  try {
    await fn();
    return false;
  } catch (e) {
    return test(e);
  }
}

/** 建立已確認（AWAITING_SIGNATURE）的支付單與 n 個步驟；expiresInMs 可以是負的（已過期） */
async function setup(opts: { steps?: number; expiresInMs?: number; amount?: string; token?: "USDT" | "ETH"; recipient?: string } = {}) {
  const user = rnd();
  const recipient = opts.recipient ?? rnd();
  const intent = {
    chain: "arbitrum",
    token: opts.token ?? "USDT",
    amount: opts.amount ?? "10000000",
    recipient: { address: recipient, source: "direct" },
    route: "DIRECT",
    maxSlippageBps: 0,
  };
  const { payment } = await withTransaction((c) =>
    createPayment(c, { userAddress: user, idempotencyKey: "3c-" + hex(6), intent, expiresAt: new Date(Date.now() + (opts.expiresInMs ?? 3600_000)) })
  );
  const p = await withTransaction((c) =>
    transitionPayment(c, { id: payment.id, to: "AWAITING_SIGNATURE", expectedVersion: 0, actor: "user", intentHash: "h-" + payment.id })
  );
  const steps = await withTransaction((c) =>
    addSteps(
      c,
      p.id,
      Array.from({ length: opts.steps ?? 1 }, () => ({
        kind: "TRANSFER" as const,
        chainId: CHAIN,
        expectedFrom: user,
        expectedTo: USDT,
        expectedData: "0xa9059cbb" + hex(64),
        expectedValue: "0",
      }))
    )
  );
  return { user, recipient, payment: p, steps };
}

const step = async (s: PaymentStep) => (await getStep(getPool(), s.id))!;
const status = async (id: string) => (await getPayment(getPool(), id))!.status;
const to = (s: PaymentStep, target: PaymentStep["status"], extra: Record<string, unknown> = {}) =>
  withTransaction((c) => transitionStep(c, { id: s.id, to: target, expectedVersion: s.version, actor: "user", ...extra }));

/** 把步驟一路推到 FINALIZED、支付單到 COMPLETED（模擬 Watcher 完成） */
async function complete(s: PaymentStep, paymentId: string, blockHash: string, txHash = rndHash()) {
  let cur = await to(s, "SIGNING", { expectedNonce: "0" });
  cur = await to(cur, "SUBMITTED", { txHash });
  const p = (await getPayment(getPool(), paymentId))!;
  await withTransaction((c) => transitionPayment(c, { id: p.id, to: "PROCESSING", expectedVersion: p.version, actor: "user" }));
  cur = await to(cur, "CONFIRMED", { blockNumber: "100", blockHash, confirmations: 1 });
  cur = await to(cur, "FINALIZED");
  const p2 = (await getPayment(getPool(), paymentId))!;
  await withTransaction((c) => transitionPayment(c, { id: p2.id, to: "COMPLETED", expectedVersion: p2.version, actor: "watcher" }));
  return cur;
}

const TRANSFER = toEventSelector(parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)"));
const transferLog = (from: string, to: string, value: bigint) => ({
  address: USDT,
  topics: [TRANSFER, pad(from as `0x${string}`), pad(to as `0x${string}`)],
  data: encodeAbiParameters([{ type: "uint256" }], [value]),
});

function fakeChain(receipts: Record<string, ChainReceipt>, balances: Record<string, bigint> = {}): ChainReader {
  return {
    getReceipt: async (_c, h) => receipts[h] ?? null,
    getTransaction: async () => null,
    getTransactionCount: async () => 0,
    getBlockNumber: async () => 200n,
    getFinalizedBlockNumber: async () => 150n,
    getBlockTransactions: async () => [],
    getBalance: async (_c, a, b) => balances[`${a.toLowerCase()}@${b}`] ?? 0n,
  };
}

async function main() {
  /* 1. 取消 */
  {
    const { user, payment, steps } = await setup();
    let s = await to(steps[0], "SIGNING", { expectedNonce: "0" });
    s = await to(s, "REJECTED");
    const view = await cancelPayment(user, payment.id);
    check("使用者在錢包拒簽後可以取消付款（REJECTED → 付款 CANCELLED）", view.payment.status === "CANCELLED");

    const b = await setup();
    let sb = await to(b.steps[0], "SIGNING", { expectedNonce: "0" });
    sb = await to(sb, "SUBMITTED", { txHash: rndHash() });
    check(
      "已經送出的付款不能取消 → 409",
      await rejects(() => cancelPayment(b.user, b.payment.id), (e) => (e as { statusCode?: number }).statusCode === 409)
    );
  }

  /* 2. DB timeout */
  {
    const { payment } = await setup();
    const holder = await getPool().connect();
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM payments WHERE id = $1 FOR UPDATE", [payment.id]);
    const t0 = Date.now();
    const timedOut = await rejects(
      () => withTransaction((c) => lockPayment(c, payment.id)),
      (e) => (e as { code?: string }).code === "55P03"
    );
    const waited = Date.now() - t0;
    await holder.query("ROLLBACK");
    holder.release();
    check("另一個 transaction 卡住鎖時，等鎖超過 lock_timeout 就放棄（55P03 → 503）", timedOut && waited < 2000, `waited=${waited}ms`);

    const idleKilled = await rejects(
      () =>
        withTransaction(async (c) => {
          await new Promise((r) => setTimeout(r, 1500)); // BEGIN 之後閒置太久（模擬忘了 COMMIT）
          await c.query("SELECT 1");
        }),
      () => true
    );
    check("BEGIN 後閒置超過 idle_in_transaction_session_timeout → 連線被斷開、鎖被釋放", idleKilled);
    const ok = await withTransaction((c) => lockPayment(c, payment.id));
    check("之後同一筆付款可以正常上鎖（連線池沒有被拖垮）", ok.id === payment.id);

    // 連線在 transaction 進行中被殺掉（模擬網路中斷、DB 重啟）：以前會讓整個 process 崩潰
    const victim = await setup();
    const before = (await getPayment(getPool(), victim.payment.id))!.expiresAt.getTime();
    let killed = false;
    const killedTx = await rejects(
      () =>
        withTransaction(async (c) => {
          const pid = (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
          await c.query("UPDATE payments SET expires_at = now() + interval '7 days' WHERE id = $1", [victim.payment.id]);
          await getPool().query("SELECT pg_terminate_backend($1)", [pid]); // 從另一條連線殺掉這條
          killed = true;
          await c.query("SELECT 1");
        }),
      () => true
    );
    check("transaction 進行中連線被殺掉 → withTransaction 以錯誤結束，process 沒有崩潰", killed && killedTx);
    const after = (await getPayment(getPool(), victim.payment.id))!.expiresAt.getTime();
    check("被殺掉的 transaction 寫入的資料沒有生效", after === before);
    let healthy = 0;
    for (let i = 0; i < 20; i++) {
      await withTransaction((c) => c.query("SELECT 1"));
      healthy++;
    }
    check("之後連續 20 次 transaction 都成功（壞掉的連線沒有被借出）", healthy === 20);

    const total = getPool().totalCount;
    const ownError = await rejects(
      () =>
        withTransaction(async (c) => {
          await c.query("UPDATE payments SET expires_at = now() + interval '7 days' WHERE id = $1", [victim.payment.id]);
          throw new Error("business rule failed");
        }),
      (e) => (e as Error).message === "business rule failed"
    );
    const unchanged = (await getPayment(getPool(), victim.payment.id))!.expiresAt.getTime() === before;
    check(
      "程式自己丟錯時照常 ROLLBACK、拿到原本的錯誤，連線放回池子重用（沒有被銷毀）",
      ownError && unchanged && getPool().totalCount === total,
      `pool total ${total} → ${getPool().totalCount}`
    );
  }

  /* 3. 過期 */
  {
    const expired = await setup({ expiresInMs: -60_000 });
    check(
      "已過期且還沒送出的付款不能開始簽名 → PaymentExpiredError（410）",
      await rejects(() => to(expired.steps[0], "SIGNING", { expectedNonce: "0" }), (e) => e instanceof PaymentExpiredError)
    );

    const multi = await setup({ steps: 2 });
    let s0 = await to(multi.steps[0], "SIGNING", { expectedNonce: "0" });
    s0 = await to(s0, "SUBMITTED", { txHash: rndHash() });
    const mp = (await getPayment(getPool(), multi.payment.id))!;
    await withTransaction((c) => transitionPayment(c, { id: mp.id, to: "PROCESSING", expectedVersion: mp.version, actor: "user" }));
    s0 = await to(s0, "CONFIRMED", { blockNumber: "1", blockHash: rndHash(), confirmations: 1 });
    await getPool().query("UPDATE payments SET expires_at = now() - interval '1 hour' WHERE id = $1", [multi.payment.id]);
    const s1 = await to(multi.steps[1], "SIGNING", { expectedNonce: "1" });
    check("已經 PROCESSING（錢在移動）的付款，過了期限仍可以簽下一步", s1.status === "SIGNING");

    const ready = await setup({ expiresInMs: -60_000 });
    const signing = await setup();
    await to(signing.steps[0], "SIGNING", { expectedNonce: "0" });
    await getPool().query("UPDATE payments SET expires_at = now() - interval '1 minute' WHERE id = $1", [signing.payment.id]);
    const fresh = await setup();
    const { payment: created } = await withTransaction((c) =>
      createPayment(c, { userAddress: rnd(), idempotencyKey: "3c-" + hex(6), intent: { x: 1 }, expiresAt: new Date(Date.now() - 1000) })
    );

    const runs = await Promise.all([expireStalePayments(1000), expireStalePayments(1000)]);
    const ev = await getPool().query(
      "SELECT count(*)::int AS n FROM payment_events WHERE payment_id = $1 AND to_status = 'EXPIRED'",
      [ready.payment.id]
    );
    check("逾時、步驟都還是 READY → EXPIRED", (await status(ready.payment.id)) === "EXPIRED");
    check("逾時但沒有步驟的 CREATED 提議 → EXPIRED", (await status(created.id)) === "EXPIRED");
    check("逾時但有步驟在 SIGNING（簽名可能還會送出）→ 不過期", (await status(signing.payment.id)) === "AWAITING_SIGNATURE");
    check("還沒到期的付款不受影響", (await status(fresh.payment.id)) === "AWAITING_SIGNATURE");
    check("已經 PROCESSING 的付款就算過了期限也不會過期", (await status(multi.payment.id)) === "PROCESSING");
    check("兩個 Watcher 同時跑過期清理，同一筆只轉一次 EXPIRED", ev.rows[0].n === 1, `runs=${runs} events=${ev.rows[0].n}`);
  }

  /* 4. 提議的 idempotency key */
  {
    const user = rnd();
    const alice = rnd();
    const bob = rnd();
    const chat = [alice, bob].map((a) => ({
      role: "user",
      parts: [{ functionResponse: { name: "resolveIdentity", response: { result: { address: a, displayName: a, resolvedVia: "direct" } } } }],
    }));
    const ctx = (messageId?: string) => ({ userAddress: user, messages: chat, messageId });
    const payAlice = { chain: "arbitrum" as const, token: "USDT" as const, amount: 10, recipient: alice as `0x${string}`, route: "DIRECT" as const };
    const msg1 = randomUUID();

    const first = await proposeIntent(payAlice, ctx(msg1));
    const retry = await proposeIntent(payAlice, ctx(msg1));
    check("同一則訊息、同樣內容再提議一次 → 回傳同一筆，標記 alreadyProposed", retry.paymentId === first.paymentId && retry.alreadyProposed && !first.alreadyProposed);
    const bobs = await proposeIntent({ ...payAlice, recipient: bob as `0x${string}`, amount: 5 }, ctx(msg1));
    check("同一則訊息裡付給另一個人 → 另一筆", bobs.paymentId !== first.paymentId && !bobs.alreadyProposed);
    const nextMonth = await proposeIntent(payAlice, ctx(randomUUID()));
    check("下一則訊息再付一次同樣的內容 → 新的一筆（使用者真的可能要付兩次）", nextMonth.paymentId !== first.paymentId);

    const msg2 = randomUUID();
    const burst = await Promise.all(Array.from({ length: 10 }, () => proposeIntent(payAlice, ctx(msg2))));
    const ids = new Set(burst.map((r) => r.paymentId));
    check("同一則訊息併發提議 10 次 → 只有 1 筆付款", ids.size === 1, `distinct=${ids.size}`);

    const noId = await Promise.all([proposeIntent(payAlice, ctx()), proposeIntent(payAlice, ctx())]);
    check("沒有 messageId 時維持舊行為（每次都是新的一筆）", noId[0].paymentId !== noId[1].paymentId);
  }

  /* 5. 重試 */
  {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const ok = await withRetry(
      async () => {
        calls++;
        if (calls < 3) throw Object.assign(new Error("busy"), { status: 429 });
        return "ok";
      },
      { sleep }
    );
    check("429 兩次後成功 → 共呼叫 3 次", ok === "ok" && calls === 3);

    calls = 0;
    const bad = await rejects(
      () => withRetry(async () => { calls++; throw Object.assign(new Error("bad"), { status: 400 }); }, { sleep }),
      () => true
    );
    check("400（請求本身有錯）不重試，只呼叫 1 次", bad && calls === 1);

    calls = 0;
    sleeps.length = 0;
    await rejects(() => withRetry(async () => { calls++; throw new TypeError("fetch failed"); }, { sleep, retries: 3 }), () => true);
    check("網路錯誤重試到上限後放棄（1 + 3 次）", calls === 4 && sleeps.length === 3);

    sleeps.length = 0;
    await withRetry(
      async (attempt) => {
        if (attempt === 0) throw Object.assign(new Error("slow down"), { status: 503, retryAfterMs: parseRetryAfter("2") });
        return 1;
      },
      { sleep }
    );
    check("伺服器給了 Retry-After: 2 → 等 2000ms", sleeps[0] === 2000, `slept=${sleeps[0]}`);
    check("Retry-After 也可以是 HTTP 日期", (parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) ?? 0) > 3000);
  }

  /* 6. 對帳單 */
  {
    const { payment, steps } = await setup();
    let s = await to(steps[0], "SIGNING", { expectedNonce: "0" });
    const hash = rndHash();
    s = await to(s, "SUBMITTED", { txHash: hash });
    await withTransaction((c) => openReconciliationIssue(c, { paymentId: payment.id, kind: "STUCK", detail: { stepId: s.id, txHash: hash } }));
    await autoResolveIssues();
    const open1 = await getPool().query("SELECT resolved_at FROM reconciliation_issues WHERE payment_id = $1 AND kind = 'STUCK'", [payment.id]);
    check("交易還在 SUBMITTED → STUCK 對帳單維持開啟", open1.rows[0].resolved_at === null);

    await to(s, "CONFIRMED", { blockNumber: "1", blockHash: rndHash(), confirmations: 1 });
    await autoResolveIssues();
    const done = await getPool().query(
      "SELECT resolved_at, resolved_by, resolution FROM reconciliation_issues WHERE payment_id = $1 AND kind = 'STUCK'",
      [payment.id]
    );
    check(
      "交易後來上鏈了 → STUCK 自動結案，記下 system 與原因",
      done.rows[0].resolved_at !== null && done.rows[0].resolved_by === "system" && done.rows[0].resolution === "transaction is no longer pending"
    );
    await withTransaction((c) => openReconciliationIssue(c, { paymentId: payment.id, kind: "STUCK", detail: { stepId: s.id, txHash: hash } }));
    const count = await getPool().query("SELECT count(*)::int AS n FROM reconciliation_issues WHERE payment_id = $1 AND kind = 'STUCK'", [payment.id]);
    check("結案之後同樣的問題再發生 → 開新的一張（去重只針對未結案的）", count.rows[0].n === 2);

    check(
      "對帳單種類寫錯字 → 資料庫 CHECK 擋下",
      await rejects(
        () => getPool().query("INSERT INTO reconciliation_issues (payment_id, kind, detail) VALUES ($1, 'STUK', '{}')", [payment.id]),
        (e) => (e as { code?: string }).code === "23514"
      )
    );
    check(
      "只填結案時間、沒填誰處理與處理結果 → 資料庫 CHECK 擋下",
      await rejects(
        () =>
          getPool().query("INSERT INTO reconciliation_issues (payment_id, kind, detail, resolved_at) VALUES ($1, 'TX_MISMATCH', '{}', now())", [
            payment.id,
          ]),
        (e) => (e as { code?: string }).code === "23514"
      )
    );
  }

  /* 7. 完成後對帳 */
  {
    const good = await setup();
    const blockHash = rndHash();
    const goodStep = await complete(good.steps[0], good.payment.id, blockHash);
    const okChain = fakeChain({
      [goodStep.txHash!]: { status: "success", blockNumber: 100n, blockHash, logs: [transferLog(good.user, good.recipient, 10_000_000n)] },
    });
    const okResult = await verifySettlement((await getPayment(getPool(), good.payment.id))!, [await step(goodStep)], okChain);
    check("USDT 直接轉帳：Transfer 事件顯示收款人剛好收到 10 USDT → 對得上", okResult.ok);

    const short = fakeChain({
      [goodStep.txHash!]: { status: "success", blockNumber: 100n, blockHash, logs: [transferLog(good.user, good.recipient, 9_000_000n)] },
    });
    const shortResult = await verifySettlement((await getPayment(getPool(), good.payment.id))!, [await step(goodStep)], short);
    check("收款人只收到 9 USDT → AMOUNT_NOT_RECEIVED", !shortResult.ok && shortResult.reason === "AMOUNT_NOT_RECEIVED");

    const moved = fakeChain({ [goodStep.txHash!]: { status: "success", blockNumber: 101n, blockHash: rndHash(), logs: [] } });
    const movedResult = await verifySettlement((await getPayment(getPool(), good.payment.id))!, [await step(goodStep)], moved);
    check("receipt 的區塊和紀錄不同（完成後才 reorg）→ RECEIPT_CHANGED", !movedResult.ok && movedResult.reason === "RECEIPT_CHANGED");

    const eth = await setup({ token: "ETH", amount: "1000000000000000" });
    const ethHash = rndHash();
    const ethStep = await complete(eth.steps[0], eth.payment.id, ethHash);
    const ethChain = fakeChain(
      { [ethStep.txHash!]: { status: "success", blockNumber: 100n, blockHash: ethHash, logs: [] } },
      { [`${eth.recipient}@100`]: 5_000_000_000_000_000n, [`${eth.recipient}@99`]: 4_000_000_000_000_000n }
    );
    const ethResult = await verifySettlement((await getPayment(getPool(), eth.payment.id))!, [await step(ethStep)], ethChain);
    check("收 ETH：收款人在該區塊前後的餘額差 ≥ 金額 → 對得上", ethResult.ok);

    const run = await reconcileCompletedPayments(short, { paymentIds: [good.payment.id] });
    const again = await reconcileCompletedPayments(short, { paymentIds: [good.payment.id] });
    const issues = await getPool().query(
      "SELECT count(*)::int AS n FROM reconciliation_issues WHERE payment_id = $1 AND kind = 'SETTLEMENT_MISMATCH'",
      [good.payment.id]
    );
    check(
      "對不上 → 開 SETTLEMENT_MISMATCH、記下 reconciled_at；再跑一次不會重複檢查",
      run.mismatched === 1 && again.mismatched === 0 && issues.rows[0].n === 1
    );
    check("COMPLETED 是終態：對帳不符不會改付款狀態", (await status(good.payment.id)) === "COMPLETED");
  }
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
