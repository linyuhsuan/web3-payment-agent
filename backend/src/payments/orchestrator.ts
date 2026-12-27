import { withTransaction, getPool } from "../db/pool";
import { createTransaction } from "../tools/createTransaction";
import { getSwapQuote } from "../tools/getSwapQuote";
import { buildSwapTx, type SwapStepPhase } from "../tools/buildSwapTx";
import { getCachedQuote } from "../tools/getSwapQuote";
import { CHAIN_IDS, getClient } from "../web3/providers";
import { hashObject } from "./hash";
import { fromBaseUnits, paymentIntentSchema, type PaymentIntent } from "./intent";
import { simulateAndCheckBalances, verifyStepsMatchIntent, PreflightError, type PreparedTx, type QuoteFacts } from "./preflight";
import {
  addSteps,
  getPayment,
  getSteps,
  lockPayment,
  transitionPayment,
  transitionStep,
  type Payment,
  type PaymentStep,
} from "./repository";
import { submitStep } from "./tracking";
import { NotFoundError, StaleStateError, type StepKind } from "./states";
import { checkDailyLimit, getPolicyLimits } from "./policy";
import { AppError } from "../middleware/errors";

const PHASE_TO_KIND: Record<SwapStepPhase, StepKind> = {
  cancel: "CANCEL_APPROVAL",
  approve: "APPROVE",
  swap: "SWAP",
};

/** 確認後到「第一步送出」之間的期限；送出後支付單進入 PROCESSING，不再受期限限制 */
function signingWindowMs(): number {
  const v = Number(process.env.PAYMENT_SIGNING_WINDOW_MS);
  return Number.isFinite(v) && v > 0 ? v : 30 * 60_000;
}

/** 讀取支付單並確認屬於該使用者；不屬於一律回 404，不洩漏別人的支付單是否存在 */
export async function loadOwnedPayment(id: string, user: string): Promise<Payment> {
  const p = await getPayment(getPool(), id);
  if (!p || p.userAddress !== user.toLowerCase()) throw new NotFoundError("payment", id);
  return p;
}

interface BuiltSteps {
  steps: PreparedTx[];
  quote?: QuoteFacts;
}

/** Tx Builder：依鎖定的 intent 產生未簽名交易。模型完全不參與這一步 */
async function buildSteps(intent: PaymentIntent, user: `0x${string}`): Promise<BuiltSteps> {
  const recipient = intent.recipient.address;
  const units = fromBaseUnits(intent.token, intent.amount);

  if (intent.route === "DIRECT") {
    const r = await createTransaction({
      chain: intent.chain,
      from: user,
      to: recipient,
      targetToken: intent.token,
      amountUSDT: intent.token === "USDT" ? units : undefined,
      amountETH: intent.token === "ETH" ? units : undefined,
    });
    return { steps: [{ kind: "TRANSFER", tx: r.tx }] };
  }

  const direction = intent.route === "SWAP_ETH_TO_USDT" ? "ETH_TO_USDT" : "USDT_TO_ETH";
  const q = await getSwapQuote({ direction, chain: intent.chain, from: user, to: recipient, amountOut: units });
  const built = await buildSwapTx({
    quoteId: q.quoteId,
    chain: intent.chain,
    from: user,
    transferTo: recipient,
    transferAmount: units,
    direction,
  });

  const cached = await getCachedQuote(q.quoteId);
  const raw = (cached?.quoteResponse as { quote?: { slippage?: number; priceImpact?: number | string } } | undefined)?.quote;
  const quote: QuoteFacts = {
    slippagePercent: typeof raw?.slippage === "number" ? raw.slippage : undefined,
    priceImpactPercent: raw?.priceImpact !== undefined ? Math.abs(Number(raw.priceImpact)) : undefined,
    maxAmountInRaw: cached?.bound.maxAmountInRaw ?? 0n,
  };
  return {
    steps: built.steps.map((s) => ({ kind: PHASE_TO_KIND[s.phase], tx: s.tx })),
    quote,
  };
}

export interface PaymentView {
  payment: Payment;
  steps: PaymentStep[];
}

/**
 * 使用者確認：鎖定 intent、產生並檢查所有交易、寫入資料庫。
 * 確認之後 intent 不可改（intent_hash 已寫入，且狀態離開 CREATED）。
 * 重複呼叫是安全的：已經確認過就直接回傳既有的步驟，不會重新產生。
 */
