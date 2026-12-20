import { query } from "../db/pool";
import { hashObject } from "../payments/hash";
import type { CacheEntry } from "./getSwapQuote";

/**
 * 報價儲存。有 DATABASE_URL 時存 PostgreSQL（重啟不遺失），否則退回記憶體。
 * 報價綁定使用者與參數：bound 內的每個欄位在建交易時都會逐項比對。
 */
const useDb = () => Boolean(process.env.DATABASE_URL);

const memory = new Map<string, CacheEntry>();
setInterval(() => {
  const now = Date.now();
  for (const [id, e] of memory) if (e.expiry < now) memory.delete(id);
}, 60_000).unref();

// bigint 不能直接序列化成 JSON
interface StoredBound extends Omit<CacheEntry["bound"], "maxAmountInRaw"> {
  maxAmountInRaw: string;
}

export async function saveQuote(id: string, entry: CacheEntry, chainId: number): Promise<void> {
  if (!useDb()) {
    memory.set(id, entry);
    return;
  }
  const bound: StoredBound = { ...entry.bound, maxAmountInRaw: entry.bound.maxAmountInRaw.toString() };
  await query(
    `INSERT INTO quotes (id, user_address, chain_id, params_hash, response, bound, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7 / 1000.0))`,
    [
      id,
      entry.bound.swapper.toLowerCase(),
      chainId,
      hashObject({ ...bound, swapper: bound.swapper.toLowerCase(), recipient: bound.recipient.toLowerCase() }),
      JSON.stringify({ result: entry.result, quoteResponse: entry.quoteResponse }),
      JSON.stringify(bound),
      entry.expiry,
    ]
  );
}

export async function loadQuote(id: string): Promise<CacheEntry | null> {
  if (!useDb()) {
    const e = memory.get(id);
    if (!e) return null;
    if (Date.now() > e.expiry) {
      memory.delete(id);
      return null;
    }
    return e;
  }
  const r = await query<{
    response: { result: CacheEntry["result"]; quoteResponse: unknown };
    bound: StoredBound;
    expires_at: Date;
  }>("SELECT response, bound, expires_at FROM quotes WHERE id = $1 AND expires_at > now()", [id]);
  if (r.rowCount === 0) return null;
  const row = r.rows[0];
  return {
    result: row.response.result,
    quoteResponse: row.response.quoteResponse,
    bound: { ...row.bound, maxAmountInRaw: BigInt(row.bound.maxAmountInRaw) },
    expiry: row.expires_at.getTime(),
  };
}

/** 清掉過期報價 */
export async function purgeExpiredQuotes(): Promise<number> {
  if (!useDb()) return 0;
  const r = await query("DELETE FROM quotes WHERE expires_at < now() - interval '1 hour'");
  return r.rowCount ?? 0;
}
