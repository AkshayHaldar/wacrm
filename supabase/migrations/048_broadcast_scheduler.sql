-- ============================================================
-- 048_broadcast_scheduler
--
-- Adds indexes and metadata supporting scheduled broadcasts:
--   1. Partial index on (scheduled_at) WHERE status = 'scheduled'
--      so the cron dispatcher finds due campaigns without scanning
--      historical rows.
--   2. Partial index on (delivery_locked_at) WHERE status = 'sending'
--      AND scheduled_at IS NOT NULL so multi-pass scheduled campaigns
--      (>1,000 recipients or >240s runtime) can resume unattended.
--   3. broadcasts.scheduled_timezone — optional IANA timezone name
--      captured at schedule time for team visibility.
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE broadcasts
  ADD COLUMN IF NOT EXISTS scheduled_timezone TEXT;

COMMENT ON COLUMN broadcasts.scheduled_timezone IS
  'Optional IANA timezone (e.g. America/New_York) captured when the broadcast was scheduled.';

CREATE INDEX IF NOT EXISTS idx_broadcasts_scheduled_due
  ON broadcasts (scheduled_at)
  WHERE status = 'scheduled';

CREATE INDEX IF NOT EXISTS idx_broadcasts_scheduled_continuations
  ON broadcasts (delivery_locked_at)
  WHERE status = 'sending' AND scheduled_at IS NOT NULL;
