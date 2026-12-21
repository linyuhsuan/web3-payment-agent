import type { ConversationMessage } from "./planner";
import { query } from "../db/pool";

type Session = { messages: ConversationMessage[]; lastAccess: number };

/**
 * 對話 session，key 是「驗證後的使用者地址（小寫）」。
 * 有設定 DATABASE_URL 時存 PostgreSQL（重啟不遺失、多實例共用）；
 * 沒設定時退回記憶體，讓還沒配置資料庫的本機開發仍可運作。
 */
const useDb = () => Boolean(process.env.DATABASE_URL);

const memory = new Map<string, Session>();
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [key, s] of memory) {
    if (s.lastAccess < cutoff) memory.delete(key);
  }
}, 10 * 60 * 1000).unref();

export async function getSession(address: string): Promise<Session> {
  const key = address.toLowerCase();
  if (!useDb()) return memory.get(key) ?? { messages: [], lastAccess: 0 };

  const r = await query<{ messages: ConversationMessage[]; updated_at: Date }>(
    "SELECT messages, updated_at FROM agent_sessions WHERE address = $1",
    [key]
  );
  if (r.rowCount === 0) return { messages: [], lastAccess: 0 };
  return { messages: r.rows[0].messages, lastAccess: r.rows[0].updated_at.getTime() };
}

export async function setSession(address: string, session: Session): Promise<void> {
  const key = address.toLowerCase();
  if (!useDb()) {
    memory.set(key, session);
    return;
  }
  await query(
    `INSERT INTO agent_sessions (address, messages, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (address) DO UPDATE SET messages = EXCLUDED.messages, updated_at = now()`,
    [key, JSON.stringify(session.messages)]
  );
}

export async function deleteSession(address: string): Promise<void> {
  const key = address.toLowerCase();
  if (!useDb()) {
    memory.delete(key);
    return;
  }
  await query("DELETE FROM agent_sessions WHERE address = $1", [key]);
}
