/**
 * Pure classification and retry-eligibility helpers for WhatsApp broadcast
 * recipient failures.
 *
 * Shared by both the server-side resume planner (`broadcast-resume.ts`) and
 * the broadcast detail UI (`broadcasts/[id]/page.tsx`) so the counts shown
 * to the operator match what the server will actually send.
 */

export type BroadcastFailureCategory = 'ecosystem_cap' | 'undeliverable' | 'other';

/**
 * Minimum cooldown before retrying a Meta [131049] marketing frequency cap
 * failure. Meta rejects immediate retries; waiting 72h gives the recipient's
 * cross-business marketing budget time to replenish.
 */
export const MARKETING_CAP_RETRY_COOLDOWN_MS = 72 * 60 * 60 * 1000;

export type FailureSkipReason =
  | 'undeliverable_131026'
  | 'marketing_cap_cooldown'
  | 'contact_undeliverable'
  | 'contact_marketing_cooldown'
  | 'contact_marketing_opted_out'
  | 'permanent_meta_error';

/**
 * Meta Cloud API delivery codes that should not be retried automatically
 * on the same broadcast recipient:
 * - 131050: Recipient opted out of marketing messages from this business.
 * - 130472: Recipient's number is part of a Meta marketing experiment holdout.
 * - 131021: Recipient cannot be the same as the sender business number.
 * - 132xxx: Template missing / paused / disabled / parameter mismatch
 *           (retrying with frozen recipient params will always fail).
 */
export const NON_RETRYABLE_META_CODES = new Set<number>([
  130472,
  131021,
  131050,
  132000,
  132001,
  132005,
  132007,
  132012,
  132015,
  132016,
]);

/**
 * Extract a numeric Meta error code (e.g. `[131049]`, `(#130472)`, `code 131050`)
 * from a stored `error_message` string.
 */
