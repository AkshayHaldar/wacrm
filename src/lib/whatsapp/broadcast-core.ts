// ============================================================
// Public-API broadcast core.
//
// Splits a broadcast into two phases so the HTTP route can persist +
// acknowledge fast and fan out afterwards (in `after()`):
//
//   createBroadcast()  — validate, resolve contacts, insert the
//                        `broadcasts` row + `broadcast_recipients`
//                        rows (status 'pending'), return a plan.
//   deliverBroadcast() — send each recipient's template via Meta
//                        (phone-variant retry), stamp each recipient
//                        row + the aggregate counts, finalize status.
//
// Recipient rows carry `whatsapp_message_id`, so the inbound webhook's
// status handler (which matches on that column) updates delivered/read
// for API broadcasts exactly as it does for dashboard ones.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { sendTemplateMessage } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  parseInternationalPhone,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import type { MessageTemplate } from '@/types';
import { findOrCreateContact } from '@/lib/api/v1/contacts';

/** Thrown by createBroadcast on a caller-visible failure; route maps it. */
export class BroadcastError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastRecipientInput {
  /** E.164 phone. */
  to: string;
  /** Positional body params for the template ({{1}}, {{2}}…). */
  params?: string[];
}

export interface CreateBroadcastParams {
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  recipients: BroadcastRecipientInput[];
  scheduledAt?: string | null;
  scheduledTimezone?: string | null;
}

interface PlannedRecipient {
  recipientRowId: string;
  phone: string;
  params: string[];
}

export interface BroadcastPlan {
  broadcastId: string;
  templateName: string;
  templateLanguage: string;
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  planned: PlannedRecipient[];
  /** Phones rejected up front (invalid E.164) — counted as failed. */
  rejected: number;
}

const MAX_RECIPIENTS = 1000;

/**
 * Validate + persist a broadcast, resolving each recipient to a
 * contact. Returns a plan for {@link deliverBroadcast}. Throws
 * {@link BroadcastError} on bad input / missing config / a malformed
 * template / a DB failure — nothing is sent in this phase.
 */
