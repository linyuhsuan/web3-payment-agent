/**
 * 真實合約上的端到端測試：在本機 fork Arbitrum 主網（Anvil），用真的 USDT 合約跑完整付款流程。
 * 腳本扮演前端：SIWE 登入 → 提議 → 確認 → 要求簽名 → 用測試私鑰簽名並送上鏈 → 回報 txHash，
 * 再由 Watcher 的處理邏輯（viemChainReader 指向 fork）追蹤到 COMPLETED。
 * 情境：正常付款、簽了沒回報、同錢包兩筆、revert、加速、取消、reorg。
 *
 * 需要：Foundry（anvil 在 PATH 或 ~/.foundry/bin）、.env 的 ALCHEMY_API_KEY（或 E2E_FORK_URL）、
 *       Postgres 已套用 migration（npm run db:up && npm run migrate:up）
 * 執行：npm run e2e:fork
 * 不會花任何真錢：所有交易只存在本機的 fork 上。
 */
import { FORK_PORT, FORK_RPC } from "./env";

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import {
  createTestClient,
  erc20Abi,
  http,
  keccak256,
  parseUnits,
  publicActions,
  walletActions,
  type Address,
  type Hex,
} from "viem";
import { arbitrum } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { closePool, getPool } from "../../src/db/pool";
import { errorMiddleware } from "../../src/middleware/errors";
import authRouter from "../../src/routes/auth";
import paymentsRouter from "../../src/routes/payments";
import { proposeIntent } from "../../src/payments/propose";
import { getPayment, getSteps, type PaymentStep } from "../../src/payments/repository";
import { viemChainReader } from "../../src/watcher/chain";
import { processStep, type StepOutcome } from "../../src/watcher/process";
import { reconcileCompletedPayments } from "../../src/payments/maintenance";
import { USDT_ADDRESSES } from "../../src/web3/constants";

const USDT = USDT_ADDRESSES.arbitrum as Address;
const USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as Address;
const UNIV3_FACTORY = "0x1F98431c8aD98523631AE4a59f267346ea31F984" as Address;
const FINALITY_DEPTH = 70; // Anvil 的 finalized = latest - 64

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

/* ------------------------------ Anvil ------------------------------ */

function anvilBinary(): string {
  const local = join(homedir(), ".foundry", "bin", "anvil");
  return existsSync(local) ? local : "anvil";
}

async function startFork(): Promise<ChildProcess> {
  const forkUrl =
    process.env.E2E_FORK_URL ??
    (process.env.ALCHEMY_API_KEY ? `https://arb-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}` : undefined);
  if (!forkUrl) throw new Error("需要 ALCHEMY_API_KEY 或 E2E_FORK_URL 才能 fork Arbitrum");
  const child = spawn(anvilBinary(), ["--fork-url", forkUrl, "--port", String(FORK_PORT), "--silent"], { stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(FORK_RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      });
      if (r.ok) return child;
    } catch {
      /* 還沒起來 */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error("Anvil 30 秒內沒有啟動");
}

const chain = createTestClient({ chain: arbitrum, mode: "anvil", transport: http(FORK_RPC) })
  .extend(publicActions)
  .extend(walletActions);

const user = privateKeyToAccount(generatePrivateKey());
const usdtOf = (a: Address) => chain.readContract({ address: USDT, abi: erc20Abi, functionName: "balanceOf", args: [a] });

/** 假冒 Uniswap USDC/USDT pool（持有大量 USDT）轉 USDT 給測試帳號 */
async function fundUsdt(to: Address, amount: bigint) {
  const pool = await chain.readContract({
    address: UNIV3_FACTORY,
    abi: [{ type: "function", name: "getPool", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }, { type: "uint24" }], outputs: [{ type: "address" }] }],
    functionName: "getPool",
    args: [USDC, USDT, 100],
  });
  await chain.impersonateAccount({ address: pool });
  await chain.setBalance({ address: pool, value: parseUnits("1", 18) });
  const hash = await chain.writeContract({ account: pool, chain: arbitrum, address: USDT, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
  await chain.waitForTransactionReceipt({ hash });
  await chain.stopImpersonatingAccount({ address: pool });
}

/* --------------------------- 後端（同一個 process） --------------------------- */

const app = express();
app.use(express.json());
app.use("/api/auth", authRouter);
app.use("/api/payments", paymentsRouter);
app.use(errorMiddleware);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
let token = "";

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, json };
}

