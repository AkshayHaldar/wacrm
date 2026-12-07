import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { fetchAllInChunks } from '@/lib/supabase/paged-query';
import { parseScheduledAt } from '@/lib/whatsapp/broadcast-schedule';
import { classifyContactSuppression } from '@/lib/whatsapp/broadcast-failures';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';

interface CreateRecipientInput {
  contact_id: string;
  params?: string[];
}

interface ContactHealthRow {
  id: string;
  whatsapp_undeliverable?: boolean | null;
  marketing_cooldown_until?: string | null;
  marketing_opted_out?: boolean | null;
}

/**
 * POST /api/whatsapp/broadcast/create
 *
 * Atomically creates a dashboard broadcast and all of its
 * `broadcast_recipients` rows in a single database transaction via
 * `create_broadcast_with_recipients`, preventing partial client-side
 * batch inserts from leaving `total_recipients` higher than the actual
 * recipient rows.
 *
 * Also enforces account-scoped contact ownership and filters out contacts
 * flagged as permanently undeliverable ([131026]) or inside a Marketing
 * frequency-cap cooldown ([131049]).
 */
export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `broadcast-create:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const templateName =
      typeof body.template_name === 'string' ? body.template_name.trim() : '';
    const templateLanguage =
      typeof body.template_language === 'string' && body.template_language.trim()
        ? body.template_language.trim()
        : 'en_US';

    if (!name) {
      return NextResponse.json(
        { error: 'Broadcast name is required.' },
        { status: 400 }
      );
    }
    if (!templateName) {
      return NextResponse.json(
        { error: 'Template name is required.' },
        { status: 400 }
      );
    }

    const rawRecipients = Array.isArray(body.recipients)
      ? (body.recipients as CreateRecipientInput[])
      : [];
    if (rawRecipients.length === 0) {
      return NextResponse.json(
        { error: 'At least one recipient is required.' },
        { status: 400 }
      );
    }

    let scheduledIso: string | null = null;
    let scheduledTimezone: string | null = null;
    if (body.scheduled_at !== undefined && body.scheduled_at !== null) {
      const parsed = parseScheduledAt(body.scheduled_at, body.scheduled_timezone);
      if (!parsed.ok) {
        return NextResponse.json({ error: parsed.error }, { status: 400 });
      }
      scheduledIso = parsed.value.iso;
      scheduledTimezone = parsed.value.timezone;
    }

    // Deduplicate by contact_id while preserving order.
    const seenIds = new Set<string>();
    const deduped: { contact_id: string; params: string[] }[] = [];
    for (const item of rawRecipients) {
      const cid =
        item && typeof item.contact_id === 'string' ? item.contact_id.trim() : '';
      if (!cid || seenIds.has(cid)) continue;
      seenIds.add(cid);
      deduped.push({
        contact_id: cid,
        params: Array.isArray(item.params)
          ? item.params.filter((p): p is string => typeof p === 'string')
          : [],
      });
    }

    if (deduped.length === 0) {
      return NextResponse.json(
        { error: 'No valid recipients supplied.' },
        { status: 400 }
      );
    }

    const admin = supabaseAdmin();

    // Resolve template category so Marketing frequency-cap cooldowns only
    // suppress Marketing templates (Utility/Authentication still go through).
    const resolvedTemplate = await resolveTemplateRow(
      admin,
      accountId,
      templateName,
      templateLanguage
    );
    if (resolvedTemplate.malformed) {
      return NextResponse.json(
        {
          error:
            'Template row is malformed locally — run "Sync from Meta" in Settings before broadcasting.',
        },
        { status: 500 }
      );
    }
    const category = resolvedTemplate.row?.category;
    const isMarketingTemplate =
      !category || String(category).toLowerCase() === 'marketing';

    // Verify all contact IDs belong to this account and check WhatsApp health.
    const contactRows = await fetchAllInChunks<ContactHealthRow, string>(
      deduped.map((r) => r.contact_id),
      (slice, from, to) =>
        admin
          .from('contacts')
          .select('id, whatsapp_undeliverable, marketing_cooldown_until, marketing_opted_out')
          .eq('account_id', accountId)
          .in('id', slice)
          .order('id')
          .range(from, to)
    );
    const contactMap = new Map(contactRows.map((c) => [c.id, c]));

    const nowMs = Date.now();
    let skippedUndeliverable = 0;
    let skippedCooldown = 0;
    let skippedOptedOut = 0;
    const eligible: { contact_id: string; params: string[] }[] = [];

    for (const r of deduped) {
      const contact = contactMap.get(r.contact_id);
      if (!contact) continue;
      const suppression = classifyContactSuppression(
        contact,
        isMarketingTemplate,
        nowMs
      );
      if (suppression === 'undeliverable') {
        skippedUndeliverable++;
        continue;
      }
      if (suppression === 'opted_out') {
        skippedOptedOut++;
        continue;
      }
      if (suppression === 'cooldown') {
        skippedCooldown++;
        continue;
      }
      eligible.push(r);
    }

    if (eligible.length === 0) {
      return NextResponse.json(
        {
          error:
            'No eligible recipients remain after excluding undeliverable, opted-out, or frequency-capped contacts.',
          skipped_undeliverable: skippedUndeliverable,
          skipped_cooldown: skippedCooldown,
          skipped_opted_out: skippedOptedOut,
        },
        { status: 400 }
      );
    }

    const { data: createdRows, error: rpcErr } = await admin.rpc(
      'create_broadcast_with_recipients',
      {
        p_account_id: accountId,
        p_user_id: userId,
        p_name: name,
        p_template_name: templateName,
        p_template_language: resolvedTemplate.language,
        p_total_recipients: eligible.length,
        p_contact_ids: eligible.map((r) => r.contact_id),
        p_template_params: eligible.map((r) => r.params),
      }
    );

    if (rpcErr || !createdRows || createdRows.length === 0) {
      console.error('[broadcast-create] RPC failed:', rpcErr);
      return NextResponse.json(
        { error: rpcErr?.message ?? 'Failed to create broadcast' },
        { status: 500 }
      );
    }

    const broadcastId = createdRows[0].broadcast_id as string;

    const metaUpdate: Record<string, unknown> = {
      template_variables:
        body.template_variables && typeof body.template_variables === 'object'
          ? body.template_variables
          : {},
      audience_filter:
        body.audience_filter && typeof body.audience_filter === 'object'
          ? body.audience_filter
          : {},
      updated_at: new Date().toISOString(),
    };
    if (scheduledIso) {
      metaUpdate.status = 'scheduled';
      metaUpdate.scheduled_at = scheduledIso;
      metaUpdate.scheduled_timezone = scheduledTimezone;
    }

    const { error: updateErr } = await admin
      .from('broadcasts')
      .update(metaUpdate)
      .eq('id', broadcastId);

    if (updateErr) {
      console.error('[broadcast-create] metadata update failed:', updateErr);
      await admin.from('broadcasts').delete().eq('id', broadcastId);
      return NextResponse.json(
        { error: updateErr.message },
        { status: 500 }
      );
    }

    return NextResponse.json(
      {
        broadcast_id: broadcastId,
        total_recipients: eligible.length,
        skipped_undeliverable: skippedUndeliverable,
        skipped_cooldown: skippedCooldown,
        skipped_opted_out: skippedOptedOut,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('Error in broadcast create POST:', error);
    return toErrorResponse(error);
  }
}
