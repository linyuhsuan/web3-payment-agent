import { createHash } from "node:crypto";

/**
 * 穩定序列化：物件鍵依字母排序，所以內容相同、鍵順序不同的物件會得到同一個字串。
 * 用於 request_hash（idempotency 比對）與 intent_hash（鎖定使用者確認的內容）。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify(value.toString());
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

export function hashObject(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
