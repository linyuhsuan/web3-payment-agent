/**
 * 3b 交易追蹤驗證腳本：回報 txHash、支付單轉 PROCESSING、同錢包一次一筆簽名、
 * Watcher 的 lease 認領，以及 Watcher 對各種鏈上結果的處理。
 * 鏈上部分用假的 ChainReader（不打真的 RPC），每一種情境都能精準重現。
 * 需要 Postgres 在跑並已套用 migration：npm run db:up && npm run migrate:up
 * 執行：npm run verify:3b
 */
import "dotenv/config";
process.env.DATABASE_URL ??= "postgresql://payagent:payagent@localhost:5440/payagent";

import { randomBytes } from "node:crypto";
import { closePool, getPool, withTransaction } from "../../src/db/pool";
import {
  addSteps,
  claimSteps,
  createPayment,
  getPayment,
  getStep,
  transitionPayment,
  transitionStep,
  type PaymentStep,
} from "../../src/payments/repository";
import { reportSubmitted } from "../../src/payments/orchestrator";
import { findTxByNonce, processStep, DEFAULT_WATCHER_CONFIG } from "../../src/watcher/process";
import type { ChainReader, ChainReceipt, ChainTx } from "../../src/watcher/chain";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

const CHAIN = 42161;
const hex = (n: number) => randomBytes(n).toString("hex");
const rnd = () => "0x" + hex(20);
const rndHash = () => "0x" + hex(32);
const inOneHour = () => new Date(Date.now() + 3600_000);
const MIN = 60_000;

/* ----------------------------- 假的鏈 ----------------------------- */

interface FakeTx extends ChainTx {
  block?: bigint;
  status?: "success" | "reverted";
  blockHash?: string;
}

class FakeChain implements ChainReader {
  head = 10_000n;
  finalized = 9_000n;
  txs = new Map<string, FakeTx>();
  baseNonce = new Map<string, number>();
  countCalls = 0;

  mine(tx: ChainTx, block: bigint, status: "success" | "reverted" = "success") {
    this.txs.set(tx.hash, { ...tx, block, status, blockHash: rndHash() });
  }
  addPending(tx: ChainTx) {
    this.txs.set(tx.hash, { ...tx });
  }
  async getReceipt(_c: number, hash: string): Promise<ChainReceipt | null> {
    const t = this.txs.get(hash);
    if (!t || t.block === undefined) return null;
    return { status: t.status!, blockNumber: t.block, blockHash: t.blockHash! };
  }
  async getTransaction(_c: number, hash: string) {
    return this.txs.get(hash) ?? null;
  }
  async getTransactionCount(_c: number, address: string, at: "latest" | "pending" | bigint) {
    this.countCalls++;
    const addr = address.toLowerCase();
    let count = this.baseNonce.get(addr) ?? 0;
    for (const t of this.txs.values()) {
      if (t.from.toLowerCase() !== addr) continue;
      const counted =
        t.block === undefined ? at === "pending" : at === "latest" || at === "pending" || t.block <= at;
      if (counted) count = Math.max(count, t.nonce + 1);
    }
    return count;
  }
  async getBlockNumber() {
    return this.head;
  }
  async getFinalizedBlockNumber() {
    return this.finalized;
  }
  async getBlockTransactions(_c: number, block: bigint) {
    return [...this.txs.values()].filter((t) => t.block === block);
  }
  async getBalance() {
    return 0n;
  }
}

/* ----------------------------- 測試資料 ----------------------------- */

async function setup(nSteps = 1) {
  const user = rnd();
  const { payment } = await withTransaction((c) =>
    createPayment(c, {
      userAddress: user,
      idempotencyKey: "3b-" + hex(6),
      intent: { chain: "arbitrum", token: "USDT", amount: "50", recipient: rnd() },
      expiresAt: inOneHour(),
    })
  );
  const confirmed = await withTransaction((c) =>
    transitionPayment(c, { id: payment.id, to: "AWAITING_SIGNATURE", expectedVersion: 0, actor: "user", intentHash: "h-" + payment.id })
  );
  const steps = await withTransaction((c) =>
    addSteps(
      c,
      confirmed.id,
      Array.from({ length: nSteps }, () => ({
        kind: "TRANSFER" as const,
        chainId: CHAIN,
        expectedFrom: user,
        expectedTo: rnd(),
        expectedData: "0xa9059cbb" + hex(64),
        expectedValue: "0",
      }))
    )
  );
  return { user, payment: confirmed, steps };
}

