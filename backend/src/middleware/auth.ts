import type { Request } from "express";
import { isAddress } from "viem";
import { isAuthEnforced } from "../config";
import { verifyToken } from "../auth/siwe";
import { AppError } from "./errors";

declare module "express-serve-static-core" {
  interface Request {
    /** 已驗證的使用者地址（小寫）；由 resolveUser 設定 */
    userAddress?: string;
  }
}

/**
 * 決定「這個請求是誰發的」，一律以驗證後的結果為準：
 * - 帶 Bearer token：驗證簽章與到期；token 內的地址就是身分。
 *   若請求同時帶了 walletAddress 且與 token 不符 → 403，不採信請求內容。
 * - 沒帶 token：AUTH_ENFORCED=true 一律 401。
 *   過渡期（AUTH_ENFORCED 未開）才退回舊行為，採信請求中的 walletAddress，並記警告。
 */
export async function resolveUser(req: Request, claimedAddress?: unknown): Promise<string> {
  const header = req.headers.authorization;
  if (header !== undefined) {
    const m = /^Bearer\s+(.+)$/i.exec(header);
    const address = m ? await verifyToken(m[1]) : null;
    if (!address) throw new AppError(401, "Invalid or expired token");
    if (claimedAddress !== undefined && String(claimedAddress).toLowerCase() !== address) {
      throw new AppError(403, "walletAddress does not match the authenticated address");
    }
    req.userAddress = address;
    return address;
  }

  if (isAuthEnforced()) throw new AppError(401, "Authentication required");

  if (typeof claimedAddress === "string" && isAddress(claimedAddress)) {
    console.warn("[auth] unauthenticated request accepted (AUTH_ENFORCED is off)");
    req.userAddress = claimedAddress.toLowerCase();
    return req.userAddress;
  }
  throw new AppError(401, "Authentication required");
}
