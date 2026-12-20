import { generateSiweNonce, parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { SignJWT, jwtVerify } from "jose";
import { getAddress, isAddress } from "viem";
import { getAuthConfig } from "../config";
import { query } from "../db/pool";
import { getClient } from "../web3/providers";
import { CHAIN_IDS } from "../web3/providers";
import { SUPPORTED_CHAINS } from "../web3/constants";
import { AppError } from "../middleware/errors";

const ISSUER = "payagent";

/** 簽發一次性 nonce，存資料庫並設到期時間 */
export async function issueNonce(): Promise<{ nonce: string; expiresAt: Date }> {
  const { NONCE_TTL_SECONDS } = getAuthConfig();
  const nonce = generateSiweNonce();
  const expiresAt = new Date(Date.now() + NONCE_TTL_SECONDS * 1000);
  await query("INSERT INTO auth_nonces (nonce, expires_at) VALUES ($1, $2)", [nonce, expiresAt]);
  return { nonce, expiresAt };
}

/**
 * 驗證 SIWE 訊息與簽章，成功回傳 JWT。檢查順序（任何一步失敗都拒絕）：
 * 1. 訊息格式、網域、時間窗（viem validateSiweMessage）
 * 2. nonce 存在、未過期、尚未使用，並以單一 UPDATE 原子地標記為已用（併發重放只有一次成功）
 * 3. 簽章（EOA 以 ecrecover，智慧合約錢包走 ERC-1271）
 */
export async function verifySiwe(
  message: string,
  signature: `0x${string}`
): Promise<{ token: string; address: string; expiresAt: Date }> {
  const cfg = getAuthConfig();

  const parsed = parseSiweMessage(message);
  if (!parsed.address || !parsed.nonce || !parsed.chainId) {
    throw new AppError(400, "Malformed SIWE message");
  }
  const valid = validateSiweMessage({ message: parsed, domain: cfg.SIWE_DOMAIN });
  if (!valid) throw new AppError(401, "SIWE message is invalid, expired or for a different domain");

  const consumed = await query(
    `UPDATE auth_nonces SET used_at = now()
      WHERE nonce = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING nonce`,
    [parsed.nonce]
  );
  if (consumed.rowCount !== 1) throw new AppError(401, "Nonce is unknown, expired or already used");

  // 簽章驗證用訊息所指的鏈；不在支援清單內就退回以太坊主網（EOA 驗證不需要 RPC）
  const chainName =
    SUPPORTED_CHAINS.find((c) => CHAIN_IDS[c] === parsed.chainId) ?? "ethereum";
  const ok = await getClient(chainName).verifySiweMessage({
    message,
    signature,
    domain: cfg.SIWE_DOMAIN,
    nonce: parsed.nonce,
  });
  if (!ok) throw new AppError(401, "Signature verification failed");

  const address = getAddress(parsed.address).toLowerCase();
  const expiresAt = new Date(Date.now() + cfg.JWT_TTL_SECONDS * 1000);
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(address)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(new TextEncoder().encode(cfg.JWT_SECRET));

  return { token, address, expiresAt };
}

/** 驗證 Bearer token，回傳地址（小寫）；無效或過期回傳 null */
export async function verifyToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(getAuthConfig().JWT_SECRET), {
      issuer: ISSUER,
      algorithms: ["HS256"],
    });
    const sub = payload.sub;
    return sub && isAddress(sub) ? sub.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** 清理已過期的 nonce（由 Watcher 或定時工作呼叫） */
export async function purgeExpiredNonces(): Promise<number> {
  const r = await query("DELETE FROM auth_nonces WHERE expires_at < now() - interval '1 day'");
  return r.rowCount ?? 0;
}