const sign = (s: PaymentStep, nonce: number) =>
  withTransaction((c) =>
    transitionStep(c, { id: s.id, to: "SIGNING", expectedVersion: s.version, actor: "user", expectedNonce: String(nonce) })
  );

const txOf = (s: PaymentStep, nonce: number, hash = rndHash()): ChainTx => ({
  hash,
  from: s.expectedFrom,
  to: s.expectedTo,
  input: s.expectedData,
  value: BigInt(s.expectedValue),
  nonce,
  chainId: CHAIN,
});

const reload = async (s: PaymentStep) => (await getStep(getPool(), s.id))!;
const paymentStatus = async (id: string) => (await getPayment(getPool(), id))!.status;
const issues = async (paymentId: string, kind: string) =>
  (await getPool().query("SELECT count(*)::int AS n FROM reconciliation_issues WHERE payment_id = $1 AND kind = $2", [paymentId, kind]))
    .rows[0].n as number;

async function expectError(fn: () => Promise<unknown>, test: (e: unknown) => boolean) {
  try {
    await fn();
    return false;
  } catch (e) {
    return test(e);
  }
}

/** 送出並讓 Watcher 確認：回傳 CONFIRMED 的步驟 */
async function submitAndConfirm(chain: FakeChain, user: string, paymentId: string, s: PaymentStep, nonce: number) {
  const signing = await sign(s, nonce);
  const tx = txOf(signing, nonce);
  await reportSubmitted(user, paymentId, signing.stepIndex, tx.hash);
  chain.mine(tx, 9_500n);
  await processStep(await reload(s), chain);
  return reload(s);
}

