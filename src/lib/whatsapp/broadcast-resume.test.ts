import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { BroadcastError } from './broadcast-core';
import {
  claimBroadcastDelivery,
  planBroadcastResume,
  releaseBroadcastDelivery,
  RESUME_MAX_PER_REQUEST,
} from './broadcast-resume';

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `decrypted:${v}`,
}));

// ============================================================
// Claim / release — the mutex that stops a double-send.
// ============================================================

interface ClaimCall {
  update: Record<string, unknown>;
  filters: Record<string, unknown>;
  or?: string;
}

function claimDb(returnedRows: unknown[], calls: ClaimCall[]): SupabaseClient {
  return {
    from() {
      const call: ClaimCall = { update: {}, filters: {} };
      const b: Record<string, unknown> = {
        update: (row: Record<string, unknown>) => {
          call.update = row;
          calls.push(call);
          return b;
        },
        eq: (col: string, val: unknown) => {
          call.filters[col] = val;
          return b;
        },
        or: (expr: string) => {
          call.or = expr;
          return b;
        },
        select: async () => ({ data: returnedRows, error: null }),
        then: (resolve: (r: { error: null }) => unknown) =>
          resolve({ error: null }),
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('claimBroadcastDelivery', () => {
  it('claims when the conditional UPDATE matched a row', async () => {
    const calls: ClaimCall[] = [];
    const ok = await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );

    expect(ok).toBe(true);
    expect(calls[0].filters).toEqual({ id: 'bc-1', account_id: 'acct-1' });
    expect(calls[0].update.delivery_locked_at).toBe(
      '2026-08-11T12:00:00.000Z',
    );
  });

  it('refuses when another pass already holds the lock', async () => {
    // The UPDATE's WHERE didn't match — someone else got there first.
    const ok = await claimBroadcastDelivery(
      claimDb([], []),
      'acct-1',
      'bc-1',
    );
    expect(ok).toBe(false);
  });

  it('treats a lock older than the staleness window as abandoned', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );
    // 30 minutes before "now" — a pass whose process died is recoverable
    // without touching the database by hand.
    expect(calls[0].or).toBe(
      'delivery_locked_at.is.null,delivery_locked_at.lt.2026-08-11T11:30:00.000Z',
    );
  });

  it('is scoped to the account, so another tenant cannot claim it', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(claimDb([], calls), 'acct-9', 'bc-1');
    expect(calls[0].filters.account_id).toBe('acct-9');
  });
});

describe('releaseBroadcastDelivery', () => {
  it('clears the lock', async () => {
    const calls: ClaimCall[] = [];
    await releaseBroadcastDelivery(claimDb([], calls), 'bc-1');
    expect(calls[0].update).toEqual({ delivery_locked_at: null });
    expect(calls[0].filters).toEqual({ id: 'bc-1' });
  });
});

// ============================================================
// Planning — which recipients a pass picks up, and with what params.
// ============================================================

interface PlanFixture {
  broadcast?: Record<string, unknown> | null;
  recipients?: Record<string, unknown>[];
  recipientCount?: number;
  config?: Record<string, unknown> | null;
  templates?: Record<string, unknown>[];
}

interface PlanWrites {
  statusFilter?: unknown;
  failedIds?: unknown;
  failedIdBatches?: unknown[];
  failedUpdate?: Record<string, unknown>;
}

