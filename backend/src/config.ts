import { z } from "zod";

/**
 * 驗證相關設定，延遲讀取：沒有走到登入的程式路徑不需要這些變數。
 * AUTH_ENFORCED=false 時維持舊行為（信任請求中的 walletAddress），只給前端尚未改版期間過渡使用，
 * 前端切換後預設應改為 true。
 */
const authSchema = z.object({
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  SIWE_DOMAIN: z.string().min(1, "SIWE_DOMAIN is required"),
  AUTH_ENFORCED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  JWT_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  NONCE_TTL_SECONDS: z.coerce.number().int().positive().default(300),
});

export type AuthConfig = z.infer<typeof authSchema>;

let cached: AuthConfig | undefined;

export function getAuthConfig(): AuthConfig {
  if (!cached) cached = authSchema.parse(process.env);
  return cached;
}

/** 是否強制驗證；不需要 JWT_SECRET 也能回答，避免「還沒設定密鑰就整個服務起不來」 */
export function isAuthEnforced(): boolean {
  return process.env.AUTH_ENFORCED === "true";
}

/** 測試與驗證腳本用：重設快取 */
export function resetConfigCache(): void {
  cached = undefined;
}
