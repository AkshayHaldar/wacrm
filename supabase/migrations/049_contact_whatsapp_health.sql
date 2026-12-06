-- ============================================================
-- 049_contact_whatsapp_health
--
-- Tracks per-contact WhatsApp delivery health from Meta webhooks:
--   1. whatsapp_undeliverable / reason / at — set when Meta returns
--      131026 (number not on WhatsApp, blocked, or invalid). Contacts
--      flagged here are automatically excluded from future broadcasts
--      and Retry Failed passes to protect the account's quality rating.
--   2. marketing_cooldown_until — set when Meta returns 131049
--      (per-user marketing frequency cap). Prevents immediately
--      re-blasting capped recipients for 72 hours.
--
-- Cleared automatically if the customer sends an inbound message
-- (proving they are active on WhatsApp and engaged).
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS whatsapp_undeliverable BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_undeliverable_reason TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_undeliverable_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS marketing_cooldown_until TIMESTAMPTZ;

COMMENT ON COLUMN contacts.whatsapp_undeliverable IS
  'True when Meta reported [131026] Message Undeliverable for this contact. Auto-excluded from broadcasts until cleared by an inbound reply.';

COMMENT ON COLUMN contacts.marketing_cooldown_until IS
  'Timestamp until which Marketing templates should skip this contact after Meta [131049] frequency-cap rejection.';

CREATE INDEX IF NOT EXISTS idx_contacts_account_undeliverable
  ON contacts (account_id)
  WHERE whatsapp_undeliverable = true;

CREATE INDEX IF NOT EXISTS idx_contacts_account_marketing_cooldown
  ON contacts (account_id, marketing_cooldown_until)
  WHERE marketing_cooldown_until IS NOT NULL;