async function login() {
  const { json } = await api("POST", "/api/auth/nonce");
  const message = createSiweMessage({
    address: user.address,
    chainId: arbitrum.id,
    domain: "localhost:5173",
    nonce: json.nonce,
    uri: "http://localhost:5173",
    version: "1",
    statement: "Sign in to PayAgent",
  });
  const signature = await user.signMessage({ message });
  const r = await api("POST", "/api/auth/verify", { message, signature });
  if (r.status !== 200) throw new Error(`登入失敗：${JSON.stringify(r.json)}`);
  token = r.json.token;
}

/* ------------------------------ 前端會做的事 ------------------------------ */

/** 模型提議（直接呼叫，不經過 LLM，結果穩定）→ 使用者確認 */
async function proposeAndConfirm(amount: number) {
  const payee = privateKeyToAccount(generatePrivateKey()).address;
  const chat = [
    { role: "user", parts: [{ functionResponse: { name: "resolveIdentity", response: { result: { address: payee, displayName: payee, resolvedVia: "direct" } } } }] },
  ];
  const proposed = await proposeIntent(
    { chain: "arbitrum", token: "USDT", amount, recipient: payee, route: "DIRECT" },
    { userAddress: user.address, messages: chat }
  );
  const confirmed = await api("POST", `/api/payments/${proposed.paymentId}/confirm`);
  if (confirmed.status !== 200) throw new Error(`確認失敗：${JSON.stringify(confirmed.json)}`);
  return { paymentId: proposed.paymentId as string, payee };
}

interface TxRequest {
  to: Address;
  data: Hex;
  value: string;
  nonce: number;
}

async function requestSignature(paymentId: string, step = 0) {
  return api("POST", `/api/payments/${paymentId}/steps/${step}/signing`);
}