export function extractMetaErrorCode(
  errorMessage: string | null | undefined,
): number | null {
  if (!errorMessage) return null;
  const bracketMatch = errorMessage.match(/\[(\d{4,6})\]/);
  if (bracketMatch) return Number(bracketMatch[1]);
  const parenMatch = errorMessage.match(/\(#(\d{4,6})\)/);
  if (parenMatch) return Number(parenMatch[1]);
  const codeMatch = errorMessage.match(/\b(13\d{4})\b/);
  if (codeMatch) return Number(codeMatch[1]);
  return null;
}

export function isNonRetryableMetaFailure(
  errorMessage: string | null | undefined,
): boolean {
  if (!errorMessage) return false;
  const code = extractMetaErrorCode(errorMessage);
  if (code !== null && NON_RETRYABLE_META_CODES.has(code)) {
    return true;
  }
  const msg = errorMessage.toLowerCase();
  return (
    msg.includes('part of an experiment') ||
    msg.includes('opted out of marketing') ||
    msg.includes('chosen to stop receiving marketing')
  );
}

export interface RetryEligibilityInput {
  status?: string | null;
  error_message?: string | null;
  sent_at?: string | null;
  created_at?: string | null;
  contact?: {
    whatsapp_undeliverable?: boolean | null;
    marketing_cooldown_until?: string | null;
    marketing_opted_out?: boolean | null;
  } | null;
}

export interface RetryEligibilityOptions {
  /**
   * When false (e.g. Utility or Authentication template), marketing-only
   * opt-out and 131049 frequency-cap contact flags do not suppress delivery.
   * Defaults to true.
   */
  isMarketingTemplate?: boolean;
}

export type RetryEligibilityResult =
  | { retryable: true }
  | { retryable: false; reason: FailureSkipReason };

/**
 * Categorize a `broadcast_recipients.error_message` string into Meta's
 * actionable failure buckets.
 */
export function classifyRecipientFailure(
  errorMessage: string | null | undefined,
): BroadcastFailureCategory | null {
  if (!errorMessage) return null;
  const msg = errorMessage.toLowerCase();
  if (
    msg.includes('131049') ||
    msg.includes('ecosystem') ||
    msg.includes('marketing message') ||
    msg.includes('frequency cap')
  ) {
    return 'ecosystem_cap';
  }
  if (msg.includes('131026') || msg.includes('undeliverable')) {
    return 'undeliverable';
  }
  return 'other';
}

/**
 * Decide whether a recipient row is safe to include in a retry/resume pass.
 *
 * - Never retries [131026] undeliverable numbers or contacts flagged
 *   `whatsapp_undeliverable` (protects Meta phone quality score).
 * - Holds [131049] marketing frequency-cap failures in a 72-hour cooldown
 *   so an immediate Retry click doesn't hammer Meta with guaranteed rejections.
 */
export function evaluateRetryEligibility(
  recipient: RetryEligibilityInput,
  now: Date = new Date(),
  options: RetryEligibilityOptions = {},
): RetryEligibilityResult {
  const isMarketing = options.isMarketingTemplate ?? true;

  if (recipient.contact?.whatsapp_undeliverable) {
    return { retryable: false, reason: 'contact_undeliverable' };
  }

  if (isMarketing && recipient.contact?.marketing_opted_out) {
    return { retryable: false, reason: 'contact_marketing_opted_out' };
  }

  const cooldownUntil = recipient.contact?.marketing_cooldown_until;
  if (isMarketing && cooldownUntil) {
    const cooldownMs = new Date(cooldownUntil).getTime();
    if (Number.isFinite(cooldownMs) && cooldownMs > now.getTime()) {
      return { retryable: false, reason: 'contact_marketing_cooldown' };
    }
  }

  if (recipient.status === 'failed' || recipient.error_message) {
    const category = classifyRecipientFailure(recipient.error_message);
    if (category === 'undeliverable') {
      return { retryable: false, reason: 'undeliverable_131026' };
    }
    if (category === 'ecosystem_cap') {
      const attemptRef = recipient.sent_at ?? recipient.created_at;
      if (attemptRef) {
        const attemptMs = new Date(attemptRef).getTime();
        if (
          Number.isFinite(attemptMs) &&
          now.getTime() - attemptMs < MARKETING_CAP_RETRY_COOLDOWN_MS
        ) {
          return { retryable: false, reason: 'marketing_cap_cooldown' };
        }
      } else {
        // Without a timestamp we cannot prove the 72h cooldown elapsed.
        return { retryable: false, reason: 'marketing_cap_cooldown' };
      }
    }
    if (isNonRetryableMetaFailure(recipient.error_message)) {
      return { retryable: false, reason: 'permanent_meta_error' };
    }
  }

  return { retryable: true };
}

export interface OtherFailureGroup {
  label: string;
  count: number;
  retryable: boolean;
}

/**
 * Group non-131026 / non-131049 failure messages by error label so the
 * broadcast detail panel can surface exact Meta error reasons.
 */
export function groupOtherFailures(
  recipients: readonly Pick<RetryEligibilityInput, 'status' | 'error_message'>[],
): OtherFailureGroup[] {
  const counts = new Map<string, { count: number; retryable: boolean }>();
  for (const r of recipients) {
    if (r.status !== 'failed') continue;
    const category = classifyRecipientFailure(r.error_message);
    if (category === 'ecosystem_cap' || category === 'undeliverable') continue;
    const label = r.error_message?.trim() || 'Unknown delivery failure';
    const existing = counts.get(label);
    if (existing) {
      existing.count++;
    } else {
      counts.set(label, {
        count: 1,
        retryable: !isNonRetryableMetaFailure(r.error_message),
      });
    }
  }
  return Array.from(counts.entries())
    .map(([label, info]) => ({ label, count: info.count, retryable: info.retryable }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export type ContactSuppressionReason =
  | 'undeliverable'
  | 'opted_out'
  | 'cooldown'
  | null;

export interface ContactSuppressionInput {
  whatsapp_undeliverable?: boolean | null;
  marketing_cooldown_until?: string | null;
  marketing_opted_out?: boolean | null;
}

/**
 * Shared contact-level suppression check used by both broadcast creation and
 * pre-send audience preview so counts always match exactly.
 */
export function classifyContactSuppression(
  contact: ContactSuppressionInput,
  isMarketingTemplate: boolean,
  nowMs: number = Date.now(),
): ContactSuppressionReason {
  if (contact.whatsapp_undeliverable) {
    return 'undeliverable';
  }
  if (isMarketingTemplate && contact.marketing_opted_out) {
    return 'opted_out';
  }
  if (isMarketingTemplate && contact.marketing_cooldown_until) {
    const cooldownMs = new Date(contact.marketing_cooldown_until).getTime();
    if (Number.isFinite(cooldownMs) && cooldownMs > nowMs) {
      return 'cooldown';
    }
  }
  return null;
}
