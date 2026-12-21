-- Up Migration
-- 基礎擴充：提供 gen_random_uuid() 等函式，後續資料表的 UUID 主鍵會用到。
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Down Migration
DROP EXTENSION IF EXISTS pgcrypto;
