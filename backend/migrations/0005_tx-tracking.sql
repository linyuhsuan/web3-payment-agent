-- Up Migration
-- 3b 交易追蹤：Watcher 需要的欄位與約束。

-- 上鏈位置：用來偵測 reorg（receipt 的 blockHash 變了就代表原本的區塊被換掉）
ALTER TABLE payment_transactions
  ADD COLUMN block_number BIGINT,
  ADD COLUMN block_hash   TEXT,
  -- Watcher 以 lease 認領工作：claim 後就 commit，查鏈時不持有任何鎖。
  -- lease 到期前其他 Watcher 不會再撿這一列；同時也是每一步的輪詢間隔。
  ADD COLUMN claimed_by   TEXT,
  ADD COLUMN lease_until  TIMESTAMPTZ;

-- 同一個錢包在同一條鏈上，一次只能有一個步驟在 SIGNING / UNKNOWN。
-- 否則兩筆付款可能拿到相同的 nonce，Watcher 以 from + nonce 追蹤時也會分不出是哪一筆。
CREATE UNIQUE INDEX uq_wallet_inflight ON payment_transactions (chain_id, expected_from)
  WHERE status IN ('SIGNING', 'UNKNOWN');

-- 對帳問題單去重：同一筆支付單、同一種問題，未結案時只會有一張。
-- Watcher 每一輪都可能重複偵測到同一個問題，寫入時用 ON CONFLICT DO NOTHING。
CREATE UNIQUE INDEX uq_recon_open ON reconciliation_issues (payment_id, kind)
  WHERE resolved_at IS NULL;

-- Down Migration
DROP INDEX uq_recon_open;
DROP INDEX uq_wallet_inflight;
ALTER TABLE payment_transactions
  DROP COLUMN lease_until,
  DROP COLUMN claimed_by,
  DROP COLUMN block_hash,
  DROP COLUMN block_number;
