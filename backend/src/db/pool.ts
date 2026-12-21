import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
});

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
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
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
