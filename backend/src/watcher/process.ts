import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool";
import {
  openReconciliationIssue,
  transitionPayment,
  transitionStep,
  updateStepConfirmations,
  type Payment,
  type PaymentStep,
} from "../payments/repository";
import { lockPaymentAndStep, settlePayment, submitStep } from "../payments/tracking";
import { StaleStateError } from "../payments/states";
import type { ChainReader, ChainTx } from "./chain";

/**
 * Watcher 對單一步驟做的事。原則：
 * 1. 先在交易「外」查鏈（慢、可能失敗），再開一個短交易寫回
 * 2. 寫回時先鎖支付單、重新讀步驟，狀態或版本變了就放棄這一輪（別人已經處理過）
 * 3. 鏈上結果一律經 transitionStep / transitionPayment 的版本檢查寫入，不做覆蓋式 UPDATE
 */

export interface WatcherConfig {
  /** UNKNOWN 且 nonce 一直沒被用掉超過這段時間 → 放回 READY 讓使用者重簽（重簽沿用同一個 nonce，不會成交兩次） */
  unknownReleaseMs: number;
  /** SUBMITTED 超過這段時間還沒上鏈 → 開 STUCK 問題單（不改狀態） */
  stuckAfterMs: number;
  /** 用 nonce 反查交易時，往回找的最大區塊數 */
  nonceLookbackBlocks: number;
}

export const DEFAULT_WATCHER_CONFIG: WatcherConfig = {
  unknownReleaseMs: 10 * 60_000,
  stuckAfterMs: 30 * 60_000,
  nonceLookbackBlocks: 5_000,
};

export type StepOutcome =
  | "submitted"
  | "unknown"
  | "released"
  | "confirmed"
  | "reverted"
  | "replaced"
  | "replaced_by_other"
  | "mismatch"
  | "reorg"
  | "finalized"
  | "progress"
  | "stuck"
  | "noop"
  | "stale";

/** 已有 receipt 就至少 1 個確認；節點之間的高度可能有落差，不讓它算成 0 或負數 */
function confirmationsOf(head: bigint, blockNumber: bigint): number {
  return Math.max(1, Number(head - blockNumber + 1n));
}

/** 鏈上交易是否就是我們預期使用者簽的那一筆（gas 相關欄位錢包可以改，不比對） */
export function matchesExpected(step: PaymentStep, tx: ChainTx): boolean {
  return (
    tx.from.toLowerCase() === step.expectedFrom &&
    (tx.to ?? "").toLowerCase() === step.expectedTo &&
    tx.input.toLowerCase() === step.expectedData.toLowerCase() &&
    tx.value === BigInt(step.expectedValue) &&
    (tx.chainId === undefined || tx.chainId === step.chainId)
  );
}

/**
 * 用 from + nonce 找出鏈上用掉這個 nonce 的交易。
 * 沒有 RPC 能直接這樣查，所以對區塊高度做二分搜尋：找出第一個「帳戶 nonce 已超過目標」的區塊，
 * 那筆交易一定在這個區塊裡。約 log2(lookback) 次 RPC，不用逐塊掃描。
 * 回傳 null 代表在 lookback 範圍內找不到（nonce 在更早之前就用掉了，或節點沒有歷史狀態）。
 */
export async function findTxByNonce(
  chain: ChainReader,
  chainId: number,
  from: string,
  nonce: number,
  lookbackBlocks: number
): Promise<ChainTx | null> {
  const head = await chain.getBlockNumber(chainId);
  let lo = head > BigInt(lookbackBlocks) ? head - BigInt(lookbackBlocks) : 0n;
  if ((await chain.getTransactionCount(chainId, from, lo)) > nonce) return null;
  if ((await chain.getTransactionCount(chainId, from, head)) <= nonce) return null;

  // 不變式：countAt(lo) <= nonce < countAt(hi)
  let hi = head;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if ((await chain.getTransactionCount(chainId, from, mid)) > nonce) hi = mid;
    else lo = mid;
  }
  const txs = await chain.getBlockTransactions(chainId, hi);
  return txs.find((t) => t.from.toLowerCase() === from.toLowerCase() && t.nonce === nonce) ?? null;
}

/** 在一個短交易裡寫回：先鎖支付單再讀最新步驟；步驟已被別人改過就回傳 "stale" */
async function writeBack(
  step: PaymentStep,
  fn: (c: PoolClient, payment: Payment, current: PaymentStep) => Promise<StepOutcome>
): Promise<StepOutcome> {
  try {
    return await withTransaction(async (c) => {
      const { payment, step: current } = await lockPaymentAndStep(c, step.paymentId, step.id);
      if (!current || current.version !== step.version) return "stale";
      return fn(c, payment, current);
    });
  } catch (e) {
    if (e instanceof StaleStateError) return "stale";
    throw e;
  }
}

export async function processStep(
  step: PaymentStep,
  chain: ChainReader,
  config: WatcherConfig = DEFAULT_WATCHER_CONFIG,
  now: number = Date.now()
): Promise<StepOutcome> {
  switch (step.status) {
    case "SIGNING":
    case "UNKNOWN":
      return resolveByNonce(step, chain, config, now);
    case "SUBMITTED":
      return checkSubmitted(step, chain, config, now);
    case "CONFIRMED":
      return checkConfirmed(step, chain);
    default:
      return "noop";
  }
}