function planDb(fx: PlanFixture, writes: PlanWrites = {}): SupabaseClient {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {
        select: () => b,
        eq: () => b,
        order: () => b,
        range: () => b,
        in: (col: string, vals: unknown) => {
          if (col === 'status') writes.statusFilter = vals;
          if (col === 'id') {
            writes.failedIds = vals;
            writes.failedIdBatches = [...(writes.failedIdBatches ?? []), vals];
          }
          return b;
        },
        update: (row: Record<string, unknown>) => {
          writes.failedUpdate = row;
          return b;
        },
        maybeSingle: async () => ({
          data: fx.broadcast === undefined ? null : fx.broadcast,
          error: null,
        }),
        single: async () => ({
          data: fx.config === undefined ? null : fx.config,
          error: null,
        }),
        then: (
          resolve: (r: { data: unknown[]; count?: number; error: null }) => unknown,
        ) => {
          if (table === 'broadcast_recipients') {
            return resolve({
              data: fx.recipients ?? [],
              count: fx.recipientCount,
              error: null,
            });
          }
          if (table === 'message_templates') {
            return resolve({ data: fx.templates ?? [], error: null });
          }
          return resolve({ data: [], error: null });
        },
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

const BROADCAST = {
  id: 'bc-1',
  template_name: 'order_update',
  template_language: 'en_US',
};

const CONFIG = { phone_number_id: 'pn-1', access_token: 'tok' };

function recipient(
  id: string,
  phone: string | null,
  params: unknown = ['A123'],
) {
  return {
    id,
    template_params: params,
    contact: phone ? { phone } : null,
  };
}

describe('planBroadcastResume', () => {
  it('plans the outstanding recipients with their frozen params', async () => {
    const writes: PlanWrites = {};
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [
            recipient('r1', '+15551234567', ['A123', 'Friday']),
            recipient('r2', '+15559876543', ['B456', 'Monday']),
          ],
        },
        writes,
      ),
      'acct-1',
      'bc-1',
      'pending',
    );

    expect(writes.statusFilter).toEqual(['pending']);
    // Phones are stored sanitized (no leading '+'), same as the shape
    // createBroadcast plans — deliverBroadcast feeds them to
    // phoneVariants from here.
    expect(plan.planned).toEqual([
      {
        recipientRowId: 'r1',
        phone: '15551234567',
        params: ['A123', 'Friday'],
      },
      {
        recipientRowId: 'r2',
        phone: '15559876543',
        params: ['B456', 'Monday'],
      },
    ]);
    expect(plan.accessToken).toBe('decrypted:tok');
    expect(remaining).toBe(0);
    expect(unsendable).toBe(0);
  });

  it('scopes to failed rows when retrying, and to both for "all"', async () => {
    const failedWrites: PlanWrites = {};
    await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [recipient('r1', '+15551234567')],
        },
        failedWrites,
      ),
      'acct-1',
      'bc-1',
      'failed',
    );
    expect(failedWrites.statusFilter).toEqual(['failed']);

    const allWrites: PlanWrites = {};
    await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [recipient('r1', '+15551234567')],
        },
        allWrites,
      ),
      'acct-1',
      'bc-1',
      'all',
    );
    expect(allWrites.statusFilter).toEqual(['pending', 'failed']);
  });

  it('treats a missing or malformed params column as no params', async () => {
    const { plan } = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: CONFIG,
        recipients: [
          // Rows created before migration 038 carry NULL.
          recipient('r1', '+15551234567', null),
          recipient('r2', '+15559876543', 'not-an-array'),
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned.map((p) => p.params)).toEqual([[], []]);
  });

  it('fails unsendable rows up front so they stop blocking the status', async () => {
    const writes: PlanWrites = {};
    const { plan, unsendable } = await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [
            recipient('r1', '+15551234567'),
            recipient('r2', null),
            recipient('r3', 'nonsense'),
          ],
        },
        writes,
      ),
      'acct-1',
      'bc-1',
      'pending',
    );

    // Left 'pending', these would keep the broadcast in 'sending'
    // forever — the exact symptom being fixed.
    expect(unsendable).toBe(2);
    expect(writes.failedIds).toEqual(['r2', 'r3']);
    expect(writes.failedUpdate?.status).toBe('failed');
    expect(plan.planned).toHaveLength(1);
  });

  it('caps one pass and reports the leftover', async () => {
    const many = Array.from({ length: RESUME_MAX_PER_REQUEST + 25 }, (_, i) =>
      recipient(`r${i}`, '+1555000' + String(i).padStart(4, '0')),
    );
    const { plan, remaining } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: many }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    // Surfaced to the caller rather than silently dropped.
    expect(remaining).toBe(25);
  });

  it('counts the backlog the 1000-row page did not load', async () => {
    const firstPage = Array.from({ length: RESUME_MAX_PER_REQUEST }, (_, i) =>
      recipient(`r${i}`, '+1555000' + String(i).padStart(4, '0')),
    );
    const { plan, remaining } = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: CONFIG,
        recipients: firstPage,
        recipientCount: 2812,
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    expect(remaining).toBe(2812 - RESUME_MAX_PER_REQUEST);
  });

  it('stamps many unsendable rows in URL-sized batches', async () => {
    const writes: PlanWrites = {};
    const rows = [
      recipient('ok', '+15551234567'),
      ...Array.from({ length: 250 }, (_, i) => recipient(`bad${i}`, null)),
    ];
    const { unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }, writes),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(unsendable).toBe(250);
    const batches = (writes.failedIdBatches ?? []) as string[][];
    expect(batches.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(batches.flat()).toHaveLength(250);
  });

  it('404s a broadcast that is not on this account', async () => {
    await expect(
      planBroadcastResume(
        planDb({ broadcast: null }),
        'acct-1',
        'bc-1',
        'pending',
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('refuses when there is nothing outstanding', async () => {
    await expect(
      planBroadcastResume(
        planDb({ broadcast: BROADCAST, config: CONFIG, recipients: [] }),
        'acct-1',
        'bc-1',
        'failed',
      ),
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('resolves the template row for header + button components', async () => {
    const { plan } = await planBroadcastResume(
      planDb({
        broadcast: { ...BROADCAST, template_language: 'en_US' },
        config: CONFIG,
        recipients: [recipient('r1', '+15551234567')],
        templates: [
          {
            id: 'tpl-1',
            user_id: 'u-1',
            name: 'order_update',
            // Synced from Meta as bare 'en' — the resolver bridges it.
            language: 'en',
            body_text: 'Your order {{1}} ships on {{2}}',
          },
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.templateRow?.language).toBe('en');
  });

  it('skips [131026] undeliverable and fresh [131049] failures when retrying failed', async () => {
    const recent = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const expiredCooldown = new Date(Date.now() - 80 * 60 * 60 * 1000).toISOString();
    const result = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: CONFIG,
        recipients: [
          {
            id: 'r-undeliv',
            status: 'failed',
            error_message: '[131026] Message Undeliverable',
            sent_at: expiredCooldown,
            template_params: [],
            contact: { phone: '+15551234567' },
          },
          {
            id: 'r-cap-fresh',
            status: 'failed',
            error_message: '[131049] Meta Marketing Frequency Cap',
            sent_at: recent,
            template_params: [],
            contact: { phone: '+15551234568' },
          },
          {
            id: 'r-cap-old',
            status: 'failed',
            error_message: '[131049] Meta Marketing Frequency Cap',
            sent_at: expiredCooldown,
            template_params: [],
            contact: { phone: '+15551234569' },
          },
        ],
      }),
      'acct-1',
      'bc-1',
      'failed'
    );

    expect(result.skippedUndeliverable).toBe(1);
    expect(result.skippedCooldown).toBe(1);
    expect(result.plan.planned.map((p) => p.recipientRowId)).toEqual(['r-cap-old']);
  });

  it('pages past >1000 skipped failed rows to reach retryable recipients on later pages', async () => {
    const recent = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const expired = new Date(Date.now() - 90 * 60 * 60 * 1000).toISOString();
    const allFailed = [
      // First page: 994 skipped rows + 6 retryable rows
      ...Array.from({ length: 500 }, (_, i) => ({
        id: `undeliv-${i}`,
        status: 'failed',
        error_message: '[131026] Message Undeliverable',
        sent_at: expired,
        template_params: [],
        contact: { phone: '+1555100' + String(i).padStart(4, '0') },
      })),
      ...Array.from({ length: 494 }, (_, i) => ({
        id: `cool-${i}`,
        status: 'failed',
        error_message: '[131049] Meta Marketing Frequency Cap',
        sent_at: recent,
        template_params: [],
        contact: { phone: '+1555200' + String(i).padStart(4, '0') },
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `retry-p1-${i}`,
        status: 'failed',
        error_message: '[131049] Meta Marketing Frequency Cap',
        sent_at: expired,
        template_params: [],
        contact: { phone: '+1555300' + String(i).padStart(4, '0') },
      })),
      // Second page: 400 more retryable rows past the 1000-row boundary
      ...Array.from({ length: 400 }, (_, i) => ({
        id: `retry-p2-${i}`,
        status: 'failed',
        error_message: '[131049] Meta Marketing Frequency Cap',
        sent_at: expired,
        template_params: [],
        contact: { phone: '+1555400' + String(i).padStart(4, '0') },
      })),
    ];

    let rangeFrom = 0;
    let rangeTo = allFailed.length - 1;
    const pagedDb = {
      from(table: string) {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          in: () => b,
          order: () => b,
          range: (from: number, to: number) => {
            rangeFrom = from;
            rangeTo = to;
            return b;
          },
          maybeSingle: async () => ({ data: BROADCAST, error: null }),
          single: async () => ({ data: CONFIG, error: null }),
          then: (
            resolve: (r: { data: unknown[]; count?: number; error: null }) => unknown,
          ) => {
            if (table === 'broadcast_recipients') {
              return resolve({
                data: allFailed.slice(rangeFrom, rangeTo + 1),
                count: allFailed.length,
                error: null,
              });
            }
            return resolve({ data: [], error: null });
          },
        };
        return b;
      },
    } as unknown as SupabaseClient;

    const result = await planBroadcastResume(pagedDb, 'acct-1', 'bc-1', 'failed');
    expect(result.skippedUndeliverable).toBe(500);
    expect(result.skippedCooldown).toBe(494);
    expect(result.plan.planned).toHaveLength(406);
    expect(result.remaining).toBe(0);
  });
});
