import { decodeAbiParameters, getAddress, parseAbiItem, toEventSelector } from "viem";
import { getPool, withTransaction } from "../db/pool";
import { purgeExpiredNonces } from "../auth/siwe";
import { purgeExpiredQuotes } from "../tools/quoteStore";
import { USDT_ADDRESSES } from "../web3/constants";
import type { ChainReader, ChainReceipt } from "../watcher/chain";
import type { PaymentIntent } from "./intent";
import {
  getPayment,
  getSteps,
  lockPayment,
  openReconciliationIssue,
  transitionPayment,
  type Payment,
  type PaymentStep,
} from "./repository";
import { StaleStateError } from "./states";

/**
 * 定時維護工作（由 Watcher 每分鐘呼叫）。每一項都可以重複執行、可以多個 Watcher 同時跑：
 * 寫入一律經過版本檢查或條件式 UPDATE，重複執行只會什麼都不做。
 */

/* ------------------------------ 過期 ------------------------------ */

/**
 * 把逾時的 CREATED / AWAITING_SIGNATURE 支付單轉成 EXPIRED，釋放 24 小時限額。
 * 只有「還沒有任何步驟送出」的才能過期：先 FOR UPDATE 鎖支付單（與 startSigning 的 FOR SHARE 互斥），
 * 鎖住後再確認所有步驟都是 READY 或 REJECTED。有步驟在 SIGNING / UNKNOWN 時簽名可能還會送出，先不動，
 * 等 Watcher 把它判定為 READY 之後下一輪再過期。
 */
export async function expireStalePayments(limit = 100): Promise<number> {
  const due = await getPool().query<{ id: string }>(
    `SELECT id FROM payments
      WHERE status IN ('CREATED', 'AWAITING_SIGNATURE') AND expires_at < now()
      ORDER BY expires_at
      LIMIT $1`,
    [limit]
  );
  let expired = 0;
  for (const { id } of due.rows) {
    try {
      const done = await withTransaction(async (c) => {
        const p = await lockPayment(c, id);
        if ((p.status !== "CREATED" && p.status !== "AWAITING_SIGNATURE") || p.expiresAt.getTime() > Date.now()) {
          return false;
        }
        const steps = await getSteps(c, id);
        if (steps.some((s) => s.status !== "READY" && s.status !== "REJECTED")) return false;
        await transitionPayment(c, {
          id,
          to: "EXPIRED",
          expectedVersion: p.version,
          actor: "system",
          detail: { reason: "EXPIRED", expiresAt: p.expiresAt.toISOString() },
        });
        return true;
      });
      if (done) expired++;
    } catch (e) {
      if (!(e instanceof StaleStateError)) throw e;
    }
  }
  return expired;
}

/* ------------------------------ 對帳單結案 ------------------------------ */

/**
 * 自動結案「問題已經自己消失」的對帳單；需要人判斷的（TX_MISMATCH、SETTLEMENT_MISMATCH、
 * REPLACED_BY_OTHER_TX）不自動結案。
 * - STUCK：當初卡住的那筆交易已經不是 SUBMITTED（上鏈了、被替換了或失敗了）
 * - NONCE_LOOKUP_FAILED：步驟已經不是 UNKNOWN（之後被判定出來了）
 */
export async function autoResolveIssues(): Promise<number> {
  const r = await getPool().query(
    `UPDATE reconciliation_issues r
        SET resolved_at = now(),
            resolved_by = 'system',
            resolution = CASE r.kind
              WHEN 'STUCK' THEN 'transaction is no longer pending'
              ELSE 'step is no longer UNKNOWN'
            END
      WHERE r.resolved_at IS NULL
        AND (
          (r.kind = 'STUCK' AND NOT EXISTS (
            SELECT 1 FROM payment_transactions t
             WHERE t.id = (r.detail->>'stepId')::uuid
               AND t.status = 'SUBMITTED'
               AND t.tx_hash = r.detail->>'txHash'))
          OR
          (r.kind = 'NONCE_LOOKUP_FAILED' AND NOT EXISTS (
            SELECT 1 FROM payment_transactions t
             WHERE t.id = (r.detail->>'stepId')::uuid AND t.status = 'UNKNOWN'))
        )`
  );
  return r.rowCount ?? 0;
}

/* ------------------------------ 完成後對帳 ------------------------------ */

const TRANSFER_TOPIC = toEventSelector(parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)"));
const topicAddress = (topic: string) => getAddress(`0x${topic.slice(26)}`).toLowerCase();

/** receipt 裡轉給 recipient 的 USDT 總額 */
function usdtReceived(receipt: ChainReceipt, usdt: string, recipient: string): bigint {
  let total = 0n;
  for (const log of receipt.logs ?? []) {
    if (log.address.toLowerCase() !== usdt.toLowerCase()) continue;
    if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC || log.topics.length < 3) continue;
    if (topicAddress(log.topics[2]) !== recipient) continue;
    const [value] = decodeAbiParameters([{ type: "uint256" }], log.data as `0x${string}`);
    total += value;
  }
  return total;
}

