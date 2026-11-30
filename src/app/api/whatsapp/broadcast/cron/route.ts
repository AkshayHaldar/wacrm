import { timingSafeEqual } from 'node:crypto';
import { NextResponse, after } from 'next/server';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { collectDueScheduledBroadcasts } from '@/lib/whatsapp/broadcast-cron';
import { runBroadcastPass } from '@/lib/whatsapp/broadcast-runner';

export const maxDuration = 300;

/**
 * Drain due scheduled broadcasts (`status = 'scheduled'` and `scheduled_at <= now()`).
 *
 * Auth matches `/api/automations/cron` and `/api/flows/cron`: requires
 * `x-cron-secret` matching `AUTOMATION_CRON_SECRET`.
 *
 * Hosting: hit every minute (or desired granularity) via Vercel Cron,
 * GitHub Actions, or an external pinger.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }

  const supplied = request.headers.get('x-cron-secret') ?? '';
  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const admin = supabaseAdmin();

  try {
    const summary = await collectDueScheduledBroadcasts(admin);

    if (summary.tasks.length > 0) {
      after(async () => {
        await Promise.allSettled(
          summary.tasks.map((task) =>
            runBroadcastPass(admin, task.accountId, task.broadcastId, task.plan, {
              scope: 'pending',
              logPrefix: '[broadcast-cron]',
            })
          )
        );
      });
    }

    return NextResponse.json({
      dispatched: summary.tasks.length,
      finalized: summary.finalized,
      failed: summary.failed,
      skipped: summary.skipped,
    });
  } catch (err) {
    console.error(
      '[broadcast-cron] scan failed:',
      err instanceof Error ? err.message : err
    );
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal error' },
      { status: 500 }
    );
  }
}
