import type { SupabaseClient } from '@supabase/supabase-js';

import {
  BroadcastError,
  finalizeBroadcastStatus,
  type BroadcastPlan,
} from '@/lib/whatsapp/broadcast-core';
import {
  DELIVERY_LOCK_STALE_MS,
  planBroadcastResume,
  releaseBroadcastDelivery,
} from '@/lib/whatsapp/broadcast-resume';

export const CRON_DUE_LIMIT = 5;
export const CRON_CONTINUATION_LIMIT = 3;
/** Grace period after creation/update so cron never races the wizard's initial /resume call. */
export const CRON_CONTINUATION_GRACE_MS = 60 * 1000;

export interface ScheduledTask {
  accountId: string;
  broadcastId: string;
  plan: BroadcastPlan;
}

export interface CronDispatchSummary {
  tasks: ScheduledTask[];
  /** Scheduled broadcasts whose recipients were all unsendable/already handled. */
  finalized: number;
  /** Broadcasts that failed during planning (e.g. missing WhatsApp config). */
  failed: number;
  /** Candidates skipped because another worker claimed them first. */
  skipped: number;
}

/**
 * Find and atomically claim due scheduled broadcasts (`status = 'scheduled'`
 * and `scheduled_at <= now`) plus any multi-pass broadcasts (scheduled or
 * immediate) that yielded or stalled (`status = 'sending'` with a cleared
 * or stale delivery lock and `updated_at` older than the grace window).
 *
 * Manually stopped broadcasts have `status = 'failed'` and are never picked up.
 * Returns planned tasks ready to execute inside `after()`.
 */
export async function collectDueScheduledBroadcasts(
  admin: SupabaseClient,
  now: Date = new Date()
): Promise<CronDispatchSummary> {
  const nowIso = now.toISOString();
  const staleCutoff = new Date(now.getTime() - DELIVERY_LOCK_STALE_MS).toISOString();
  const continuationCutoff = new Date(
    now.getTime() - CRON_CONTINUATION_GRACE_MS
  ).toISOString();

  const summary: CronDispatchSummary = {
    tasks: [],
    finalized: 0,
    failed: 0,
    skipped: 0,
  };

  // 1. Due scheduled broadcasts
  const { data: dueRows, error: dueErr } = await admin
    .from('broadcasts')
    .select('id, account_id')
    .eq('status', 'scheduled')
    .lte('scheduled_at', nowIso)
    .order('scheduled_at', { ascending: true })
    .limit(CRON_DUE_LIMIT);

  if (dueErr) {
    throw new Error(`Failed to query due scheduled broadcasts: ${dueErr.message}`);
  }

  // 2. Multi-pass broadcasts (scheduled or immediate) that yielded after hitting
  //    the 240s/1000-row cap or stalled with an abandoned lock.
  const { data: contRows, error: contErr } = await admin
    .from('broadcasts')
    .select('id, account_id')
    .eq('status', 'sending')
    .lte('updated_at', continuationCutoff)
    .or(`delivery_locked_at.is.null,delivery_locked_at.lt.${staleCutoff}`)
    .order('updated_at', { ascending: true })
    .limit(CRON_CONTINUATION_LIMIT);

  if (contErr) {
    throw new Error(`Failed to query continuing broadcasts: ${contErr.message}`);
  }

  const dueCandidates = (dueRows ?? []) as { id: string; account_id: string }[];
  const contCandidates = (contRows ?? []) as { id: string; account_id: string }[];

  for (const candidate of dueCandidates) {
    const { data: claimed, error: claimErr } = await admin
      .from('broadcasts')
      .update({
        status: 'sending',
        delivery_locked_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', candidate.id)
      .eq('status', 'scheduled')
      .lte('scheduled_at', nowIso)
      .or(`delivery_locked_at.is.null,delivery_locked_at.lt.${staleCutoff}`)
      .select('id')
      .maybeSingle();

    if (claimErr || !claimed) {
      summary.skipped++;
      continue;
    }

    await planClaimedCandidate(admin, candidate.account_id, candidate.id, summary);
  }

  for (const candidate of contCandidates) {
    const { data: claimed, error: claimErr } = await admin
      .from('broadcasts')
      .update({
        delivery_locked_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', candidate.id)
      .eq('status', 'sending')
      .lte('updated_at', continuationCutoff)
      .or(`delivery_locked_at.is.null,delivery_locked_at.lt.${staleCutoff}`)
      .select('id')
      .maybeSingle();

    if (claimErr || !claimed) {
      summary.skipped++;
      continue;
    }

    await planClaimedCandidate(admin, candidate.account_id, candidate.id, summary);
  }

  return summary;
}

async function planClaimedCandidate(
  admin: SupabaseClient,
  accountId: string,
  broadcastId: string,
  summary: CronDispatchSummary
): Promise<void> {
  try {
    const { plan } = await planBroadcastResume(admin, accountId, broadcastId, 'pending');
    summary.tasks.push({ accountId, broadcastId, plan });
  } catch (err) {
    if (err instanceof BroadcastError && err.code === 'nothing_to_resume') {
      await finalizeBroadcastStatus(admin, broadcastId).catch(() => {});
      await releaseBroadcastDelivery(admin, broadcastId);
      summary.finalized++;
      return;
    }

    console.error(
      `[broadcast-cron] Failed to plan broadcast ${broadcastId}:`,
      err instanceof Error ? err.message : err
    );
    await admin
      .from('broadcasts')
      .update({
        status: 'failed',
        delivery_locked_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', broadcastId);
    summary.failed++;
  }
}
