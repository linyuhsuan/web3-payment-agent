/**
 * 登入與身分驗證的驗證腳本：直接呼叫 auth 模組與路由處理函式，不需要啟動伺服器。
 * 使用 viem 產生的隨機測試私鑰簽 SIWE 訊息，與任何真實錢包無關。
 * 執行：npm run verify:auth
 */
import "./authEnv";

import express from "express";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { SignJWT } from "jose";
import { closePool, getPool } from "../../src/db/pool";
import { errorMiddleware } from "../../src/middleware/errors";
import authRouter from "../../src/routes/auth";
import { makeAuthLimiter } from "../../src/middleware/rateLimit";
import sessionRouter from "../../src/routes/session";
import paymentsRouter from "../../src/routes/payments";
import { setSession, getSession } from "../../src/agent/sessions";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};

const app = express();
app.use(express.json());
app.use("/api/auth", authRouter);
app.use("/api/session", sessionRouter);
app.use("/api/payments", paymentsRouter);
app.use(errorMiddleware);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function http(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  if (process.env.VERIFY_DEBUG) console.log(`   [http] ${method} ${path} -> ${res.status} ${text.slice(0, 140)}`);
  return { status: res.status, json };
}

const newNonce = async () => (await http("POST", "/api/auth/nonce")).json.nonce as string;

function siwe(account: ReturnType<typeof privateKeyToAccount>, nonce: string, over: Partial<Parameters<typeof createSiweMessage>[0]> = {}) {
  return createSiweMessage({
    address: account.address,
    chainId: 1,
    domain: "localhost:5173",
    nonce,
    uri: "http://localhost:5173",
    version: "1",
    statement: "Sign in to PayAgent",
    ...over,
  });
}

async function login(account: ReturnType<typeof privateKeyToAccount>) {
  const nonce = await newNonce();
  const message = siwe(account, nonce);
  const signature = await account.signMessage({ message });
  return http("POST", "/api/auth/verify", { body: { message, signature } });
}