/** 錢包簽名：一定使用後端給的 nonce */
async function sign(tx: TxRequest, opts: { gas?: bigint; feeMultiplier?: bigint } = {}) {
  const req = await chain.prepareTransactionRequest({
    account: user,
    chain: arbitrum,
    to: tx.to,
    data: tx.data,
    value: BigInt(tx.value),
    nonce: tx.nonce,
    gas: opts.gas,
  });
  if (opts.feeMultiplier && req.maxFeePerGas && req.maxPriorityFeePerGas) {
    req.maxFeePerGas *= opts.feeMultiplier;
    req.maxPriorityFeePerGas = req.maxPriorityFeePerGas * opts.feeMultiplier + 1n;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = await user.signTransaction(req as any);
  return { raw, hash: keccak256(raw), gas: req.gas as bigint };
}

/** 送出已簽名的交易；自動出塊時等到上鏈（Anvil 的打包是非同步的），手動出塊的情境傳 wait=false */
async function send(raw: Hex, wait = true) {
  const hash = await chain.sendRawTransaction({ serializedTransaction: raw });
  if (wait) await chain.waitForTransactionReceipt({ hash, pollingInterval: 100 });
  return hash;
}
const report = (paymentId: string, hash: string, step = 0) =>
  api("POST", `/api/payments/${paymentId}/steps/${step}/submitted`, { txHash: hash });

/* ------------------------------ Watcher ------------------------------ */

/** 對這筆支付單的進行中步驟各跑一輪 Watcher 邏輯（與常駐 Watcher 相同的 processStep） */
async function watchOnce(paymentId: string, includeSigning = false): Promise<StepOutcome[]> {
  const out: StepOutcome[] = [];
  for (const s of await getSteps(getPool(), paymentId)) {
    const active = ["UNKNOWN", "SUBMITTED", "CONFIRMED"].includes(s.status) || (includeSigning && s.status === "SIGNING");
    if (active) {
      const o = await processStep(s, viemChainReader);
      if (process.env.E2E_DEBUG) {
        const r = s.txHash ? await chain.getTransactionReceipt({ hash: s.txHash as Hex }).catch(() => null) : null;
        console.log(`   [watch] ${s.status} v${s.version} hash=${s.txHash?.slice(0, 10)} receipt=${r ? r.status + "@" + r.blockNumber : "none"} -> ${o}`);
      }
      out.push(o);
    }
  }
  return out;
}

const step0 = async (paymentId: string): Promise<PaymentStep> => (await getSteps(getPool(), paymentId))[0];
const status = async (paymentId: string) => (await getPayment(getPool(), paymentId))!.status;
const issueCount = async (paymentId: string, kind: string) =>
  (await getPool().query("SELECT count(*)::int AS n FROM reconciliation_issues WHERE payment_id = $1 AND kind = $2", [paymentId, kind]))
    .rows[0].n as number;

async function finalize(paymentId: string) {
  await chain.mine({ blocks: FINALITY_DEPTH });
  await watchOnce(paymentId);
}

/* ------------------------------ 情境 ------------------------------ */

async function happyPath() {
  const { paymentId, payee } = await proposeAndConfirm(10);
  const sig = await requestSignature(paymentId);
  const tx = sig.json.transaction as TxRequest;
  check("確認後拿到真實的 USDT transfer 交易，目標是 USDT 合約", sig.status === 200 && tx.to.toLowerCase() === USDT.toLowerCase());

  const { raw, hash } = await sign(tx);
  await send(raw);
  const r = await report(paymentId, hash);
  check("送上鏈並回報 txHash → SUBMITTED，支付單 PROCESSING", r.json.step?.status === "SUBMITTED" && (await status(paymentId)) === "PROCESSING");

  const o1 = await watchOnce(paymentId);
  const s = await step0(paymentId);
  check("Watcher 讀真實 receipt、比對內容 → CONFIRMED", o1[0] === "confirmed" && s.status === "CONFIRMED" && s.blockHash !== null, `outcome=${o1}`);

  await finalize(paymentId);
  check("區塊 finalized → FINALIZED、支付單 COMPLETED", (await step0(paymentId)).status === "FINALIZED" && (await status(paymentId)) === "COMPLETED");
  check("收款人真的收到 10 USDT（讀鏈上餘額）", (await usdtOf(payee)) === parseUnits("10", 6), `balance=${await usdtOf(payee)}`);

  const rec = await reconcileCompletedPayments(viemChainReader, { paymentIds: [paymentId] });
  check("完成後對帳：從真實的 USDT Transfer 事件確認收款人收到 10 USDT", rec.ok === 1 && rec.mismatched === 0, JSON.stringify(rec));
}

async function unreportedAndWalletBusy() {
  const a = await proposeAndConfirm(5);
  const b = await proposeAndConfirm(6);
  const sigA = await requestSignature(a.paymentId);
  const sigB = await requestSignature(b.paymentId);
  check("同錢包同鏈已有一筆在簽名，另一筆要求簽名 → 409 WALLET_BUSY", sigB.status === 409 && sigB.json.code === "WALLET_BUSY", `status=${sigB.status}`);

  const { raw, hash } = await sign(sigA.json.transaction);
  await send(raw); // 送出但不回報（例如使用者關掉了頁面）
  const o = await watchOnce(a.paymentId, true);
  const s = await step0(a.paymentId);
  check("簽了沒回報：Watcher 用 from + nonce 在真實區塊裡找回交易 → SUBMITTED", o[0] === "submitted" && s.txHash === hash, `outcome=${o}`);
  await watchOnce(a.paymentId);
  await finalize(a.paymentId);
  check("找回後繼續追蹤到 COMPLETED", (await status(a.paymentId)) === "COMPLETED");

  const sigB2 = await requestSignature(b.paymentId);
  check("前一筆結束後，另一筆可以要求簽名", sigB2.status === 200);
  const tb = await sign(sigB2.json.transaction);
  await send(tb.raw);
  await report(b.paymentId, tb.hash);
  await watchOnce(b.paymentId);
  await finalize(b.paymentId);
  check("第二筆也完成", (await status(b.paymentId)) === "COMPLETED");
}

async function reverted() {
  const { paymentId } = await proposeAndConfirm(10);
  // 確認之後、送出之前把 USDT 全部轉走 → 交易上鏈會 revert
  const all = await usdtOf(user.address);
  const drain = await sign({
    to: USDT,
    data: (await import("viem")).encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: ["0x000000000000000000000000000000000000dEaD", all] }),
    value: "0",
    nonce: await chain.getTransactionCount({ address: user.address, blockTag: "pending" }),
  });
  await send(drain.raw);

  const sig = await requestSignature(paymentId);
  const { raw, hash } = await sign(sig.json.transaction, { gas: 200_000n }); // 指定 gas，否則估 gas 就會失敗、送不出去
  await send(raw);
  await report(paymentId, hash);
  const o = await watchOnce(paymentId);
  check("餘額不足的轉帳在真實合約上 revert → REVERTED、支付單 FAILED", o[0] === "reverted" && (await status(paymentId)) === "FAILED", `outcome=${o}`);
  await fundUsdt(user.address, parseUnits("200", 6));
}

