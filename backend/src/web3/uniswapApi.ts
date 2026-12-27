import { parseRetryAfter, withRetry } from "../lib/retry";

const UNISWAP_API_BASE = "https://trade-api.gateway.uniswap.org/v1";

function buildHeaders(): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    // 關閉 Permit2：改走 proxy 授權流程。此時 /quote 不會回傳 permitData、不需要額外簽名，
    // 授權對象就是 /swap 回傳的 `to`。三個端點必須一致使用此 header。
    "x-permit2-disabled": "true",
  };
  if (process.env.UNISWAP_API_KEY) h["x-api-key"] = process.env.UNISWAP_API_KEY;
  return h;
}

export type UniswapPath = "/quote" | "/swap" | "/check_approval";

/**
 * 三個端點都只是「計算」（報價、查授權、產生未簽名的 calldata），沒有副作用，可以安全重試。
 * 429／5xx／網路錯誤會退避重試，有 Retry-After 就照它等；400／404 這類請求本身的錯誤直接回報。
 */
export async function uniswapPost(path: UniswapPath, body: unknown): Promise<unknown> {
  return withRetry(async () => {
    const res = await fetch(`${UNISWAP_API_BASE}${path}`, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw Object.assign(new Error(text), {
        status: res.status,
        body: text,
        retryAfterMs: parseRetryAfter(res.headers.get("retry-after")),
      });
    }
    return res.json();
  });
}

/**
 * Uniswap proxy 合約（x-permit2-disabled 流程的授權對象與 swap 目標）。
 * 官方文件說不要寫死，這裡作為「白名單」使用：API 回傳的 spender 不在名單內就拒絕，
 * 避免回應被竄改或 API 異常時授權給未知合約。
 * 已實測 ethereum / arbitrum / optimism / base 四條鏈的 USDT 換 ETH 都是此位址。
 * 只用於「需要授權」的流程；原生 ETH 換幣沒有授權，不經過這個白名單。
 */
export const UNISWAP_PROXY_SPENDERS: ReadonlySet<string> = new Set([
  "0x02e5be68d46dac0b524905bff209cf47ee6db2a9",
]);