export async function confirmPayment(user: string, paymentId: string): Promise<PaymentView> {
  let payment = await loadOwnedPayment(paymentId, user);

  if (payment.status !== "CREATED") {
    if (payment.status === "AWAITING_SIGNATURE" || payment.status === "PROCESSING") {
      return { payment, steps: await getSteps(getPool(), payment.id) };
    }
    throw new AppError(409, `Payment is ${payment.status} and cannot be confirmed`);
  }

  if (Date.now() > payment.expiresAt.getTime()) {
    await withTransaction((c) =>
      transitionPayment(c, { id: payment.id, to: "EXPIRED", expectedVersion: payment.version, actor: "system" })
    ).catch(() => undefined);
    throw new AppError(410, "Payment has expired; please start again");
  }

  const intent = paymentIntentSchema.parse(payment.intent);
  const userAddr = user.toLowerCase() as `0x${string}`;

  const built = await buildSteps(intent, userAddr);
  verifyStepsMatchIntent(intent, userAddr, built.steps, built.quote);
  await simulateAndCheckBalances(intent.chain, userAddr, intent, built.steps, built.quote);

  try {
    return await withTransaction(async (c) => {
      // 同一使用者的確認一次一個：鎖住之後再檢查 24 小時累計，避免兩筆同時確認一起衝破上限
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`confirm:${payment.userAddress}`]);
      await checkDailyLimit(c, payment.userAddress, intent.estimatedUsd ?? 0, getPolicyLimits(), payment.id);
      payment = await transitionPayment(c, {
        id: payment.id,
        to: "AWAITING_SIGNATURE",
        expectedVersion: payment.version,
        actor: "user",
        intentHash: hashObject(intent),
        // 確認時重新給一段簽名時間：提議時的期限可能快到了，多步驟付款會來不及簽完
        expiresAt: new Date(Date.now() + signingWindowMs()),
        detail: { route: intent.route, steps: built.steps.length },
      });
      const steps = await addSteps(
        c,
        payment.id,
        built.steps.map((s) => ({
          kind: s.kind,
          chainId: CHAIN_IDS[intent.chain],
          expectedFrom: s.tx.from,
          expectedTo: s.tx.to,
          expectedData: s.tx.data,
          expectedValue: BigInt(s.tx.value).toString(),
        }))
      );
      return { payment, steps };
    });
  } catch (err) {
    // 併發的另一個確認請求先成功了：回傳它的結果，而不是報錯
    if (err instanceof StaleStateError) {
      const current = await loadOwnedPayment(paymentId, user);
      if (current.status === "AWAITING_SIGNATURE") return { payment: current, steps: await getSteps(getPool(), current.id) };
    }
    throw err;
  }
}

export async function getPaymentView(user: string, paymentId: string): Promise<PaymentView> {
  const payment = await loadOwnedPayment(paymentId, user);
  return { payment, steps: await getSteps(getPool(), payment.id) };
}

/** 取消：只有在還沒有任何步驟送出時才允許（READY，或使用者在錢包拒簽後的 REJECTED） */
export async function cancelPayment(user: string, paymentId: string): Promise<PaymentView> {
  return withTransaction(async (c) => {
    // 鎖住支付單列，避免與「開始簽名」同時發生
    await c.query("SELECT 1 FROM payments WHERE id = $1 FOR UPDATE", [paymentId]);
    const payment = await loadOwnedPaymentWith(c, paymentId, user);
    const steps = await getSteps(c, payment.id);
    if (steps.some((s) => s.status !== "READY" && s.status !== "REJECTED")) {
      throw new AppError(409, "A transaction has already been started; this payment can no longer be cancelled");
    }
    const updated = await transitionPayment(c, {
      id: payment.id,
      to: "CANCELLED",
      expectedVersion: payment.version,
      actor: "user",
    });
    return { payment: updated, steps };
  });
}

async function loadOwnedPaymentWith(c: import("pg").PoolClient, id: string, user: string): Promise<Payment> {
  const p = await getPayment(c, id);
  if (!p || p.userAddress !== user.toLowerCase()) throw new NotFoundError("payment", id);
  return p;
}

