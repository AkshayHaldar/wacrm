import { NextResponse, after } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { BroadcastError, finalizeBroadcastStatus } from '@/lib/whatsapp/broadcast-core';
import {
  DELIVERY_LOCK_STALE_MS,
  planBroadcastResume,
  releaseBroadcastDelivery,
} from '@/lib/whatsapp/broadcast-resume';
import { runBroadcastPass } from '@/lib/whatsapp/broadcast-runner';
import { parseScheduledAt } from '@/lib/whatsapp/broadcast-schedule';

export const maxDuration = 300;

/**
 * PATCH /api/whatsapp/broadcast/[id]/schedule
 * Reschedule a `scheduled` broadcast (or schedule a `draft` broadcast that
 * already has prepared pending recipients).
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `broadcast-schedule:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;

    const parsed = parseScheduledAt(body?.scheduled_at, body?.scheduled_timezone);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const { data: existing, error: fetchErr } = await supabase
      .from('broadcasts')
      .select('id, status')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (fetchErr) {
      return NextResponse.json({ error: fetchErr.message }, { status: 500 });
    }
    if (!existing) {
      return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    }
    if (existing.status !== 'scheduled' && existing.status !== 'draft') {
      return NextResponse.json(
        { error: 'Only scheduled or draft broadcasts can be rescheduled.' },
        { status: 409 }
      );
    }

    const { count: pendingCount, error: countErr } = await supabase
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', id)
      .eq('status', 'pending');

    if (countErr) {
      return NextResponse.json({ error: countErr.message }, { status: 500 });
    }
    if (!pendingCount || pendingCount === 0) {
      return NextResponse.json(
        { error: 'This broadcast has no pending recipients to schedule.' },
        { status: 400 }
      );
    }

    const { data: updated, error: updateErr } = await supabase
      .from('broadcasts')
      .update({
        status: 'scheduled',
        scheduled_at: parsed.value.iso,
        scheduled_timezone: parsed.value.timezone,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('account_id', accountId)
      .in('status', ['scheduled', 'draft'])
      .select('*')
      .maybeSingle();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }
    if (!updated) {
      return NextResponse.json(
        { error: 'Broadcast status changed before rescheduling completed.' },
        { status: 409 }
      );
    }

    return NextResponse.json({ success: true, broadcast: updated });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * POST /api/whatsapp/broadcast/[id]/schedule
 * "Send Now": promote a `scheduled` (or recipient-prepared `draft`) broadcast
 * immediately to `sending` and deliver in `after()`.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let claimedId: string | null = null;
  let previousStatus: 'scheduled' | 'draft' | null = null;
  let previousScheduledAt: string | null = null;
  let previousTimezone: string | null = null;

  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `broadcast-send-now:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;

    const { data: existing, error: fetchErr } = await supabase
      .from('broadcasts')
      .select('id, status, scheduled_at, scheduled_timezone')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (fetchErr) {
      return NextResponse.json({ error: fetchErr.message }, { status: 500 });
    }
    if (!existing) {
      return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    }
    if (existing.status !== 'scheduled' && existing.status !== 'draft') {
      return NextResponse.json(
        { error: 'Only scheduled or draft broadcasts can be sent immediately.' },
        { status: 409 }
      );
    }

    previousStatus = existing.status;
    previousScheduledAt = existing.scheduled_at ?? null;
    previousTimezone = existing.scheduled_timezone ?? null;

    const now = new Date();
    const staleCutoff = new Date(now.getTime() - DELIVERY_LOCK_STALE_MS).toISOString();

    // Atomically promote & lock so a concurrent cron tick or double-click cannot race.
    const { data: claimed, error: claimErr } = await supabase
      .from('broadcasts')
      .update({
        status: 'sending',
        delivery_locked_at: now.toISOString(),
        scheduled_at: null,
        scheduled_timezone: null,
        updated_at: now.toISOString(),
      })
      .eq('id', id)
      .eq('account_id', accountId)
      .in('status', ['scheduled', 'draft'])
      .or(`delivery_locked_at.is.null,delivery_locked_at.lt.${staleCutoff}`)
      .select('id')
      .maybeSingle();

    if (claimErr) {
      return NextResponse.json({ error: claimErr.message }, { status: 500 });
    }
    if (!claimed) {
      return NextResponse.json(
        { error: 'Broadcast is already running or was modified concurrently.' },
        { status: 409 }
      );
    }
    claimedId = id;

    const { plan, remaining, unsendable } = await planBroadcastResume(
      supabase,
      accountId,
      id,
      'pending'
    );

    claimedId = null;

    const admin = supabaseAdmin();
    after(async () => {
      await runBroadcastPass(admin, accountId, id, plan, {
        scope: 'pending',
        logPrefix: '[broadcast-send-now]',
      });
    });

    return NextResponse.json(
      {
        success: true,
        broadcast_id: id,
        sending: plan.planned.length,
        remaining,
        unsendable,
      },
      { status: 202 }
    );
  } catch (error) {
    if (claimedId) {
      const admin = supabaseAdmin();
      if (error instanceof BroadcastError && error.code === 'nothing_to_resume') {
        await finalizeBroadcastStatus(admin, claimedId).catch(() => {});
        await releaseBroadcastDelivery(admin, claimedId);
      } else if (previousStatus) {
        try {
          await admin
            .from('broadcasts')
            .update({
              status: previousStatus,
              scheduled_at: previousScheduledAt,
              scheduled_timezone: previousTimezone,
              delivery_locked_at: null,
              updated_at: new Date().toISOString(),
            })
            .eq('id', claimedId);
        } catch {
          // best-effort rollback
        }
      } else {
        await releaseBroadcastDelivery(admin, claimedId);
      }
    }

    if (error instanceof BroadcastError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    return toErrorResponse(error);
  }
}

/**
 * DELETE /api/whatsapp/broadcast/[id]/schedule
 * Cancel a `scheduled` broadcast and revert it to `draft` while keeping its
 * prepared recipients intact so the user can reschedule, send later, or delete.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `broadcast-schedule:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;

    const { data: existing, error: fetchErr } = await supabase
      .from('broadcasts')
      .select('id, status')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (fetchErr) {
      return NextResponse.json({ error: fetchErr.message }, { status: 500 });
    }
    if (!existing) {
      return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    }
    if (existing.status !== 'scheduled') {
      return NextResponse.json(
        { error: 'Only scheduled broadcasts can be cancelled.' },
        { status: 409 }
      );
    }

    const { data: updated, error: updateErr } = await supabase
      .from('broadcasts')
      .update({
        status: 'draft',
        scheduled_at: null,
        scheduled_timezone: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('account_id', accountId)
      .eq('status', 'scheduled')
      .select('*')
      .maybeSingle();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }
    if (!updated) {
      return NextResponse.json(
        { error: 'Broadcast status changed before cancellation completed.' },
        { status: 409 }
      );
    }

    return NextResponse.json({ success: true, broadcast: updated });
  } catch (error) {
    return toErrorResponse(error);
  }
}