async function speedUp() {
  const { paymentId, payee } = await proposeAndConfirm(7);
  const sig = await requestSignature(paymentId);
  await chain.setAutomine(false);
  const original = await sign(sig.json.transaction);
  await send(original.raw, false);
  await report(paymentId, original.hash);
  // 同 nonce、同內容、更高的手續費；gas limit 沿用原交易（錢包加速的做法）。
  // 不能重新估：原交易還在 pending，估出來的值會以「收款人已有餘額」計算而偏低，上鏈時 out-of-gas
  const faster = await sign(sig.json.transaction, { feeMultiplier: 2n, gas: original.gas });
  await send(faster.raw, false);
  await chain.mine({ blocks: 1 });
  await chain.setAutomine(true);

  const o1 = await watchOnce(paymentId);
  const s = await step0(paymentId);
  check("加速：原 hash 消失、同 nonce 的新交易上鏈 → 換成新 hash 繼續追", o1[0] === "replaced" && s.txHash === faster.hash, `outcome=${o1}`);
  await watchOnce(paymentId);
  await finalize(paymentId);
  check("加速後完成，收款人收到 7 USDT", (await status(paymentId)) === "COMPLETED" && (await usdtOf(payee)) === parseUnits("7", 6));
}

async function cancelled() {
  const { paymentId, payee } = await proposeAndConfirm(8);
  const sig = await requestSignature(paymentId);
  const tx = sig.json.transaction as TxRequest;
  await chain.setAutomine(false);
  const original = await sign(tx);
  await send(original.raw, false);
  await report(paymentId, original.hash);
  const cancel = await sign({ to: user.address, data: "0x", value: "0", nonce: tx.nonce }, { feeMultiplier: 2n });
  await send(cancel.raw, false);
  await chain.mine({ blocks: 1 });
  await chain.setAutomine(true);

  const o = await watchOnce(paymentId);
  check(
    "取消：同 nonce 換成轉給自己的空交易 → REVERTED、開 REPLACED_BY_OTHER_TX、支付單 FAILED",
    o[0] === "replaced_by_other" && (await status(paymentId)) === "FAILED" && (await issueCount(paymentId, "REPLACED_BY_OTHER_TX")) === 1,
    `outcome=${o}`
  );
  check("收款人沒有收到錢", (await usdtOf(payee)) === 0n);
}

async function reorg() {
  const { paymentId, payee } = await proposeAndConfirm(9);
  const sig = await requestSignature(paymentId);
  const snapshot = await chain.snapshot();
  const { raw, hash } = await sign(sig.json.transaction);
  await send(raw);
  await report(paymentId, hash);
  await watchOnce(paymentId);
  const before = await step0(paymentId);
  check("reorg 前：CONFIRMED", before.status === "CONFIRMED");

  await chain.revert({ id: snapshot }); // 鏈退回送出前（交易所在的區塊被換掉）
  await chain.mine({ blocks: 2 });
  const o = await watchOnce(paymentId);
  const after = await step0(paymentId);
  check("reorg：receipt 不見了 → 退回 SUBMITTED、清空區塊", o[0] === "reorg" && after.status === "SUBMITTED" && after.blockHash === null, `outcome=${o}`);

  await send(raw); // 同一筆已簽名的交易被重新打包
  await watchOnce(paymentId);
  const again = await step0(paymentId);
  check("重新上鏈 → 再次 CONFIRMED，記下新的區塊", again.status === "CONFIRMED" && again.blockHash !== before.blockHash);
  await finalize(paymentId);
  const done = await step0(paymentId);
  check("FINALIZED 時確認數已更新且為正數", done.confirmations >= FINALITY_DEPTH, `confirmations=${done.confirmations}`);
  check("reorg 後仍正確完成，收款人收到 9 USDT", (await status(paymentId)) === "COMPLETED" && (await usdtOf(payee)) === parseUnits("9", 6));
}

/* ------------------------------ main ------------------------------ */

async function main() {
  console.log(`啟動 Arbitrum fork（port ${FORK_PORT}）…`);
  const anvil = await startFork();
  try {
    console.log(`fork 區塊高度 ${await chain.getBlockNumber()}，測試帳號 ${user.address}\n`);
    await chain.setBalance({ address: user.address, value: parseUnits("10", 18) });
    await fundUsdt(user.address, parseUnits("200", 6));
    await login();

    for (const [name, fn] of [
      ["正常付款", happyPath],
      ["簽了沒回報、同錢包兩筆", unreportedAndWalletBusy],
      ["revert", reverted],
      ["加速", speedUp],
      ["取消", cancelled],
      ["reorg", reorg],
    ] as const) {
      console.log(`--- ${name}`);
      try {
        await fn();
      } catch (e) {
        failures++;
        console.log(`FAIL  ${name} 執行中出錯：${(e as Error).message}`);
        await chain.setAutomine(true).catch(() => undefined);
      }
    }
  } finally {
    anvil.kill();
  }
}

main()
  .catch((e) => {
    console.error("腳本本身出錯：", e);
    failures++;
  })
  .finally(async () => {
    server.close();
    await closePool();
    console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
    process.exit(failures === 0 ? 0 : 1);
  });
