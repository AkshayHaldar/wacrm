import { describe, expect, it } from 'vitest';

import {
  classifyRecipientFailure,
  evaluateRetryEligibility,
  MARKETING_CAP_RETRY_COOLDOWN_MS,
} from './broadcast-failures';

describe('classifyRecipientFailure', () => {
  it('classifies 131049 ecosystem cap messages', () => {
    expect(
      classifyRecipientFailure(
        '[131049] This message was not delivered to maintain healthy ecosystem engagement.'
      )
    ).toBe('ecosystem_cap');
    expect(
      classifyRecipientFailure('Meta Ecosystem Marketing Limit: marketing message limit')
    ).toBe('ecosystem_cap');
  });

  it('classifies 131026 undeliverable messages', () => {
    expect(
      classifyRecipientFailure('[131026] Message undeliverable: Message Undeliverable.')
    ).toBe('undeliverable');
  });

  it('classifies other error messages and returns null for empty', () => {
    expect(classifyRecipientFailure('Network timeout')).toBe('other');
    expect(classifyRecipientFailure(null)).toBeNull();
    expect(classifyRecipientFailure('')).toBeNull();
  });
});

describe('evaluateRetryEligibility', () => {
  const now = new Date('2026-12-06T12:00:00Z');

  it('excludes [131026] undeliverable failures permanently', () => {
    expect(
      evaluateRetryEligibility(
        {
          status: 'failed',
          error_message: '[131026] Message Undeliverable',
          sent_at: '2026-11-01T12:00:00Z',
        },
        now
      )
    ).toEqual({ retryable: false, reason: 'undeliverable_131026' });
  });

  it('excludes [131049] failures within the 72-hour cooldown', () => {
    const recent = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    expect(
      evaluateRetryEligibility(
        {
          status: 'failed',
          error_message: '[131049] Meta Marketing Frequency Cap',
          sent_at: recent,
        },
        now
      )
    ).toEqual({ retryable: false, reason: 'marketing_cap_cooldown' });
  });

  it('allows [131049] failures once the 72-hour cooldown has elapsed', () => {
    const old = new Date(
      now.getTime() - MARKETING_CAP_RETRY_COOLDOWN_MS - 60_000
    ).toISOString();
    expect(
      evaluateRetryEligibility(
        {
          status: 'failed',
          error_message: '[131049] Meta Marketing Frequency Cap',
          sent_at: old,
        },
        now
      )
    ).toEqual({ retryable: true });
  });

  it('respects contact-level suppression and cooldown flags', () => {
    expect(
      evaluateRetryEligibility(
        {
          status: 'pending',
          contact: { whatsapp_undeliverable: true },
        },
        now
      )
    ).toEqual({ retryable: false, reason: 'contact_undeliverable' });

    expect(
      evaluateRetryEligibility(
        {
          status: 'pending',
          contact: {
            marketing_cooldown_until: '2026-12-08T00:00:00Z',
          },
        },
        now
      )
    ).toEqual({ retryable: false, reason: 'contact_marketing_cooldown' });
  });

  it('allows generic transient failures to retry', () => {
    expect(
      evaluateRetryEligibility(
        {
          status: 'failed',
          error_message: 'Temporary 500 from Meta',
          sent_at: '2026-12-06T11:55:00Z',
        },
        now
      )
    ).toEqual({ retryable: true });
  });
});