/**
 * SIGNING 太久沒有回報，或已經是 UNKNOWN：用 from + nonce 判斷簽名到底有沒有送出。
 * - nonce 已被用掉，而且是我們的交易 → SUBMITTED（使用者沒回報，但交易其實送出了）
 * - nonce 被別的交易用掉 → 這一步的簽名不可能再成交 → READY，可以重簽
 * - nonce 還沒被用掉 → 簽名可能還在錢包或 mempool 裡，標 UNKNOWN 禁止重簽；
 *   等夠久才放回 READY（重簽沿用同一個 nonce，舊簽名和新簽名最多只有一筆會成交）
 */
async function resolveByNonce(
  step: PaymentStep,
  chain: ChainReader,
  config: WatcherConfig,
  now: number
): Promise<StepOutcome> {
  if (step.expectedNonce === null) {
    if (step.status === "UNKNOWN") return "noop";
    return writeBack(step, async (c, _p, cur) => {
      await transitionStep(c, {
        id: cur.id,
        to: "UNKNOWN",
        expectedVersion: cur.version,
        actor: "watcher",
        detail: { reason: "NO_EXPECTED_NONCE" },
      });
      return "unknown";
    });
  }

  const nonce = Number(step.expectedNonce);
  const used = (await chain.getTransactionCount(step.chainId, step.expectedFrom, "latest")) > nonce;
  const found = used
    ? await findTxByNonce(chain, step.chainId, step.expectedFrom, nonce, config.nonceLookbackBlocks)
    : null;

  return writeBack(step, async (c, payment, cur) => {
    // 先確保是 UNKNOWN：SIGNING 不能直接到 READY，中間要經過「不確定」這一步並留下紀錄
    let current = cur;
    const toUnknown = async (reason: string) => {
      if (current.status === "SIGNING") {
        current = await transitionStep(c, {
          id: current.id,
          to: "UNKNOWN",
          expectedVersion: current.version,
          actor: "watcher",
          detail: { reason },
        });
      }
    };

    if (found && matchesExpected(cur, found)) {
      await submitStep(c, payment, cur, {
        txHash: found.hash,
        actor: "watcher",
        detail: { reason: "FOUND_BY_NONCE", nonce },
      });
      return "submitted";
    }

    if (found) {
      await toUnknown("NONCE_USED_BY_OTHER_TX");
      await transitionStep(c, {
        id: current.id,
        to: "READY",
        expectedVersion: current.version,
        actor: "watcher",
        detail: { reason: "NONCE_USED_BY_OTHER_TX", nonce, otherTxHash: found.hash },
      });
      return "released";
    }

    if (used) {
      // nonce 被用掉了，但在 lookback 內找不到是哪一筆：不能確定，交給人工
      await toUnknown("NONCE_LOOKUP_FAILED");
      await openReconciliationIssue(c, {
        paymentId: cur.paymentId,
        kind: "NONCE_LOOKUP_FAILED",
        detail: { stepId: cur.id, from: cur.expectedFrom, nonce },
      });
      return "unknown";
    }

    if (current.status === "SIGNING") {
      await toUnknown("SIGNING_TIMEOUT");
      return "unknown";
    }

    if (now - current.updatedAt.getTime() >= config.unknownReleaseMs) {
      await transitionStep(c, {
        id: current.id,
        to: "READY",
        expectedVersion: current.version,
        actor: "watcher",
        detail: { reason: "NONCE_UNUSED_TIMEOUT", nonce },
      });
      return "released";
    }
    return "noop";
  });
}

/**
 * SUBMITTED：查 receipt。
 * - 有 receipt：先比對交易內容與 expected_*；不符 → 對帳問題單 + NEEDS_REVIEW
 *   成功 → CONFIRMED（記下區塊，用來偵測 reorg）；失敗 → REVERTED，並結算支付單
 * - 沒有 receipt 且交易不見了、nonce 卻已被用掉 → 被替換：
 *   內容相同（加速）→ 換成新 hash 繼續追；內容不同（取消或別的交易）→ REVERTED
 * - 還在等 → 太久就開 STUCK 問題單
 */