export type SettlementResult = { ok: true } | { ok: false; reason: string; detail: Record<string, unknown> };

/**
 * 獨立確認一筆 COMPLETED 付款「收款人真的收到了該收的錢」。
 * Watcher 判定完成是看交易內容與 receipt 狀態；這裡換一個角度，看結果：
 * - 每一步的 receipt 仍在、成功、區塊沒變
 * - 收 USDT：最後一步的 Transfer 事件中，轉給收款人的總額 ≥ 金額（直接轉帳要剛好等於）
 * - 收 ETH：收款人在該區塊前後的餘額差 ≥ 金額（同一區塊有別人轉帳也只會更多）
 */
export async function verifySettlement(
  payment: Payment,
  steps: PaymentStep[],
  chain: ChainReader
): Promise<SettlementResult> {
  const intent = payment.intent as PaymentIntent;
  const recipient = intent.recipient.address.toLowerCase();
  const amount = BigInt(intent.amount);
  const receipts: ChainReceipt[] = [];

  for (const s of steps) {
    if (s.status === "REVERTED") continue; // 部分完成接續之後，被取代的舊步驟不計
    const r = s.txHash ? await chain.getReceipt(s.chainId, s.txHash) : null;
    if (!r || r.status !== "success" || r.blockHash.toLowerCase() !== s.blockHash) {
      return { ok: false, reason: "RECEIPT_CHANGED", detail: { stepId: s.id, txHash: s.txHash, found: Boolean(r), status: r?.status } };
    }
    receipts.push(r);
  }
  const last = receipts[receipts.length - 1];
  const lastStep = steps.filter((s) => s.status !== "REVERTED").at(-1)!;

  if (intent.token === "USDT") {
    const received = usdtReceived(last, USDT_ADDRESSES[intent.chain], recipient);
    const ok = intent.route === "DIRECT" ? received === amount : received >= amount;
    return ok
      ? { ok: true }
      : { ok: false, reason: "AMOUNT_NOT_RECEIVED", detail: { expected: amount.toString(), received: received.toString() } };
  }

  const after = await chain.getBalance(lastStep.chainId, recipient, last.blockNumber);
  const before = await chain.getBalance(lastStep.chainId, recipient, last.blockNumber - 1n);
  return after - before >= amount
    ? { ok: true }
    : { ok: false, reason: "AMOUNT_NOT_RECEIVED", detail: { expected: amount.toString(), received: (after - before).toString() } };
}

/**
 * 對帳最近完成的付款。對得上 → 記 reconciled_at；對不上 → 開 SETTLEMENT_MISMATCH 對帳單（COMPLETED 是終態，
 * 不改狀態，交給人處理）並同樣記 reconciled_at，避免每一輪重複檢查。RPC 失敗則不記，下一輪再試。
 */
export async function reconcileCompletedPayments(
  chain: ChainReader,
  opts: { limit?: number; paymentIds?: string[] } = {}
): Promise<{ ok: number; mismatched: number }> {
  // paymentIds：只對帳指定的付款（人工要求重新確認某幾筆、或測試）
  const due = await getPool().query<{ id: string }>(
    `SELECT id FROM payments
      WHERE status = 'COMPLETED' AND reconciled_at IS NULL
        AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
      ORDER BY updated_at
      LIMIT $1`,
    [opts.limit ?? 20, opts.paymentIds ?? null]
  );
  const result = { ok: 0, mismatched: 0 };
  for (const { id } of due.rows) {
    let verdict: SettlementResult;
    try {
      const payment = (await getPayment(getPool(), id))!;
      verdict = await verifySettlement(payment, await getSteps(getPool(), id), chain);
    } catch (e) {
      console.error(`[maintenance] reconcile ${id} failed:`, (e as Error).message);
      continue;
    }
    await withTransaction(async (c) => {
      if (!verdict.ok) {
        await openReconciliationIssue(c, {
          paymentId: id,
          kind: "SETTLEMENT_MISMATCH",
          detail: { reason: verdict.reason, ...verdict.detail },
        });
      }
      await c.query("UPDATE payments SET reconciled_at = now() WHERE id = $1 AND reconciled_at IS NULL", [id]);
    });
    if (verdict.ok) result.ok++;
    else result.mismatched++;
  }
  return result;
}

/* ------------------------------ 一輪維護 ------------------------------ */

export async function runMaintenance(chain: ChainReader) {
  const expired = await expireStalePayments();
  const resolved = await autoResolveIssues();
  const reconciled = await reconcileCompletedPayments(chain);
  const nonces = await purgeExpiredNonces();
  const quotes = await purgeExpiredQuotes();
  return { expired, resolved, reconciled, nonces, quotes };
}

