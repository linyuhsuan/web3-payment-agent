/**
 * 金額工具。
 * JavaScript 的 Number#toString() 對很小或很大的數會輸出科學記號（例如 1e-7），
 * viem 的 parseUnits / parseEther 不接受這種字串，會丟出例外。
 * 所有把 number 轉成鏈上金額之前，都必須先經過 toDecimalString。
 */
export function toDecimalString(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`Amount is not a finite number: ${n}`);
  // maximumFractionDigits 最多 100；用 en-US 且關閉千分位，保證輸出是純十進位字串
  const s = n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
  return s;
}

/** 小數位數不得超過代幣精度，否則換算最小單位時會被無聲截斷 */
export function hasAtMostDecimals(n: number, decimals: number): boolean {
  const s = toDecimalString(n);
  const dot = s.indexOf(".");
  return dot === -1 || s.length - dot - 1 <= decimals;
}
