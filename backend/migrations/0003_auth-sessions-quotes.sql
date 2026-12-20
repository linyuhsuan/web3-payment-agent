-- Up Migration
-- SIWE 登入 nonce、Agent 對話 session、Uniswap 報價。
-- 三者原本都在記憶體：重啟即遺失，也無法多實例共用。

-- 一次性 nonce：驗證時以「UPDATE ... WHERE used_at IS NULL」原子地標記已用，防重放
CREATE TABLE auth_nonces (
  nonce       TEXT PRIMARY KEY,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_auth_nonces_expiry ON auth_nonces (expires_at);

-- 對話歷史，以「驗證後的地址」為 key
CREATE TABLE agent_sessions (
  address     TEXT PRIMARY KEY CHECK (address = lower(address)),
  messages    JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 報價綁定使用者與參數：建交易時逐項比對 bound，不符就拒絕
CREATE TABLE quotes (
  id            TEXT PRIMARY KEY,
  user_address  TEXT NOT NULL CHECK (user_address = lower(user_address)),
  chain_id      INT NOT NULL,
  params_hash   TEXT NOT NULL,
  response      JSONB NOT NULL,
  bound         JSONB NOT NULL,
  payment_id    UUID REFERENCES payments(id),
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_quotes_expiry ON quotes (expires_at);

-- Down Migration
DROP TABLE quotes;
DROP TABLE agent_sessions;
DROP TABLE auth_nonces;
