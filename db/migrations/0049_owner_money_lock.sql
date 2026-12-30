-- 0049_owner_money_lock
-- A bank line set aside as an owner draw or contribution is now an entry in
-- the books (src/core/journal.ts): the bank account against Owner
-- contributions or Owner draws. Setting one aside, or undoing that, moves
-- those balances, so the books lock (0031_books_lock) covers it, dated by the
-- bank line's posted day. Every other reason for setting a line aside leaves
-- the totals alone and stays allowed in a locked period.

CREATE FUNCTION app.refuse_locked_owner_money() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  through date;
  d date;
BEGIN
  IF NEW.record_table <> 'bank_transactions' OR (NEW.reason <> 'owner_draw' AND (TG_OP = 'INSERT' OR OLD.reason <> 'owner_draw')) THEN
    RETURN NEW;
  END IF;
  -- An update that changes nothing passes.
  IF TG_OP = 'UPDATE' AND (OLD.reason, OLD.undone_at IS NULL) IS NOT DISTINCT FROM (NEW.reason, NEW.undone_at IS NULL) THEN
    RETURN NEW;
  END IF;
  SELECT locked_through INTO through FROM businesses WHERE id = NEW.business_id;
  IF through IS NULL THEN RETURN NEW; END IF;
  SELECT posted_on INTO d FROM bank_transactions WHERE business_id = NEW.business_id AND id = NEW.record_id;
  IF d IS NOT NULL AND d <= through THEN
    RAISE EXCEPTION 'The books are locked through %. To add or change anything dated on or before then, an owner can unlock them under Export.',
      to_char(through, 'FMMon FMDD, YYYY') USING ERRCODE = 'BK001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER books_lock BEFORE INSERT OR UPDATE ON review_dismissals
  FOR EACH ROW EXECUTE FUNCTION app.refuse_locked_owner_money();