/**
 * 前端請求簽名第 n 步。
 * 只有 READY（或使用者先前拒簽後的 REJECTED）能進入 SIGNING；SIGNING / UNKNOWN / SUBMITTED 都會被拒絕，
 * 這是防止同一筆付款被簽兩次的關鍵。回傳預期交易與目前 pending nonce 供前端使用。
 */
export async function startSigning(user: string, paymentId: string, stepIndex: number) {
  const payment = await loadOwnedPayment(paymentId, user);
  const steps = await getSteps(getPool(), payment.id);
  const step = steps.find((s) => s.stepIndex === stepIndex);
  if (!step) throw new NotFoundError("step", `${paymentId}#${stepIndex}`);

  const chainName = (Object.keys(CHAIN_IDS) as (keyof typeof CHAIN_IDS)[]).find((k) => CHAIN_IDS[k] === step.chainId);
  if (!chainName) throw new AppError(500, "Unknown chain for step");
  const client = getClient(chainName);
  const address = user as `0x${string}`;

  // 重簽同一步（拒簽或 UNKNOWN 被放回 READY 之後）時，若上次的 nonce 還沒被用掉就沿用它。
  // 同一個 nonce 在鏈上只能成交一筆，所以舊簽名就算之後才廣播，也不會和新簽名都成交。
  let nonce: number;
  const previous = step.expectedNonce === null ? null : Number(step.expectedNonce);
  if (previous !== null && (await client.getTransactionCount({ address, blockTag: "latest" })) <= previous) {
    nonce = previous;
  } else {
    nonce = await client.getTransactionCount({ address, blockTag: "pending" });
  }

  const signing = await withTransaction(async (c) => {
    let current = step;
    if (current.status === "REJECTED") {
      current = await transitionStep(c, { id: current.id, to: "READY", expectedVersion: current.version, actor: "user" });
    }
    return transitionStep(c, {
      id: current.id,
      to: "SIGNING",
      expectedVersion: current.version,
      actor: "user",
      expectedNonce: String(nonce),
    });
  });

  return {
    step: signing,
    // 前端必須把 nonce 一起交給錢包（wagmi sendTransaction 的 nonce 參數），不能讓錢包自己選：
    // Watcher 以 from + nonce 找回沒有回報的交易，重簽時也靠同一個 nonce 保證不會成交兩次。
    transaction: {
      from: signing.expectedFrom,
      to: signing.expectedTo,
      data: signing.expectedData,
      value: signing.expectedValue,
      nonce,
    },
    nonceHint: nonce,
  };
}

/**
 * 前端回報簽名後拿到的 txHash（SIGNING / UNKNOWN → SUBMITTED）。
 * 回報當下交易可能還沒被 RPC 節點看到，所以這裡只記錄、不查鏈；
 * 交易內容與 expected_* 是否一致由 Watcher 比對。
 * 重複回報同一個 hash 直接回傳目前狀態（前端重送是安全的）。
 */
export async function reportSubmitted(
  user: string,
  paymentId: string,
  stepIndex: number,
  txHash: string
): Promise<PaymentStep> {
  const payment = await loadOwnedPayment(paymentId, user);
  const hash = txHash.toLowerCase();
  return withTransaction(async (c) => {
    const locked = await lockPayment(c, payment.id);
    const step = (await getSteps(c, payment.id)).find((s) => s.stepIndex === stepIndex);
    if (!step) throw new NotFoundError("step", `${paymentId}#${stepIndex}`);

    if (step.txHash === hash) return step;
    if (step.txHash) {
      throw new AppError(409, "This step already has a different transaction hash");
    }
    const { step: submitted } = await submitStep(c, locked, step, { txHash: hash, actor: "user" });
    return submitted;
  });
}

/** 使用者在錢包拒絕簽名 */
export async function reportRejected(user: string, paymentId: string, stepIndex: number): Promise<PaymentStep> {
  const payment = await loadOwnedPayment(paymentId, user);
  const step = (await getSteps(getPool(), payment.id)).find((s) => s.stepIndex === stepIndex);
  if (!step) throw new NotFoundError("step", `${paymentId}#${stepIndex}`);
  return withTransaction((c) =>
    transitionStep(c, { id: step.id, to: "REJECTED", expectedVersion: step.version, actor: "user" })
  );
}

export { PreflightError };