export async function createBroadcast(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<BroadcastPlan> {
  const { name, templateName, recipients } = params;

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new BroadcastError(
      'bad_request',
      `A broadcast is capped at ${MAX_RECIPIENTS} recipients per request; split larger sends`,
      400
    );
  }

  // Config (fail fast + provides the audit trail owner already resolved
  // by the caller). Meta send needs phone_number_id + decrypted token.
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();
  if (configError || !config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  const accessToken = decrypt(config.access_token);

  // Template row (once) for header/button components; guard a
  // malformed local row rather than N identical opaque failures.
  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    templateName,
    params.templateLanguage
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
      500
    );
  }
  const templateRow = resolvedTemplate.row;

  // Resolve each recipient to a contact. Invalid phones are dropped
  // (counted as rejected) rather than aborting the whole broadcast.
  // `to` is raw integrator input, so the leading `+` is required — a
  // national-format number would otherwise be delivered to whichever
  // country its leading digits spell (issue #586).
  const resolved: { contactId: string; phone: string; params: string[] }[] = [];
  let rejected = 0;
  for (const r of recipients) {
    const to = typeof r.to === 'string' ? r.to : '';
    const sanitized = parseInternationalPhone(to);
    if (!sanitized) {
      rejected++;
      continue;
    }
    const { id } = await findOrCreateContact(db, accountId, auditUserId, {
      phone: to,
    });
    resolved.push({
      contactId: id,
      phone: sanitized,
      params: Array.isArray(r.params)
        ? r.params.filter((p): p is string => typeof p === 'string')
        : [],
    });
  }

  // Collapse recipients that resolved to the SAME contact (the caller
  // listed a phone twice, or two numbers fuzzy-matched to one contact).
  // Keep the first occurrence so the contact is messaged once and its
  // params aren't silently overwritten by a later duplicate — and so
  // the row↔params pairing below (keyed by contact_id) is unambiguous.
  const seenContact = new Set<string>();
  const deduped = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  if (deduped.length === 0) {
    throw new BroadcastError(
      'bad_request',
      'No recipients had a valid international phone number (leading + and country code, e.g. +14155550123)',
      400
    );
  }

  // Persist the broadcast + its recipients. The count columns
  // (sent/delivered/read/replied/failed) are owned by the DB aggregate
  // trigger (migrations 003/005) and derived purely from
  // broadcast_recipients rows — we deliberately do NOT seed them here
  // (a manual value would be clobbered by the trigger on the first
  // recipient change). `rejected` phones have no recipient row, so they
  // are reported to the caller in the POST response, not in these
  // persisted counts.
  // Insert the parent broadcast and its recipient rows in ONE transaction
  // (migration 037's create_broadcast_with_recipients). Previously these
  // were two separate inserts: if the recipient insert failed, the parent
  // was already persisted with status 'sending' and no recipients, leaving
  // an orphaned campaign that looked like it was sending but had no
  // delivery plan (issue #370). The function body is atomic, so a recipient
  // failure now rolls the parent back and nothing orphaned survives.
  const { data: createdRows, error: createErr } = await db.rpc(
    'create_broadcast_with_recipients',
    {
      p_account_id: accountId,
      p_user_id: auditUserId,
      p_name: name || `API broadcast (${templateName})`,
      p_template_name: templateName,
      p_template_language: resolvedTemplate.language,
      p_total_recipients: deduped.length,
      p_contact_ids: deduped.map((r) => r.contactId),
      // Frozen per-recipient params (migration 038) — without them a
      // resume of this broadcast has no way to reconstruct {{1}}.
      p_template_params: deduped.map((r) => r.params),
    }
  );
  if (createErr || !createdRows || createdRows.length === 0) {
    console.error('[broadcast-core] create broadcast error:', createErr);
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  }

  const broadcastId = createdRows[0].broadcast_id as string;

  if (params.scheduledAt) {
    const { error: schedErr } = await db
      .from('broadcasts')
      .update({
        status: 'scheduled',
        scheduled_at: params.scheduledAt,
        scheduled_timezone: params.scheduledTimezone ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', broadcastId);
    if (schedErr) {
      console.error('[broadcast-core] schedule broadcast error:', schedErr);
      await db.from('broadcasts').delete().eq('id', broadcastId);
      throw new BroadcastError('internal', 'Failed to schedule broadcast', 500);
    }
  }

  // Pair each inserted recipient row back to its phone/params by
  // contact_id — unambiguous now that duplicates are collapsed.
  const byContact = new Map(deduped.map((r) => [r.contactId, r]));
  const planned: PlannedRecipient[] = createdRows.map(
    (row: { recipient_id: string; contact_id: string }) => {
      const r = byContact.get(row.contact_id)!;
      return { recipientRowId: row.recipient_id, phone: r.phone, params: r.params };
    }
  );

  return {
    broadcastId,
    templateName,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken,
    templateRow,
    planned,
    rejected,
  };
}

export interface DeliverBroadcastOptions {
  /** Maximum number of concurrent sends. Defaults to 8 (clamped 1..20). */
  concurrency?: number;
  /**
   * Max failure rate (0.0 to 1.0) before circuit breaker trips to protect
   * the Meta WhatsApp phone number quality rating. Defaults to 0.40 (40%).
   */
  circuitBreakerThreshold?: number;
  /** Minimum processed sends before circuit breaker evaluates. Defaults to 30. */
  circuitBreakerMinSamples?: number;
  /** Minimum interval (ms) between DB cancellation/health checks. Defaults to 1000. */
  statusCheckIntervalMs?: number;
  /**
   * Optional per-worker delay (ms) between sends to avoid bursting thousands
   * of marketing messages faster than Meta delivery webhooks arrive.
   * Defaults to 50ms when total > 20, else 0ms.
   */
  pacingDelayMs?: number;
}

export interface DeliverBroadcastResult {
  totalProcessed: number;
  sentCount: number;
  failedCount: number;
  circuitBreakerTripped: boolean;
  circuitBreakerReason?: string;
  cancelled: boolean;
}

/**
 * Fan out a {@link BroadcastPlan}: send each recipient's template
 * (phone-variant retry) and stamp its `broadcast_recipients` row.
 * Best-effort per recipient — one failure never aborts the rest.
 * Designed to run inside `after()`.
 *
 * Runs concurrently across recipients using a worker pool (default concurrency 8)
 * for 10x-15x throughput, and guards the Meta Business account's quality rating
 * with an automatic safety circuit breaker.
 *
 * The per-status count columns on `broadcasts` are owned by the DB
 * aggregate trigger (migrations 003/005): each recipient-row update
 * below advances them automatically, and later Meta delivery/read
 * webhooks keep advancing them. We therefore never write those columns
 * here — only the terminal `status` — otherwise a manual value would
 * race and clobber the trigger-maintained counts.
 */
export async function deliverBroadcast(
  db: SupabaseClient,
  plan: BroadcastPlan,
  options: DeliverBroadcastOptions = {}
): Promise<DeliverBroadcastResult> {
  const total = plan.planned.length;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 8, 20));
  const circuitBreakerThreshold = options.circuitBreakerThreshold ?? 0.4;
  const circuitBreakerMinSamples = options.circuitBreakerMinSamples ?? 30;
  const statusCheckIntervalMs = options.statusCheckIntervalMs ?? 1000;
  const pacingDelayMs = options.pacingDelayMs ?? (total > 20 ? 50 : 0);

  let totalProcessed = 0;
  let sentCount = 0;
  let failedCount = 0;
  let circuitBreakerTripped = false;
  let circuitBreakerReason: string | undefined;
  let cancelled = false;
  let lastStatusCheckAt = 0;
  let statusCheckInFlight: Promise<boolean> | null = null;
  let minDbFailed: number | null = null;

  async function isBroadcastCancelled(): Promise<boolean> {
    if (cancelled || circuitBreakerTripped) return true;
    const now = Date.now();
    if (now - lastStatusCheckAt < statusCheckIntervalMs) {
      return statusCheckInFlight ? await statusCheckInFlight : false;
    }
    if (!statusCheckInFlight) {
      lastStatusCheckAt = now;
      statusCheckInFlight = (async () => {
        try {
          const { data, error } = await db
            .from('broadcasts')
            .select('status, sent_count, failed_count')
            .eq('id', plan.broadcastId);
          if (!error && Array.isArray(data)) {
            const row = data[0] as
              | { status?: string; sent_count?: number; failed_count?: number }
              | undefined;
            if (!row || row.status !== 'sending') {
              cancelled = true;
            } else if (typeof row.failed_count === 'number') {
              if (minDbFailed === null || row.failed_count < minDbFailed) {
                minDbFailed = row.failed_count;
              }
              const asyncOrSyncFailed = Math.max(
                failedCount,
                row.failed_count - minDbFailed
              );
              const observedProcessed = Math.max(
                totalProcessed,
                sentCount + asyncOrSyncFailed
              );
              if (
                !circuitBreakerTripped &&
                observedProcessed >= circuitBreakerMinSamples
              ) {
                const failureRate = asyncOrSyncFailed / observedProcessed;
                if (failureRate >= circuitBreakerThreshold) {
                  circuitBreakerTripped = true;
                  circuitBreakerReason = `High failure rate (${Math.round(
                    failureRate * 100
                  )}% across ${observedProcessed} sends, including Meta webhook rejections). Halted to protect Meta phone number quality score.`;
                  console.warn(
                    `[broadcast-core] Circuit breaker tripped on broadcast ${plan.broadcastId}: ${circuitBreakerReason}`
                  );
                }
              }
            }
          }
        } catch {
          // Best-effort check; never fail delivery on transient read error
        } finally {
          statusCheckInFlight = null;
        }
        return cancelled || circuitBreakerTripped;
      })();
    }
    return await statusCheckInFlight;
  }

  let currentIndex = 0;

  async function worker() {
    while (currentIndex < total) {
      if (circuitBreakerTripped || cancelled) break;
      if (await isBroadcastCancelled()) break;

      const idx = currentIndex++;
      if (idx >= total) break;

      const recipient = plan.planned[idx];
      const variants = phoneVariants(recipient.phone);
      let sentMessageId: string | null = null;
      let lastError: string | null = null;

      for (const variant of variants) {
        try {
          const result = await sendTemplateMessage({
            phoneNumberId: plan.phoneNumberId,
            accessToken: plan.accessToken,
            to: variant,
            templateName: plan.templateName,
            language: plan.templateLanguage,
            template: plan.templateRow ?? undefined,
            params: recipient.params,
          });
          sentMessageId = result.messageId;
          lastError = null;
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          lastError = message;
          // Only a "recipient not allowed" error is worth another variant.
          if (!isRecipientNotAllowedError(message)) break;
        }
      }

      if (sentMessageId) {
        sentCount++;
        await db
          .from('broadcast_recipients')
          .update({
            status: 'sent',
            sent_at: new Date().toISOString(),
            whatsapp_message_id: sentMessageId,
            error_message: null,
          })
          .eq('id', recipient.recipientRowId);
      } else {
        failedCount++;
        let finalError = lastError || 'Unknown error';
        if (
          finalError.includes('131049') ||
          finalError.toLowerCase().includes('healthy ecosystem') ||
          finalError.toLowerCase().includes('marketing message')
        ) {
          finalError = `[131049] Meta Ecosystem Marketing Limit: ${finalError}`;
        } else if (
          finalError.includes('131026') ||
          finalError.toLowerCase().includes('undeliverable')
        ) {
          finalError = `[131026] Message Undeliverable on WhatsApp: ${finalError}`;
        }

        await db
          .from('broadcast_recipients')
          .update({
            status: 'failed',
            error_message: finalError,
          })
          .eq('id', recipient.recipientRowId);
      }

      const processed = sentCount + failedCount;
      totalProcessed = processed;

      // Circuit breaker: trip if failure rate is unhealthily high after sample threshold
      if (
        !circuitBreakerTripped &&
        processed >= circuitBreakerMinSamples
      ) {
        const failureRate = failedCount / processed;
        if (failureRate >= circuitBreakerThreshold) {
          circuitBreakerTripped = true;
          circuitBreakerReason = `High failure rate (${Math.round(
            failureRate * 100
          )}% across ${processed} sends). Halted to protect Meta phone number quality score.`;
          console.warn(
            `[broadcast-core] Circuit breaker tripped on broadcast ${plan.broadcastId}: ${circuitBreakerReason}`
          );
        }
      }

      if (pacingDelayMs > 0 && currentIndex < total && !circuitBreakerTripped && !cancelled) {
        await new Promise((resolve) => setTimeout(resolve, pacingDelayMs));
      }
    }
  }

  const workerCount = Math.min(concurrency, total);
  const workers = Array.from({ length: workerCount }, () => worker());
  await Promise.all(workers);

  if (!cancelled) {
    await finalizeBroadcastStatus(db, plan.broadcastId);
  }

  return {
    totalProcessed,
    sentCount,
    failedCount,
    circuitBreakerTripped,
    circuitBreakerReason,
    cancelled,
  };
}

/**
 * Flip a broadcast out of `sending` once no recipient is left pending.
 *
 * Derived from the recipient rows rather than from a counter local to
 * one delivery pass: a resume (issue #472) delivers only the leftovers,
 * so "nothing sent *this* pass" must not mark a campaign failed when
 * 800 of its 1 000 recipients went out earlier. `failed` means every
 * single recipient failed; anything else that reached Meta is `sent`,
 * with the per-recipient failures visible in `failed_count`.
 *
 * Per-status counts stay trigger-owned (migrations 003/005) — only the
 * terminal `status` is written here.
 */
export async function finalizeBroadcastStatus(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  const countWhere = async (status: string): Promise<number> => {
    const { count } = await db
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcastId)
      .eq('status', status);
    return count ?? 0;
  };

  // Still work outstanding (a capped resume pass) — leave it 'sending'
  // so the UI keeps offering Resume.
  if ((await countWhere('pending')) > 0) return;

  const failed = await countWhere('failed');
  const { count: total } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId);

  await db
    .from('broadcasts')
    .update({
      status: failed > 0 && failed === (total ?? 0) ? 'failed' : 'sent',
      updated_at: new Date().toISOString(),
    })
    .eq('id', broadcastId);
}
