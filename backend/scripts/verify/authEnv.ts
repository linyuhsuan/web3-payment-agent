// 必須是 auth.ts 第一個 import：import 會被提升，環境變數要在其他模組載入前就設好
import "dotenv/config";
process.env.DATABASE_URL ??= "postgresql://payagent:payagent@localhost:5440/payagent";
process.env.JWT_SECRET = "verify-secret-verify-secret-verify-secret-0000";
process.env.SIWE_DOMAIN = "localhost:5173";
process.env.AUTH_ENFORCED = "true";
// 邏輯檢查會在一分鐘內打很多次 /auth；調高上限，限流本身在腳本最後單獨驗證
process.env.AUTH_RATE_LIMIT_PER_MIN = "10000";
process.env.PAYMENT_RATE_LIMIT_PER_MIN = "10000";
