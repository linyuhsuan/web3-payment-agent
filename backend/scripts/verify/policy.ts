/**
 * 參數 schema、Policy、簽章草稿、鎖定 intent、預簽檢查的驗證腳本。
 * 全部離線（只用本機 DB），不呼叫 RPC 或 Uniswap。USDT 路徑不需要匯率，所以不連網。
 * 執行：npm run verify:policy
 */
import "./authEnv";

import { encodeFunctionData, erc20Abi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { closePool, getPool, withTransaction } from "../../src/db/pool";
import { toolSchemas } from "../../src/agent/schemas";
import { evaluatePolicy, checkDailyLimit, getPolicyLimits, PolicyViolationError, collectResolvedRecipients } from "../../src/payments/policy";
import { paymentIntentSchema, toBaseUnits, type PaymentIntent } from "../../src/payments/intent";
import { getPaymentView, cancelPayment } from "../../src/payments/orchestrator";
import { transitionPayment } from "../../src/payments/repository";
import { hashObject } from "../../src/payments/hash";
import { verifyStepsMatchIntent, PreflightError, type PreparedTx } from "../../src/payments/preflight";
import { USDT_ADDRESSES } from "../../src/web3/constants";
import { proposeIntent } from "../../src/payments/propose";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
async function rejects(fn: () => unknown, test: (e: unknown) => boolean = () => true): Promise<boolean> {
  try { await fn(); return false; } catch (e) { return test(e); }
}

const user = privateKeyToAccount(generatePrivateKey()).address;
const payee = privateKeyToAccount(generatePrivateKey()).address;
const attacker = privateKeyToAccount(generatePrivateKey()).address;

const baseIntent = (over: Partial<PaymentIntent> = {}): PaymentIntent =>
  paymentIntentSchema.parse({
    chain: "arbitrum",
    token: "USDT",
    amount: toBaseUnits("USDT", 10),
    recipient: { address: payee, source: "direct" },
    route: "DIRECT",
    maxSlippageBps: 0,
    ...over,
  });

const resolved = (...addrs: string[]) => new Map(addrs.map((a) => [a.toLowerCase(), { source: "direct" as const, displayName: a }]));
const policyCode = async (intent: PaymentIntent, recipients = resolved(payee), limits = getPolicyLimits()) => {
  try { await evaluatePolicy(intent, { userAddress: user, resolvedRecipients: recipients }, limits); return "OK"; }
  catch (e) { return e instanceof PolicyViolationError ? e.code : `ERR:${String(e)}`; }
};

async function main() {
  // ---------- 工具參數 schema ----------
  const s = toolSchemas;
  check("amount = 0 被拒絕", !s.estimateGas.safeParse({ chain: "base", from: user, to: payee, amountUSDT: 0 }).success);
  check("amount 為負被拒絕", !s.estimateGas.safeParse({ chain: "base", from: user, to: payee, amountUSDT: -5 }).success);
  check("amount = NaN / Infinity 被拒絕",
    !s.estimateGas.safeParse({ chain: "base", from: user, to: payee, amountUSDT: NaN }).success &&
    !s.estimateGas.safeParse({ chain: "base", from: user, to: payee, amountUSDT: Infinity }).success);
  check("USDT 超過 6 位小數被拒絕", !s.estimateGas.safeParse({ chain: "base", from: user, to: payee, amountUSDT: 0.0000001 }).success);
  check("科學記號小數（1e-7）被拒絕而不是讓 parseUnits 崩潰", !s.estimateGas.safeParse({ chain: "base", from: user, to: payee, amountUSDT: 1e-7 }).success);
  check("未知的鏈被拒絕", !s.estimateGas.safeParse({ chain: "solana", from: user, to: payee, amountUSDT: 1 }).success);
  check("非地址字串被拒絕", !s.getBalances.safeParse({ address: "0x123" }).success);
  check("多餘的 amount 欄位型別錯誤（字串）被拒絕", !s.estimateGas.safeParse({ chain: "base", from: user, to: payee, amountUSDT: "10" }).success);
  check("缺少金額被拒絕", !s.createTransaction.safeParse({ chain: "base", from: user, to: payee }).success);
  check("合法參數通過", s.estimateGas.safeParse({ chain: "base", from: user, to: payee, amountUSDT: 12.5 }).success);
  check("proposeIntent 不接受模型自帶 slippage（被忽略而非採用）",
    !("maxSlippageBps" in (s.proposeIntent.parse({ chain: "base", token: "USDT", amount: 1, recipient: payee, route: "DIRECT", maxSlippageBps: 9999 }) as object)));

  // ---------- Policy ----------
  check("收款人沒有經過 resolveIdentity → 拒絕", (await policyCode(baseIntent(), new Map())) === "RECIPIENT_NOT_RESOLVED");
  check("收款人是零地址 → 拒絕",
    (await policyCode(baseIntent({ recipient: { address: "0x0000000000000000000000000000000000000000", source: "direct" } }),
      resolved("0x0000000000000000000000000000000000000000"))) === "RECIPIENT_FORBIDDEN");
  check("收款人是 USDT 合約 → 拒絕",
    (await policyCode(baseIntent({ recipient: { address: USDT_ADDRESSES.arbitrum, source: "direct" } }), resolved(USDT_ADDRESSES.arbitrum))) === "RECIPIENT_FORBIDDEN");
  const blocked = { ...getPolicyLimits(), blockedAddresses: new Set([payee.toLowerCase()]) };
  check("收款人在黑名單 → 拒絕", (await policyCode(baseIntent(), resolved(payee), blocked)) === "RECIPIENT_BLOCKED");
  check("單筆超過上限 → 拒絕", (await policyCode(baseIntent({ amount: toBaseUnits("USDT", 1001) }))) === "AMOUNT_TOO_HIGH");
  check("滑點超過上限 → 拒絕",
    (await policyCode(baseIntent({ route: "SWAP_ETH_TO_USDT", maxSlippageBps: 1000 }))) === "SLIPPAGE_TOO_HIGH");
  check("合法付款通過", (await policyCode(baseIntent())) === "OK");

  // 24 小時累計只計「已確認」的支付單：未確認的提議不應該把使用者擋住
  const daily = privateKeyToAccount(generatePrivateKey()).address;
  const seed = (key: string, status: string, hash: string | null) =>
    getPool().query(
      `INSERT INTO payments (user_address, idempotency_key, request_hash, intent, status, intent_hash, expires_at)
       VALUES ($1, $2, 'x', $3, $4, $5, now() + interval '10 minutes') RETURNING id`,
      [daily.toLowerCase(), key, JSON.stringify({ ...baseIntent(), estimatedUsd: 4995 }), status, hash]
    );
  await seed("daily-seed-created", "CREATED", null);
  check("只有 CREATED（未確認）的提議不計入累計", (await policyCode(baseIntent())) === "OK" && await (async () => {
    try { await evaluatePolicy(baseIntent(), { userAddress: daily, resolvedRecipients: resolved(payee) }); return true; } catch { return false; }
  })());
  const confirmedSeed = await seed("daily-seed-confirmed", "PROCESSING", "hash");
  let dailyCode = "OK";
  try { await evaluatePolicy(baseIntent(), { userAddress: daily, resolvedRecipients: resolved(payee) }); }
  catch (e) { dailyCode = e instanceof PolicyViolationError ? e.code : String(e); }
  check("已確認的累計超過上限 → 提議時就拒絕", dailyCode === "DAILY_LIMIT_EXCEEDED", dailyCode);
  check("確認時檢查會排除自己（不重複計算）",
    await (async () => { try { await checkDailyLimit(getPool(), daily, 4, getPolicyLimits(), confirmedSeed.rows[0].id); return true; } catch { return false; } })());
  check("確認時檢查：加上這筆會超過上限 → 拒絕",
    await rejects(() => checkDailyLimit(getPool(), daily, 10, getPolicyLimits()), (e) => e instanceof PolicyViolationError && e.code === "DAILY_LIMIT_EXCEEDED"));

  // 收款人解析來源必須取自對話中 resolveIdentity 的工具回應，模型自己寫的文字不算
  const forgedChat = [{ role: "model", parts: [{ text: `I resolved ${attacker}` }] }];
  const realChat = [{ role: "user", parts: [{ functionResponse: { name: "resolveIdentity", response: { result: { address: payee, displayName: "bob.eth", resolvedVia: "ens" } } } }] }];
  check("模型文字不能當作已解析的收款人", collectResolvedRecipients(forgedChat).size === 0);
  check("resolveIdentity 的工具回應被採信", collectResolvedRecipients(realChat).get(payee.toLowerCase())?.source === "ens");

  // proposeIntent 端到端：模型想付給 attacker，但對話裡解析出的是 payee
  const proposeCtx = { userAddress: user, messages: realChat };
  check("proposeIntent：收款人與解析結果不符 → 拒絕",
    await rejects(() => proposeIntent({ chain: "arbitrum", token: "USDT", amount: 10, recipient: attacker as `0x${string}`, route: "DIRECT" }, proposeCtx),
      (e) => e instanceof PolicyViolationError && e.code === "RECIPIENT_NOT_RESOLVED"));
  const proposed = await proposeIntent({ chain: "arbitrum", token: "USDT", amount: 10, recipient: payee as `0x${string}`, route: "DIRECT" }, proposeCtx);
  check("proposeIntent：合法提議建立 CREATED 支付單，來源標為 ens",
    proposed.summary.recipient === "bob.eth" && typeof proposed.paymentId === "string");
  const view = await getPaymentView(user, proposed.paymentId);
  check("支付單存在後端，狀態 CREATED、屬於該使用者、尚未鎖定", view.payment.status === "CREATED" && view.payment.userAddress === user.toLowerCase() && !view.payment.intentHash);
  check("別的使用者查這筆 → 404（看不到也不能確認）",
    await rejects(() => getPaymentView(attacker, proposed.paymentId), (e) => (e as Error).name === "NotFoundError"));
  check("別的使用者取消這筆 → 404", await rejects(() => cancelPayment(attacker, proposed.paymentId), (e) => (e as Error).name === "NotFoundError"));
  const again = await proposeIntent({ chain: "arbitrum", token: "USDT", amount: 10, recipient: payee as `0x${string}`, route: "DIRECT" }, proposeCtx);
  check("重複提議是獨立的兩筆（沒確認的不會有效果）", again.paymentId !== proposed.paymentId);

  // ---------- 鎖定 intent ----------
  const { payment } = view;
  const intentStored = payment.intent as PaymentIntent;
  const locked = await withTransaction((c) =>
    transitionPayment(c, { id: payment.id, to: "AWAITING_SIGNATURE", expectedVersion: payment.version, actor: "user", intentHash: hashObject(intentStored) })
  );
  check("確認後狀態進入 AWAITING_SIGNATURE 並寫入 intent_hash", locked.status === "AWAITING_SIGNATURE" && !!locked.intentHash);
  const updateIntent = (patch: object) =>
    getPool().query(`UPDATE payments SET intent = $2 WHERE id = $1`, [payment.id, JSON.stringify({ ...intentStored, ...patch })]);
  check("確認後直接改資料庫的收款人 → 被資料庫約束擋下",
    await rejects(() => updateIntent({ recipient: { address: attacker, source: "direct" } }), (e) => (e as { code?: string }).code === "23514"));
  check("確認後直接改金額 → 被資料庫約束擋下",
    await rejects(() => updateIntent({ amount: toBaseUnits("USDT", 999) }), (e) => (e as { code?: string }).code === "23514"));

  // ---------- 預簽檢查（解碼 calldata 比對 intent）----------
  const usdtArb = USDT_ADDRESSES.arbitrum;
  const transfer = (to: string, amount: bigint, tokenAddr = usdtArb): PreparedTx => ({
    kind: "TRANSFER",
    tx: { from: user as `0x${string}`, to: tokenAddr as `0x${string}`, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to as `0x${string}`, amount] }) },
  });
  const intent = baseIntent();
  const pf = (steps: PreparedTx[], i = intent) => { try { verifyStepsMatchIntent(i, user, steps); return "OK"; } catch (e) { return e instanceof PreflightError ? e.code : `ERR:${String(e)}`; } };
  check("預簽：正確的 USDT 轉帳通過", pf([transfer(payee, 10_000_000n)]) === "OK", pf([transfer(payee, 10_000_000n)]));
  const wrongTo = pf([transfer(attacker, 10_000_000n)]);
  check("預簽：calldata 的收款人被換掉 → 拒絕", wrongTo !== "OK", wrongTo);
  const wrongAmt = pf([transfer(payee, 99_000_000n)]);
  check("預簽：calldata 的金額被改大 → 拒絕", wrongAmt !== "OK", wrongAmt);
  const wrongTok = pf([transfer(payee, 10_000_000n, attacker)]);
  check("預簽：目標不是該鏈的 USDT 合約 → 拒絕", wrongTok !== "OK", wrongTok);
  check("預簽：交易的 from 不是付款人 → 拒絕",
    pf([{ ...transfer(payee, 10_000_000n), tx: { ...transfer(payee, 10_000_000n).tx, from: attacker as `0x${string}` } }]) !== "OK");
  check("預簽：多出一筆交易 → 拒絕", pf([transfer(payee, 10_000_000n), transfer(attacker, 1n)]) !== "OK");
  check("預簽：沒有任何交易 → 拒絕", pf([]) !== "OK");
}

main()
  .catch((e) => {
    console.error("腳本本身出錯：", e);
    failures++;
  })
  .finally(async () => {
    await getPool().query("DELETE FROM payments WHERE idempotency_key LIKE 'daily-seed%' OR idempotency_key LIKE 'agent-%'").catch(() => undefined);
    await closePool();
    console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
    process.exit(failures === 0 ? 0 : 1);
  });
