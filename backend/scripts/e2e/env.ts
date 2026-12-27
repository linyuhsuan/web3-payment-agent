// 必須是 fork.ts 的第一個 import：import 會被提升，環境變數要在其他模組載入前設好
import "dotenv/config";

export const FORK_PORT = Number(process.env.E2E_FORK_PORT ?? 8546);
export const FORK_RPC = `http://127.0.0.1:${FORK_PORT}`;

// 只把 Arbitrum 指到本機 fork；其他鏈不會被用到
process.env.RPC_URL_ARBITRUM = FORK_RPC;
process.env.DATABASE_URL ??= "postgresql://payagent:payagent@localhost:5440/payagent";
process.env.JWT_SECRET ??= "e2e-secret-e2e-secret-e2e-secret-0000000";
process.env.SIWE_DOMAIN = "localhost:5173";
process.env.AUTH_RATE_LIMIT_PER_MIN = "10000";
process.env.PAYMENT_RATE_LIMIT_PER_MIN = "10000";
