-- Up Migration
-- 支付狀態機資料表。金額一律存最小單位 NUMERIC(78,0)；地址一律存小寫。
-- 狀態值同時在程式（src/payments/states.ts）與資料庫 CHECK 約束各守一次：
-- 程式負責「哪些轉移合法」，資料庫負責「不可能存進不存在的狀態」。

CREATE TABLE payments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_address     TEXT NOT NULL CHECK (user_address = lower(user_address)),
  idempotency_key  TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  -- 建立請求內容的雜湊；同一個 key 搭配不同內容要拒絕，而不是回傳舊的支付單
  request_hash     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN (
    'CREATED', 'AWAITING_SIGNATURE', 'PROCESSING', 'COMPLETED',
    'CANCELLED', 'EXPIRED', 'FAILED', 'PARTIALLY_COMPLETED', 'NEEDS_REVIEW'
  )),
  intent           JSONB NOT NULL,
  -- 使用者確認時鎖定。CREATED / CANCELLED / EXPIRED 以外的狀態一定要有雜湊
  intent_hash      TEXT,
  version          INT NOT NULL DEFAULT 0,
  expires_at       TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_address, idempotency_key),
  CONSTRAINT payments_intent_locked CHECK (
    status IN ('CREATED', 'CANCELLED', 'EXPIRED') OR intent_hash IS NOT NULL
  )
);
CREATE INDEX idx_payments_user_created ON payments (user_address, created_at DESC);
-- 過期掃描只看尚未結束的支付單
CREATE INDEX idx_payments_expiry ON payments (expires_at)
  WHERE status IN ('CREATED', 'AWAITING_SIGNATURE');

CREATE TABLE payment_transactions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id      UUID NOT NULL REFERENCES payments(id),
  step_index      INT NOT NULL CHECK (step_index >= 0),
  kind            TEXT NOT NULL CHECK (kind IN ('CANCEL_APPROVAL', 'APPROVE', 'SWAP', 'TRANSFER')),
  chain_id        INT NOT NULL,
  expected_from   TEXT NOT NULL CHECK (expected_from = lower(expected_from)),
  expected_to     TEXT NOT NULL CHECK (expected_to = lower(expected_to)),
  expected_data   TEXT NOT NULL,
  expected_value  NUMERIC(78,0) NOT NULL CHECK (expected_value >= 0),
  expected_nonce  BIGINT,
  tx_hash         TEXT CHECK (tx_hash IS NULL OR tx_hash = lower(tx_hash)),
  status          TEXT NOT NULL CHECK (status IN (
    'READY', 'SIGNING', 'SUBMITTED', 'CONFIRMED', 'FINALIZED',
    'REJECTED', 'REVERTED', 'REPLACED', 'UNKNOWN'
  )),
  confirmations   INT NOT NULL DEFAULT 0,
  revert_reason   TEXT,
  version         INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (payment_id, step_index),
  CONSTRAINT step_has_hash CHECK (
    status NOT IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED') OR tx_hash IS NOT NULL
  )
);
CREATE UNIQUE INDEX uq_tx_hash ON payment_transactions (chain_id, tx_hash)
  WHERE tx_hash IS NOT NULL;
-- Watcher 只掃描尚在進行中的步驟
CREATE INDEX idx_steps_active ON payment_transactions (status, updated_at)
  WHERE status IN ('SIGNING', 'SUBMITTED', 'CONFIRMED', 'UNKNOWN', 'REPLACED');

-- 稽核紀錄：只新增，不可修改或刪除（由 trigger 強制）
CREATE TABLE payment_events (
  id          BIGSERIAL PRIMARY KEY,
  payment_id  UUID NOT NULL REFERENCES payments(id),
  step_id     UUID REFERENCES payment_transactions(id),
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor       TEXT NOT NULL CHECK (actor IN ('user', 'watcher', 'system')),
  detail      JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_events_payment ON payment_events (payment_id, id);

CREATE FUNCTION forbid_event_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'payment_events is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER payment_events_append_only
  BEFORE UPDATE OR DELETE ON payment_events
  FOR EACH ROW EXECUTE FUNCTION forbid_event_mutation();

CREATE TABLE reconciliation_issues (
  id          BIGSERIAL PRIMARY KEY,
  payment_id  UUID NOT NULL REFERENCES payments(id),
  kind        TEXT NOT NULL,
  detail      JSONB NOT NULL,
  resolved_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_recon_open ON reconciliation_issues (payment_id) WHERE resolved_at IS NULL;

-- Down Migration
DROP TABLE reconciliation_issues;
DROP TRIGGER payment_events_append_only ON payment_events;
DROP FUNCTION forbid_event_mutation();
DROP TABLE payment_events;
DROP TABLE payment_transactions;
DROP TABLE payments;
