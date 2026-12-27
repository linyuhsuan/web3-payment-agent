/**
 * 讀取類外部呼叫的重試：指數退避 + 隨機抖動（jitter）+ 最大次數，伺服器給了 Retry-After 就照它等。
 * 只用在「重做一次也沒有副作用」的呼叫（報價、查授權、查餘額）。
 * 送交易絕對不走這裡：重送交易靠 3a 的 idempotency 與 3b 的 nonce 追蹤處理，盲目重試可能付兩次。
 *
 * RPC 讀取不需要用這個：viem 的 http transport 本身就會對 429／5xx 重試（見 web3/providers.ts）。
 */
export interface RetryOptions {
  /** 失敗後最多再試幾次（總呼叫次數 = retries + 1） */
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 這個錯誤值不值得重試；預設只重試 429、5xx 與網路錯誤 */
  isRetryable?: (err: unknown) => boolean;
  /** 測試用：替換等待函式 */
  sleep?: (ms: number) => Promise<void>;
}

export interface HttpLikeError {
  status?: number;
  /** 伺服器要求的等待時間（毫秒），從 Retry-After header 解析 */
  retryAfterMs?: number;
}

export function isTransientError(err: unknown): boolean {
  const status = (err as HttpLikeError)?.status;
  if (status === undefined) {
    // fetch 的網路錯誤（連線被拒、DNS、逾時）是 TypeError，沒有 status
    return err instanceof TypeError || (err as { name?: string })?.name === "AbortError";
  }
  return status === 429 || status >= 500;
}

/** 解析 Retry-After：可以是秒數或 HTTP 日期 */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? 3;
  const base = opts.baseDelayMs ?? 200;
  const max = opts.maxDelayMs ?? 5_000;
  const isRetryable = opts.isRetryable ?? isTransientError;
  const sleep = opts.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !isRetryable(err)) throw err;
      const retryAfter = (err as HttpLikeError)?.retryAfterMs;
      // full jitter：在 0 到上限之間隨機等，避免大量請求同時重試又一起打爆對方
      const backoff = Math.random() * Math.min(max, base * 2 ** attempt);
      await sleep(retryAfter !== undefined ? Math.min(retryAfter, max) : backoff);
    }
  }
}