async function checkSubmitted(
  step: PaymentStep,
  chain: ChainReader,
  config: WatcherConfig,
  now: number
): Promise<StepOutcome> {
  const hash = step.txHash as string;
  const receipt = await chain.getReceipt(step.chainId, hash);

  if (receipt) {
    const tx = await chain.getTransaction(step.chainId, hash);
    const head = await chain.getBlockNumber(step.chainId);
    return writeBack(step, async (c, payment, cur) => {
      if (!tx || !matchesExpected(cur, tx)) {
        await openReconciliationIssue(c, {
          paymentId: cur.paymentId,
          kind: "TX_MISMATCH",
          detail: {
            stepId: cur.id,
            txHash: hash,
            expected: { from: cur.expectedFrom, to: cur.expectedTo, data: cur.expectedData, value: cur.expectedValue },
            actual: tx ? { from: tx.from, to: tx.to, data: tx.input, value: tx.value.toString() } : null,
          },
        });
        if (payment.status === "PROCESSING") {
          await transitionPayment(c, {
            id: payment.id,
            to: "NEEDS_REVIEW",
            expectedVersion: payment.version,
            actor: "watcher",
            detail: { reason: "TX_MISMATCH", stepId: cur.id },
          });
        }
        return "mismatch";
      }

      if (receipt.status === "success") {
        await transitionStep(c, {
          id: cur.id,
          to: "CONFIRMED",
          expectedVersion: cur.version,
          actor: "watcher",
          confirmations: confirmationsOf(head, receipt.blockNumber),
          blockNumber: receipt.blockNumber.toString(),
          blockHash: receipt.blockHash,
          expectedNonce: String(tx.nonce),
        });
        return "confirmed";
      }

      await transitionStep(c, {
        id: cur.id,
        to: "REVERTED",
        expectedVersion: cur.version,
        actor: "watcher",
        revertReason: "execution reverted",
        blockNumber: receipt.blockNumber.toString(),
        blockHash: receipt.blockHash,
      });
      await settlePayment(c, payment, "watcher");
      return "reverted";
    });
  }

  const pending = await chain.getTransaction(step.chainId, hash);
  if (!pending && step.expectedNonce !== null) {
    const nonce = Number(step.expectedNonce);
    const used = (await chain.getTransactionCount(step.chainId, step.expectedFrom, "latest")) > nonce;
    if (used) {
      const replacement = await findTxByNonce(chain, step.chainId, step.expectedFrom, nonce, config.nonceLookbackBlocks);
      if (replacement) {
        return writeBack(step, async (c, payment, cur) => {
          const replaced = await transitionStep(c, {
            id: cur.id,
            to: "REPLACED",
            expectedVersion: cur.version,
            actor: "watcher",
            detail: { oldTxHash: hash, newTxHash: replacement.hash },
          });
          if (matchesExpected(cur, replacement)) {
            // 加速：同樣的內容、更高的 gas，換成新 hash 繼續追蹤
            await transitionStep(c, {
              id: cur.id,
              to: "SUBMITTED",
              expectedVersion: replaced.version,
              actor: "watcher",
              txHash: replacement.hash,
              detail: { reason: "SPEED_UP", oldTxHash: hash },
            });
            return "replaced";
          }
          // 取消或被別的交易用掉 nonce：這一步不會成交了
          await transitionStep(c, {
            id: cur.id,
            to: "REVERTED",
            expectedVersion: replaced.version,
            actor: "watcher",
            revertReason: "replaced by a different transaction",
          });
          await openReconciliationIssue(c, {
            paymentId: cur.paymentId,
            kind: "REPLACED_BY_OTHER_TX",
            detail: { stepId: cur.id, oldTxHash: hash, newTxHash: replacement.hash },
          });
          await settlePayment(c, payment, "watcher");
          return "replaced_by_other";
        });
      }
    }
  }

  if (now - step.updatedAt.getTime() >= config.stuckAfterMs) {
    await withTransaction((c) =>
      openReconciliationIssue(c, {
        paymentId: step.paymentId,
        kind: "STUCK",
        detail: { stepId: step.id, txHash: hash, seenInMempool: Boolean(pending) },
      })
    );
    return "stuck";
  }
  return "noop";
}

/**
 * CONFIRMED：
 * - receipt 不見了或區塊 hash 變了 → reorg，退回 SUBMITTED 重新追蹤
 * - 區塊已經 finalized → FINALIZED，並結算支付單（全部 FINALIZED 才 COMPLETED）
 * - 否則只更新確認數
 */
async function checkConfirmed(step: PaymentStep, chain: ChainReader): Promise<StepOutcome> {
  const hash = step.txHash as string;
  const receipt = await chain.getReceipt(step.chainId, hash);

  if (!receipt || receipt.blockHash.toLowerCase() !== step.blockHash) {
    return writeBack(step, async (c, _p, cur) => {
      await transitionStep(c, {
        id: cur.id,
        to: "SUBMITTED",
        expectedVersion: cur.version,
        actor: "watcher",
        clearBlock: true,
        detail: { reason: "REORG", oldBlockHash: cur.blockHash, newBlockHash: receipt?.blockHash ?? null },
      });
      return "reorg";
    });
  }

  const head = await chain.getBlockNumber(step.chainId);
  const confirmations = confirmationsOf(head, receipt.blockNumber);
  const finalized = await chain.getFinalizedBlockNumber(step.chainId);
  if (finalized >= receipt.blockNumber) {
    return writeBack(step, async (c, payment, cur) => {
      await transitionStep(c, { id: cur.id, to: "FINALIZED", expectedVersion: cur.version, actor: "watcher", confirmations });
      await settlePayment(c, payment, "watcher");
      return "finalized";
    });
  }

  if (confirmations === step.confirmations) return "noop";
  return writeBack(step, async (c, _p, cur) => {
    await updateStepConfirmations(c, { id: cur.id, expectedVersion: cur.version, confirmations });
    return "progress";
  });
}