async function main() {
  /* 1. 回報 txHash */
  {
    const { user, payment, steps } = await setup();
    await sign(steps[0], 5);
    const hash = rndHash();
    const s = await reportSubmitted(user, payment.id, 0, hash);
    check("回報 txHash：SIGNING → SUBMITTED 並記下 hash", s.status === "SUBMITTED" && s.txHash === hash);
    check("第一個步驟送出後，支付單轉 PROCESSING", (await paymentStatus(payment.id)) === "PROCESSING");
    const again = await reportSubmitted(user, payment.id, 0, hash.toUpperCase().replace("0X", "0x"));
    check("重複回報同一個 hash（大小寫不同）→ 回傳目前狀態，不報錯", again.version === s.version);
    check(
      "同一步回報不同的 hash → 409",
      await expectError(() => reportSubmitted(user, payment.id, 0, rndHash()), (e) => (e as { statusCode?: number }).statusCode === 409)
    );
    check(
      "別人的支付單 → 404",
      await expectError(() => reportSubmitted(rnd(), payment.id, 0, hash), (e) => (e as Error).name === "NotFoundError")
    );
  }

  /* 2. 併發回報 */
  {
    const { user, payment, steps } = await setup();
    await sign(steps[0], 0);
    const hash = rndHash();
    const N = 20;
    const results = await Promise.allSettled(Array.from({ length: N }, () => reportSubmitted(user, payment.id, 0, hash)));
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const ev = await getPool().query(
      "SELECT count(*)::int AS n FROM payment_events WHERE payment_id = $1 AND to_status = 'PROCESSING'",
      [payment.id]
    );
    check(`${N} 個併發回報同一個 hash 全部成功（冪等）`, ok === N, `fulfilled=${ok}`);
    check("支付單只轉一次 PROCESSING（稽核事件只有 1 筆）", ev.rows[0].n === 1, `events=${ev.rows[0].n}`);
  }

  /* 3. 同錢包同鏈一次只能一筆簽名 */
  {
    const a = await setup();
    const { payment: p2 } = await withTransaction((c) =>
      createPayment(c, {
        userAddress: a.user,
        idempotencyKey: "3b-" + hex(6),
        intent: { chain: "arbitrum", token: "USDT", amount: "7", recipient: rnd() },
        expiresAt: inOneHour(),
      })
    );
    await withTransaction((c) =>
      transitionPayment(c, { id: p2.id, to: "AWAITING_SIGNATURE", expectedVersion: 0, actor: "user", intentHash: "h-" + p2.id })
    );
    const [b0] = await withTransaction((c) =>
      addSteps(c, p2.id, [{ kind: "TRANSFER", chainId: CHAIN, expectedFrom: a.user, expectedTo: rnd(), expectedData: "0x", expectedValue: "0" }])
    );
    await sign(a.steps[0], 3);
    check(
      "同錢包同鏈已有一筆 SIGNING，另一筆付款再簽 → 唯一約束擋下 (uq_wallet_inflight)",
      await expectError(() => sign(b0, 3), (e) => (e as { constraint?: string }).constraint === "uq_wallet_inflight")
    );
    await reportSubmitted(a.user, a.payment.id, 0, rndHash());
    const b0Signing = await sign(b0, 4);
    check("前一筆送出（SUBMITTED）後，另一筆就可以簽", b0Signing.status === "SIGNING");
  }

  /* 4. lease 認領 */
  {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const { user, payment, steps } = await setup();
      await sign(steps[0], 0);
      await reportSubmitted(user, payment.id, 0, rndHash());
      ids.push(steps[0].id);
    }
    const opts = { leaseMs: 60_000, signingTimeoutMs: 120_000 };
    const [w1, w2] = await Promise.all([
      claimSteps(getPool(), { ...opts, limit: 3, workerId: "w1" }),
      claimSteps(getPool(), { ...opts, limit: 3, workerId: "w2" }),
    ]);
    const s1 = new Set(w1.map((s) => s.id));
    const overlap = w2.filter((s) => s1.has(s.id)).length;
    check(
      "兩個 Watcher 同時各認領 3 筆：都有拿到，而且沒有重疊（SKIP LOCKED）",
      w1.length === 3 && w2.length === 3 && overlap === 0,
      `w1=${w1.length} w2=${w2.length} overlap=${overlap}`
    );
    const rest = await claimSteps(getPool(), { ...opts, limit: 1000, workerId: "w3" });
    const all = new Set([...w1, ...w2, ...rest].map((s) => s.id));
    check("新送出的 6 個步驟都被認領", ids.every((id) => all.has(id)));
    const w4 = await claimSteps(getPool(), { ...opts, limit: 1000, workerId: "w4" });
    check("lease 未到期前不會被再次認領", !w4.some((s) => ids.includes(s.id)), `w4=${w4.length}`);
  }

  /* 5–7. 確認、finality、reorg */
  {
    const chain = new FakeChain();
    const { user, payment, steps } = await setup();
    const confirmed = await submitAndConfirm(chain, user, payment.id, steps[0], 0);
    check(
      "Watcher：receipt 成功且內容相符 → CONFIRMED，記下區塊與確認數",
      confirmed.status === "CONFIRMED" && confirmed.blockNumber === "9500" && confirmed.confirmations === 501,
      `status=${confirmed.status} block=${confirmed.blockNumber} conf=${confirmed.confirmations}`
    );
    check("尚未 finalized，支付單仍是 PROCESSING", (await paymentStatus(payment.id)) === "PROCESSING");

    chain.head = 10_010n;
    const outcome = await processStep(confirmed, chain);
    check("未 finalized 時只更新確認數", outcome === "progress" && (await reload(confirmed)).confirmations === 511);

    // reorg：同一筆交易被重新打包到另一個區塊
    const tx = chain.txs.get(confirmed.txHash!)!;
    tx.blockHash = rndHash();
    tx.block = 9_600n;
    const reorged = await processStep(await reload(confirmed), chain);
    const afterReorg = await reload(confirmed);
    check(
      "reorg（區塊 hash 變了）→ 退回 SUBMITTED，清空區塊與確認數",
      reorged === "reorg" && afterReorg.status === "SUBMITTED" && afterReorg.blockNumber === null && afterReorg.confirmations === 0
    );
    await processStep(afterReorg, chain);
    const reconfirmed = await reload(confirmed);
    check("reorg 後重新確認，記下新的區塊", reconfirmed.status === "CONFIRMED" && reconfirmed.blockNumber === "9600");

    chain.finalized = 9_600n;
    await processStep(reconfirmed, chain);
    check("區塊 finalized → FINALIZED", (await reload(confirmed)).status === "FINALIZED");
    check("所有步驟 FINALIZED → 支付單 COMPLETED", (await paymentStatus(payment.id)) === "COMPLETED");
  }

  /* 8. 內容不符 */
  {
    const chain = new FakeChain();
    const { user, payment, steps } = await setup();
    const signing = await sign(steps[0], 0);
    const bad = { ...txOf(signing, 0), to: rnd() };
    await reportSubmitted(user, payment.id, 0, bad.hash);
    chain.mine(bad, 9_500n);
    const outcome = await processStep(await reload(signing), chain);
    check(
      "鏈上交易的收款地址與預期不符 → 開 TX_MISMATCH 問題單、支付單 NEEDS_REVIEW",
      outcome === "mismatch" && (await issues(payment.id, "TX_MISMATCH")) === 1 && (await paymentStatus(payment.id)) === "NEEDS_REVIEW"
    );
    await processStep(await reload(signing), chain);
    await processStep(await reload(signing), chain);
    check("Watcher 重跑不會重複開單（uq_recon_open）", (await issues(payment.id, "TX_MISMATCH")) === 1);
    const claimed = await claimSteps(getPool(), { workerId: "w", limit: 1000, leaseMs: 1, signingTimeoutMs: 0 });
    check("NEEDS_REVIEW 的支付單不再被 Watcher 認領", !claimed.some((s) => s.id === signing.id));
  }

  /* 9. revert */
  {
    const chain = new FakeChain();
    const one = await setup();
    const s = await sign(one.steps[0], 0);
    const tx = txOf(s, 0);
    await reportSubmitted(one.user, one.payment.id, 0, tx.hash);
    chain.mine(tx, 9_500n, "reverted");
    await processStep(await reload(s), chain);
    check(
      "單一步驟 revert → REVERTED、支付單 FAILED",
      (await reload(s)).status === "REVERTED" && (await paymentStatus(one.payment.id)) === "FAILED"
    );

    const two = await setup(2);
    await submitAndConfirm(chain, two.user, two.payment.id, two.steps[0], 0);
    const s1 = await sign(two.steps[1], 1);
    const tx1 = txOf(s1, 1);
    await reportSubmitted(two.user, two.payment.id, 1, tx1.hash);
    chain.mine(tx1, 9_501n, "reverted");
    await processStep(await reload(s1), chain);
    check(
      "第一步（如 approve）已上鏈、第二步（如 swap）revert → PARTIALLY_COMPLETED",
      (await paymentStatus(two.payment.id)) === "PARTIALLY_COMPLETED"
    );
  }

  /* 10–11. 被替換 */
  {
    const chain = new FakeChain();
    const { user, payment, steps } = await setup();
    const s = await sign(steps[0], 7);
    const original = txOf(s, 7);
    await reportSubmitted(user, payment.id, 0, original.hash);
    const speedUp = txOf(s, 7); // 同內容、新 hash
    chain.mine(speedUp, 9_500n);
    const outcome = await processStep(await reload(s), chain);
    const after = await reload(s);
    const ev = await getPool().query(
      "SELECT count(*)::int AS n FROM payment_events WHERE step_id = $1 AND to_status = 'REPLACED'",
      [s.id]
    );
    check(
      "加速（同 nonce、同內容、新 hash）→ 換成新 hash 繼續追蹤，留下 REPLACED 紀錄",
      outcome === "replaced" && after.status === "SUBMITTED" && after.txHash === speedUp.hash && ev.rows[0].n === 1
    );

    const c2 = await setup();
    const s2 = await sign(c2.steps[0], 2);
    await reportSubmitted(c2.user, c2.payment.id, 0, rndHash());
    const cancel: ChainTx = { hash: rndHash(), from: s2.expectedFrom, to: s2.expectedFrom, input: "0x", value: 0n, nonce: 2, chainId: CHAIN };
    chain.mine(cancel, 9_500n);
    const o2 = await processStep(await reload(s2), chain);
    check(
      "取消（同 nonce 換成轉給自己的空交易）→ REVERTED、開 REPLACED_BY_OTHER_TX 問題單、支付單 FAILED",
      o2 === "replaced_by_other" &&
        (await reload(s2)).status === "REVERTED" &&
        (await issues(c2.payment.id, "REPLACED_BY_OTHER_TX")) === 1 &&
        (await paymentStatus(c2.payment.id)) === "FAILED"
    );
  }

  /* 12–14. 簽了沒回報：以 from + nonce 判斷 */
  {
    const chain = new FakeChain();
    const a = await setup();
    const sa = await sign(a.steps[0], 0);
    const o1 = await processStep(sa, chain);
    check("SIGNING 逾時、nonce 沒被用掉 → UNKNOWN（禁止重簽）", o1 === "unknown" && (await reload(sa)).status === "UNKNOWN");
    const o2 = await processStep(await reload(sa), chain);
    check("UNKNOWN 未滿釋放時間 → 維持不變", o2 === "noop" && (await reload(sa)).status === "UNKNOWN");
    const o3 = await processStep(await reload(sa), chain, DEFAULT_WATCHER_CONFIG, Date.now() + 11 * MIN);
    check("UNKNOWN 超過釋放時間且 nonce 仍沒被用掉 → READY，可以重簽", o3 === "released" && (await reload(sa)).status === "READY");

    const b = await setup();
    const sb = await sign(b.steps[0], 4);
    const mined = txOf(sb, 4);
    chain.mine(mined, 9_400n);
    const o4 = await processStep(sb, chain);
    const afterB = await reload(sb);
    check(
      "簽了沒回報但交易已上鏈 → 以 nonce 找回交易，轉 SUBMITTED 並記下 hash",
      o4 === "submitted" && afterB.status === "SUBMITTED" && afterB.txHash === mined.hash
    );
    check("同時支付單轉 PROCESSING", (await paymentStatus(b.payment.id)) === "PROCESSING");

    const c = await setup();
    const sc = await sign(c.steps[0], 1);
    await processStep(sc, chain); // → UNKNOWN
    const other: ChainTx = { hash: rndHash(), from: sc.expectedFrom, to: rnd(), input: "0x", value: 1n, nonce: 1, chainId: CHAIN };
    chain.mine(other, 9_450n);
    const o5 = await processStep(await reload(sc), chain);
    check("UNKNOWN 的 nonce 被別的交易用掉 → 這一步不可能再成交，放回 READY", o5 === "released" && (await reload(sc)).status === "READY");
  }

  /* 15. 舊版本的步驟不會覆蓋新狀態 */
  {
    const chain = new FakeChain();
    const { user, payment, steps } = await setup();
    const s = await sign(steps[0], 0);
    const tx = txOf(s, 0);
    await reportSubmitted(user, payment.id, 0, tx.hash);
    const snapshot = await reload(s);
    chain.mine(tx, 9_500n);
    await processStep(snapshot, chain); // → CONFIRMED
    const outcome = await processStep(snapshot, chain); // 拿舊版本再跑一次
    check("拿舊版本的步驟再處理 → stale，不覆蓋（版本檢查）", outcome === "stale" && (await reload(s)).status === "CONFIRMED");
  }

  /* 16. nonce 反查的 RPC 次數 */
  {
    const chain = new FakeChain();
    chain.head = 1_000_000n;
    const from = rnd();
    const target: ChainTx = { hash: rndHash(), from, to: rnd(), input: "0x", value: 0n, nonce: 9, chainId: CHAIN };
    chain.mine(target, 998_123n);
    chain.countCalls = 0;
    const found = await findTxByNonce(chain, CHAIN, from, 9, 5_000);
    check(
      "以 from + nonce 反查：二分搜尋找到正確交易，RPC 次數約 log2(5000)",
      found?.hash === target.hash && chain.countCalls <= 16,
      `getTransactionCount calls=${chain.countCalls}`
    );
  }

  /* 17. 卡住 */
  {
    const chain = new FakeChain();
    const { user, payment, steps } = await setup();
    const s = await sign(steps[0], 0);
    await reportSubmitted(user, payment.id, 0, rndHash());
    const early = await processStep(await reload(s), chain);
    const late = await processStep(await reload(s), chain, DEFAULT_WATCHER_CONFIG, Date.now() + 31 * MIN);
    await processStep(await reload(s), chain, DEFAULT_WATCHER_CONFIG, Date.now() + 32 * MIN);
    check(
      "SUBMITTED 太久沒上鏈 → 開 STUCK 問題單（只開一張，不改狀態）",
      early === "noop" && late === "stuck" && (await issues(payment.id, "STUCK")) === 1 && (await reload(s)).status === "SUBMITTED"
    );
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
