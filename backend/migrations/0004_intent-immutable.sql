-- Up Migration
-- 確認（寫入 intent_hash）之後，intent 與 intent_hash 都不可再變。
-- 0002 的 payments_intent_locked 只保證「離開 CREATED 後 intent_hash 不為空」，
-- 並沒有禁止之後被改掉；這裡用觸發器在資料庫層面補上，即使應用程式有 bug 或被直接下 SQL 也改不了。

CREATE FUNCTION forbid_locked_intent_change() RETURNS trigger AS $$
BEGIN
  IF OLD.intent_hash IS NOT NULL
     AND (NEW.intent IS DISTINCT FROM OLD.intent OR NEW.intent_hash IS DISTINCT FROM OLD.intent_hash) THEN
    RAISE EXCEPTION 'payment intent is locked after confirmation' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER payments_intent_immutable
  BEFORE UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION forbid_locked_intent_change();

-- Down Migration
DROP TRIGGER payments_intent_immutable ON payments;
DROP FUNCTION forbid_locked_intent_change();
