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
  | 'contact_marketing_cooldown';

export interface RetryEligibilityInput {
  status?: string | null;
  error_message?: string | null;
  sent_at?: string | null;
  created_at?: string | null;
  contact?: {
    whatsapp_undeliverable?: boolean | null;
    marketing_cooldown_until?: string | null;
  } | null;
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
): RetryEligibilityResult {
  if (recipient.contact?.whatsapp_undeliverable) {
    return { retryable: false, reason: 'contact_undeliverable' };
  }

  const cooldownUntil = recipient.contact?.marketing_cooldown_until;
  if (cooldownUntil) {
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
  }

  return { retryable: true };
}
