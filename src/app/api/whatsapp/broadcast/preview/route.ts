import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  fetchAllContacts,
  fetchContactsByIds,
  fetchCustomFieldContactIds,
  fetchTaggedContactIds,
  type CustomFieldFilter,
} from '@/lib/broadcast-audience';
import { normalizeKey } from '@/lib/contacts/dedupe';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { fetchAllInChunks } from '@/lib/supabase/paged-query';
import { classifyContactSuppression } from '@/lib/whatsapp/broadcast-failures';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';

interface ContactHealthPreviewRow {
  id: string;
  phone: string;
  whatsapp_undeliverable?: boolean | null;
  marketing_cooldown_until?: string | null;
  marketing_opted_out?: boolean | null;
}

/**
 * POST /api/whatsapp/broadcast/preview
 *
 * Computes the exact pre-send eligibility & Meta suppression breakdown
 * (`131026` undeliverable, `131049` cooldown, `131050` marketing opt-out)
 * for a draft audience before the operator clicks Send.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `broadcast-preview:${userId}`,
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

    const templateName =
      typeof body.template_name === 'string' ? body.template_name.trim() : '';
    const templateLanguage =
      typeof body.template_language === 'string' && body.template_language.trim()
        ? body.template_language.trim()
        : 'en_US';
    const audienceType =
      typeof body.audience_type === 'string' ? body.audience_type : 'all';

    let isMarketingTemplate = true;
    if (templateName) {
      const resolvedTemplate = await resolveTemplateRow(
        supabase,
        accountId,
        templateName,
        templateLanguage
      );
      if (!resolvedTemplate.malformed && resolvedTemplate.row?.category) {
        isMarketingTemplate =
          String(resolvedTemplate.row.category).toLowerCase() === 'marketing';
      }
    }

    const excludeTagIds = Array.isArray(body.exclude_tag_ids)
      ? body.exclude_tag_ids.filter((id): id is string => typeof id === 'string')
      : [];
    const excludedIds =
      excludeTagIds.length > 0
        ? await fetchTaggedContactIds(supabase, excludeTagIds)
        : new Set<string>();

    const nowMs = Date.now();
    let total = 0;
    let eligible = 0;
    let skippedUndeliverable = 0;
    let skippedCooldown = 0;
    let skippedOptedOut = 0;

    if (audienceType === 'csv') {
      const rawPhones = Array.isArray(body.phones)
        ? body.phones.filter((p): p is string => typeof p === 'string')
        : [];
      const uniqueKeys: string[] = [];
      const seenKeys = new Set<string>();
      for (const phone of rawPhones) {
        const key = normalizeKey(phone);
        if (key && !seenKeys.has(key)) {
          seenKeys.add(key);
          uniqueKeys.push(key);
        }
      }

      const existing =
        uniqueKeys.length > 0
          ? await fetchAllInChunks<ContactHealthPreviewRow, string>(
              uniqueKeys,
              (slice, from, to) =>
                supabase
                  .from('contacts')
                  .select(
                    'id, phone, whatsapp_undeliverable, marketing_cooldown_until, marketing_opted_out'
                  )
                  .eq('account_id', accountId)
                  .in('phone_normalized', slice)
                  .order('id')
                  .range(from, to)
            )
          : [];

      const byKey = new Map<string, ContactHealthPreviewRow>();
      for (const c of existing) {
        const key = normalizeKey(c.phone ?? '');
        if (key) byKey.set(key, c);
      }

      for (const key of uniqueKeys) {
        const contact = byKey.get(key);
        if (contact && excludedIds.has(contact.id)) {
          continue;
        }
        total++;
        if (!contact) {
          eligible++;
          continue;
        }
        const suppression = classifyContactSuppression(
          contact,
          isMarketingTemplate,
          nowMs
        );
        if (suppression === 'undeliverable') skippedUndeliverable++;
        else if (suppression === 'opted_out') skippedOptedOut++;
        else if (suppression === 'cooldown') skippedCooldown++;
        else eligible++;
      }
    } else {
      let contacts: ContactHealthPreviewRow[] = [];
      if (audienceType === 'all') {
        contacts = (await fetchAllContacts(supabase)) as ContactHealthPreviewRow[];
      } else if (audienceType === 'tags') {
        const tagIds = Array.isArray(body.tag_ids)
          ? body.tag_ids.filter((id): id is string => typeof id === 'string')
          : [];
        if (tagIds.length > 0) {
          const ids = await fetchTaggedContactIds(supabase, tagIds);
          const wanted = [...ids].filter((id) => !excludedIds.has(id));
          if (wanted.length > 0) {
            contacts = (await fetchContactsByIds(
              supabase,
              wanted
            )) as ContactHealthPreviewRow[];
          }
        }
      } else if (
        audienceType === 'custom_field' &&
        body.custom_field &&
        typeof body.custom_field === 'object'
      ) {
        const cf = body.custom_field as Partial<CustomFieldFilter>;
        if (cf.fieldId && cf.operator && typeof cf.value === 'string') {
          const ids = await fetchCustomFieldContactIds(supabase, {
            fieldId: cf.fieldId,
            operator: cf.operator,
            value: cf.value,
          });
          const wanted = [...ids].filter((id) => !excludedIds.has(id));
          if (wanted.length > 0) {
            contacts = (await fetchContactsByIds(
              supabase,
              wanted
            )) as ContactHealthPreviewRow[];
          }
        }
      }

      for (const contact of contacts) {
        if (excludedIds.has(contact.id)) continue;
        total++;
        const suppression = classifyContactSuppression(
          contact,
          isMarketingTemplate,
          nowMs
        );
        if (suppression === 'undeliverable') skippedUndeliverable++;
        else if (suppression === 'opted_out') skippedOptedOut++;
        else if (suppression === 'cooldown') skippedCooldown++;
        else eligible++;
      }
    }

    return NextResponse.json({
      total,
      eligible,
      skipped_undeliverable: skippedUndeliverable,
      skipped_cooldown: skippedCooldown,
      skipped_opted_out: skippedOptedOut,
      is_marketing_template: isMarketingTemplate,
    });
  } catch (error) {
    console.error('Error in broadcast preview POST:', error);
    return toErrorResponse(error);
  }
}