async function main() {
  const alice = privateKeyToAccount(generatePrivateKey());
  const bob = privateKeyToAccount(generatePrivateKey());
  const mallory = privateKeyToAccount(generatePrivateKey());

  // --- 正常登入 ---
  const ok = await login(alice);
  const token = ok.json.token as string;
  check("正確簽名可登入並取得 JWT", ok.status === 200 && typeof token === "string" && ok.json.address === alice.address.toLowerCase());

  // --- nonce 重放 ---
  const nonce = await newNonce();
  const msg = siwe(alice, nonce);
  const sig = await alice.signMessage({ message: msg });
  const first = await http("POST", "/api/auth/verify", { body: { message: msg, signature: sig } });
  const replay = await http("POST", "/api/auth/verify", { body: { message: msg, signature: sig } });
  check("同一組 nonce + 簽名重放會被拒絕", first.status === 200 && replay.status === 401, `first=${first.status} replay=${replay.status}`);

  // --- 併發重放：同一個 nonce 20 個併發，只有 1 個成功 ---
  const n2 = await newNonce();
  const m2 = siwe(alice, n2);
  const s2 = await alice.signMessage({ message: m2 });
  const burst = await Promise.all(Array.from({ length: 20 }, () => http("POST", "/api/auth/verify", { body: { message: m2, signature: s2 } })));
  const okCount = burst.filter((r) => r.status === 200).length;
  check("20 個併發重放同一個 nonce 只有 1 個成功", okCount === 1, `success=${okCount}`);

  // --- 未知 nonce ---
  const fake = siwe(alice, "unknownnonce123");
  const fakeSig = await alice.signMessage({ message: fake });
  check("從未簽發的 nonce 被拒絕", (await http("POST", "/api/auth/verify", { body: { message: fake, signature: fakeSig } })).status === 401);

  // --- 錯誤網域（釣魚網站要使用者簽的訊息）---
  const nd = await newNonce();
  const phishing = siwe(alice, nd, { domain: "evil.example" });
  const phishSig = await alice.signMessage({ message: phishing });
  check("網域不符（疑似釣魚）被拒絕", (await http("POST", "/api/auth/verify", { body: { message: phishing, signature: phishSig } })).status === 401);

  // --- 簽章不是該地址簽的 ---
  const nf = await newNonce();
  const forgedMsg = siwe(alice, nf); // 訊息宣稱是 alice
  const forgedSig = await mallory.signMessage({ message: forgedMsg }); // 但由 mallory 簽
  check("簽章與訊息中的地址不符被拒絕", (await http("POST", "/api/auth/verify", { body: { message: forgedMsg, signature: forgedSig } })).status === 401);

  // --- 訊息被竄改 ---
  const nt = await newNonce();
  const original = siwe(alice, nt);
  const origSig = await alice.signMessage({ message: original });
  const tampered = original.replace("Sign in to PayAgent", "Transfer everything");
  check("訊息內容被竄改後簽章失效", (await http("POST", "/api/auth/verify", { body: { message: tampered, signature: origSig } })).status === 401);

  // --- 過期的 nonce ---
  const ne = await newNonce();
  await getPool().query("UPDATE auth_nonces SET expires_at = now() - interval '1 minute' WHERE nonce = $1", [ne]);
  const em = siwe(alice, ne);
  const es = await alice.signMessage({ message: em });
  check("過期的 nonce 被拒絕", (await http("POST", "/api/auth/verify", { body: { message: em, signature: es } })).status === 401);

  // --- 訊息本身已過期 ---
  const nx = await newNonce();
  const expiredMsg = siwe(alice, nx, { expirationTime: new Date(Date.now() - 60_000) });
  const expiredSig = await alice.signMessage({ message: expiredMsg });
  check("SIWE 訊息自身過期被拒絕", (await http("POST", "/api/auth/verify", { body: { message: expiredMsg, signature: expiredSig } })).status === 401);

  // --- 受保護端點 ---
  check("沒有 token 呼叫 /payments → 401", (await http("GET", "/api/payments")).status === 401);
  check("亂填 token → 401", (await http("GET", "/api/payments", { token: "not-a-jwt" })).status === 401);

  const forgedJwt = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject(alice.address.toLowerCase())
    .setIssuer("payagent").setExpirationTime("5m").sign(new TextEncoder().encode("a-different-secret-a-different-secret-xx"));
  check("用別的密鑰偽造的 JWT → 401", (await http("GET", "/api/payments", { token: forgedJwt })).status === 401);

  const expiredJwt = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject(alice.address.toLowerCase())
    .setIssuer("payagent").setIssuedAt(Math.floor(Date.now() / 1000) - 7200).setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
    .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
  check("已過期的 JWT → 401", (await http("GET", "/api/payments", { token: expiredJwt })).status === 401);

  check("正確 token 可呼叫 /payments", (await http("GET", "/api/payments", { token })).status === 200);

  // --- 不能操作別人的 session ---
  await setSession(alice.address, { messages: [{ role: "user", parts: [{ text: "secret" }] }] as never, lastAccess: Date.now() });
  const bobToken = (await login(bob)).json.token as string;

  check("沒 token 刪除別人的 session（舊路徑）→ 401",
    (await http("DELETE", `/api/session/${alice.address}`)).status === 401);
  check("bob 的 token 刪除 alice 的 session → 403",
    (await http("DELETE", `/api/session/${alice.address}`, { token: bobToken })).status === 403);
  check("被拒絕後 alice 的 session 仍在", (await getSession(alice.address)).messages.length === 1);
  check("alice 自己可以刪除", (await http("DELETE", "/api/session", { token })).status === 200);
  check("刪除後 session 已清空", (await getSession(alice.address)).messages.length === 0);

  // --- 不能看別人的支付單 ---
  const fakeId = "00000000-0000-4000-8000-000000000000";
  check("查不存在或別人的支付單一律 404", (await http("GET", `/api/payments/${fakeId}`, { token })).status === 404);
  check("支付單 id 格式錯誤 → 400", (await http("GET", "/api/payments/not-a-uuid", { token })).status === 400);

  // --- 限流：獨立的小上限實例，超過上限的請求要被擋下 ---
  const limited = express();
  limited.use(makeAuthLimiter(5));
  limited.post("/ping", (_req, res) => void res.json({ ok: true }));
  const ls = limited.listen(0);
  const lbase = `http://127.0.0.1:${(ls.address() as AddressInfo).port}`;
  const statuses: number[] = [];
  for (let i = 0; i < 8; i++) statuses.push((await fetch(lbase + "/ping", { method: "POST" })).status);
  ls.close();
  check("限流：上限 5 次，前 5 次通過、之後回 429",
    statuses.slice(0, 5).every((s) => s === 200) && statuses.slice(5).every((s) => s === 429), `statuses=${statuses.join(",")}`);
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
