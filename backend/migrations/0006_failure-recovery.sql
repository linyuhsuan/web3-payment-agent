-- Up Migration
-- 3c 失敗恢復：對帳單可以結案、完成的付款會被獨立對帳。

-- 對帳單結案要留下誰處理、怎麼處理；三個欄位要嘛都空（未結案），要嘛都有值
ALTER TABLE reconciliation_issues
  ADD COLUMN resolved_by TEXT,
  ADD COLUMN resolution  TEXT,
  ADD CONSTRAINT recon_kind CHECK (kind IN (
    'TX_MISMATCH', 'REPLACED_BY_OTHER_TX', 'NONCE_LOOKUP_FAILED', 'STUCK', 'SETTLEMENT_MISMATCH'
  )),
  ADD CONSTRAINT recon_resolution_complete CHECK (
    (resolved_at IS NULL) = (resolved_by IS NULL) AND (resolved_at IS NULL) = (resolution IS NULL)
  );

-- 完成的付款由定時對帳再獨立確認一次（看收款人實際收到的錢，而不是只看交易有沒有成功）
ALTER TABLE payments ADD COLUMN reconciled_at TIMESTAMPTZ;
CREATE INDEX idx_payments_unreconciled ON payments (updated_at)
  WHERE status = 'COMPLETED' AND reconciled_at IS NULL;

-- Down Migration
DROP INDEX idx_payments_unreconciled;
ALTER TABLE payments DROP COLUMN reconciled_at;
ALTER TABLE reconciliation_issues
  DROP CONSTRAINT recon_resolution_complete,
  DROP CONSTRAINT recon_kind,
  DROP COLUMN resolution,
  DROP COLUMN resolved_by;
