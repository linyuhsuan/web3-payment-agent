import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  DB_LOCK_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  DB_IDLE_TX_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
});

let txSettings: string | undefined;

/**
 * 每個 transaction 開始時用 SET LOCAL 設上限，只在這個 transaction 內有效：
 * - lock_timeout：等鎖太久就放棄（例如被卡住的 transaction 擋住），不讓請求一直佔著連線
 * - statement_timeout：單一查詢太久就取消
 * - idle_in_transaction_session_timeout：BEGIN 之後閒置太久（程式忘了 COMMIT）就斷線釋放鎖
 * 用 SET LOCAL 而不是連線參數：Neon 的 pooler（PgBouncer transaction mode）不接受啟動參數，
 * session 級的 SET 也會漏到別人借走的連線上。
 */
function transactionSettings(): string {
  if (!txSettings) {
    const env = envSchema.parse(process.env);
    txSettings =
      `SET LOCAL lock_timeout = ${env.DB_LOCK_TIMEOUT_MS}; ` +
      `SET LOCAL statement_timeout = ${env.DB_STATEMENT_TIMEOUT_MS}; ` +
      `SET LOCAL idle_in_transaction_session_timeout = ${env.DB_IDLE_TX_TIMEOUT_MS}`;
  }
  return txSettings;
}

let pool: Pool | undefined;

/**
 * 延遲建立連線池：沒有呼叫 DB 的程式路徑不需要 DATABASE_URL，
 * 所以現有的 agent / balances 功能在未設定資料庫時仍可啟動。
 */
export function getPool(): Pool {
  if (!pool) {
    const env = envSchema.parse(process.env);
    pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: env.DB_POOL_MAX,
    });
    pool.on("error", (err) => {
      console.error("[db] idle client error:", err.message);
    });
  }
  return pool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
) {
  return getPool().query<T>(text, params);
}

/**
 * 在單一資料庫交易內執行 fn；fn 丟出例外時 ROLLBACK。
 * 狀態機轉移、idempotency 寫入都應走這個函式。
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getPool().connect();
  // 借出中的連線若被伺服器斷開（idle_in_transaction 逾時、網路中斷），pg 會在 client 上發 'error' 事件。
  // pool.on('error') 只管閒置在池子裡的連線；沒有人接的話整個 process 會崩潰。
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken = err;
  };
  client.on("error", onError);
  try {
    await client.query(`BEGIN; ${transactionSettings()}`);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    if (!broken) {
      // ROLLBACK 失敗代表連線已經壞了：不要放回池子，也不要讓它蓋掉原本的錯誤
      await client.query("ROLLBACK").catch((e: Error) => {
        broken = e;
      });
    }
    throw err;
  } finally {
    client.off("error", onError);
    // 傳入錯誤會讓 pool 銷毀這條連線，而不是把壞掉的連線借給下一個請求
    client.release(broken);
  }
}

export async function checkDb(): Promise<boolean> {
  try {
    await query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}
