import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

/**
 * POST /api/whatsapp/broadcast/[id]/stop
 * Immediately halt an actively sending broadcast. Flips `status` from
 * `sending` to `failed` and clears `delivery_locked_at` so the active
 * `deliverBroadcast()` worker loop aborts within ~1 second and leaves any
 * unsent recipients `pending` (allowing the user to delete or resume later).
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(`broadcast-stop:${userId}`, RATE_LIMITS.broadcast);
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
    if (existing.status !== 'sending') {
      return NextResponse.json(
        { error: 'Broadcast is not currently sending.' },
        { status: 409 }
      );
    }

    const { data: updated, error: updateErr } = await supabase
      .from('broadcasts')
      .update({
        status: 'failed',
        delivery_locked_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('account_id', accountId)
      .eq('status', 'sending')
      .select('*')
      .maybeSingle();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }
    if (!updated) {
      return NextResponse.json(
        { error: 'Broadcast is no longer sending.' },
        { status: 409 }
      );
    }

    return NextResponse.json({ success: true, broadcast: updated });
  } catch (error) {
    return toErrorResponse(error);
  }
}
