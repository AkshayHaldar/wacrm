-- ============================================================
-- 050_contact_marketing_opt_out
--
-- Persists Meta [131050] marketing opt-out state per contact so
-- subsequent CSV/CRM marketing broadcasts skip opted-out contacts
-- up front while still permitting Utility/Authentication templates.
--
-- Deliberately NOT auto-cleared on arbitrary inbound messages so
-- support/stop replies never silently re-subscribe a contact.
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS marketing_opted_out BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS marketing_opted_out_at TIMESTAMPTZ;

COMMENT ON COLUMN contacts.marketing_opted_out IS
  'True when Meta reported [131050] (user opted out of marketing messages). Auto-excluded from Marketing broadcasts.';

CREATE INDEX IF NOT EXISTS idx_contacts_account_marketing_opted_out
  ON contacts (account_id)
  WHERE marketing_opted_out = true;
