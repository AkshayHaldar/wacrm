import { describe, expect, it } from 'vitest';

import {
  classifyContactSuppression,
  classifyRecipientFailure,
  evaluateRetryEligibility,
  extractMetaErrorCode,
  groupOtherFailures,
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

    expect(
      evaluateRetryEligibility(
        {
          status: 'pending',
          contact: {
            marketing_opted_out: true,
          },
        },
        now
      )
    ).toEqual({ retryable: false, reason: 'contact_marketing_opted_out' });

    expect(
      evaluateRetryEligibility(
        {
          status: 'pending',
          contact: {
            marketing_opted_out: true,
            marketing_cooldown_until: '2026-12-08T00:00:00Z',
          },
        },
        now,
        { isMarketingTemplate: false }
      )
    ).toEqual({ retryable: true });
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

  it('excludes permanent Meta delivery failures (131050 opt-out, 130472 experiment, 132xxx template)', () => {
    for (const msg of [
      '[131050] Unable to deliver marketing message: user opted out of marketing messages',
      '[130472] User number is part of an experiment',
      '[132000] Number of parameters does not match the expected number of params',
    ]) {
      expect(
        evaluateRetryEligibility(
          {
            status: 'failed',
            error_message: msg,
            sent_at: '2026-12-01T12:00:00Z',
          },
          now
        )
      ).toEqual({ retryable: false, reason: 'permanent_meta_error' });
    }
  });
});

describe('extractMetaErrorCode & groupOtherFailures', () => {
  it('extracts Meta error codes from bracketed, parenthesized, and plain strings', () => {
    expect(extractMetaErrorCode('[130472] Experiment')).toBe(130472);
    expect(extractMetaErrorCode('(#131050) Opted out')).toBe(131050);
    expect(extractMetaErrorCode('Meta error 132001')).toBe(132001);
    expect(extractMetaErrorCode('Network timeout')).toBeNull();
  });

  it('groups non-131026 and non-131049 failures with counts and retryability', () => {
    expect(
      groupOtherFailures([
        { status: 'failed', error_message: '[131049] Cap' },
        { status: 'failed', error_message: '[131026] Undeliverable' },
        { status: 'failed', error_message: '[130472] Experiment holdout' },
        { status: 'failed', error_message: '[130472] Experiment holdout' },
        { status: 'failed', error_message: 'Temporary 500 from Meta' },
        { status: 'sent', error_message: 'Ignored non-failed row' },
      ])
    ).toEqual([
      { label: '[130472] Experiment holdout', count: 2, retryable: false },
      { label: 'Temporary 500 from Meta', count: 1, retryable: true },
    ]);
  });
});

describe('classifyContactSuppression', () => {
  const nowMs = new Date('2026-12-06T12:00:00Z').getTime();

  it('suppresses undeliverable across all templates, and cooldown/opt-out only for marketing', () => {
    expect(
      classifyContactSuppression({ whatsapp_undeliverable: true }, false, nowMs)
    ).toBe('undeliverable');
    expect(
      classifyContactSuppression({ marketing_opted_out: true }, true, nowMs)
    ).toBe('opted_out');
    expect(
      classifyContactSuppression({ marketing_opted_out: true }, false, nowMs)
    ).toBeNull();
    expect(
      classifyContactSuppression(
        { marketing_cooldown_until: '2026-12-08T00:00:00Z' },
        true,
        nowMs
      )
    ).toBe('cooldown');
  });
});
