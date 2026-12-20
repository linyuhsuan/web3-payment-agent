import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import type { Request } from "express";

const json429 = { error: "Too many requests, please slow down." };

function envLimit(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 登入相關端點：依 IP 限制，防止暴力嘗試與 nonce 灌爆資料庫 */
export function makeAuthLimiter(limit = envLimit("AUTH_RATE_LIMIT_PER_MIN", 20)) {
  return rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: json429,
    keyGenerator: (req: Request) => ipKeyGenerator(req.ip ?? ""),
  });
}
export const authLimiter = makeAuthLimiter();

/**
 * Agent 對話會呼叫 LLM（有成本）：登入後依「使用者地址」限制，未識別時才用 IP。
 * 在路由內先 resolveUser 再套用，所以 key 取的是已驗證的地址。
 */
export const agentLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: envLimit("AGENT_RATE_LIMIT_PER_10MIN", 30),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: json429,
  keyGenerator: (req: Request) => req.userAddress ?? ipKeyGenerator(req.ip ?? ""),
});

/** 支付相關端點 */
export const paymentLimiter = rateLimit({
  windowMs: 60_000,
  limit: envLimit("PAYMENT_RATE_LIMIT_PER_MIN", 60),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: json429,
  keyGenerator: (req: Request) => req.userAddress ?? ipKeyGenerator(req.ip ?? ""),
});
