import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createBroadcast,
  deliverBroadcast,
  finalizeBroadcastStatus,
  BroadcastError,
  type BroadcastPlan,
} from './broadcast-core';

// Contact resolution and token decryption are exercised elsewhere — stub
// them so these tests focus on the persistence boundary.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-access-token',
}));
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: vi.fn(async () => ({ id: 'c1' })),
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: vi.fn(async ({ to }: { to: string }) => {
    if (to.includes('fail-meta-limit')) {
      throw new Error('[131049] healthy ecosystem engagement: marketing message limit');
    }
    if (to.includes('fail-invalid')) {
      throw new Error('[131026] Message undeliverable');
    }
    return { messageId: `wamid.${to}` };
  }),
}));

// These assertions all fire in the pure validation prologue, before
// any Supabase call — a bare stub is enough.
const db = {} as SupabaseClient;

describe('createBroadcast validation', () => {
  it('rejects a missing template_name', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: '',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an empty recipient list', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [],
      })
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('rejects more than 1000 recipients', async () => {
    const recipients = Array.from({ length: 1001 }, () => ({
      to: '+14155550123',
    }));
    await expect(
      createBroadcast(db, 'acc', 'user', { templateName: 'promo', recipients })
    ).rejects.toMatchObject({ status: 400 });
  });
});

// Build a Supabase-shaped mock that gets createBroadcast past its config +
// template lookups and into persistence. `rpcResult` is what the atomic
// create_broadcast_with_recipients RPC returns.
function makeDb(rpcResult: { data: unknown; error: unknown }) {
  const calls = {
    rpc: [] as { name: string; args: unknown }[],
    // Incremented if the OLD non-atomic path (a direct broadcasts /
    // broadcast_recipients insert) is ever reached — it must not be.
    usedDirectInsert: 0,
  };
  const database = {
    from(table: string) {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: { phone_number_id: 'pn-1', access_token: 'enc' },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'message_templates') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        };
        return chain;
      }
      if (table === 'broadcasts' || table === 'broadcast_recipients') {
        calls.usedDirectInsert++;
        return {
          insert: () => ({
            select: () => ({
              single: () =>
                Promise.resolve({ data: { id: 'orphan' }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table: ${table}`);
    },
    rpc(name: string, args: unknown) {
      calls.rpc.push({ name, args });
      return Promise.resolve(rpcResult);
    },
  } as unknown as SupabaseClient;
  return { db: database, calls };
}

describe('createBroadcast recipient validation (#586)', () => {
  it('counts a recipient without a leading + as rejected instead of sending it abroad', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '4155551212' }, // US national → Meta would read +41 (Switzerland)
        { to: '14155550123' }, // country code but no + — indistinguishable
        { to: '+14155550123' },
      ],
    });

    expect(plan.rejected).toBe(2);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('fails the whole request when no recipient carries a country code', async () => {
    const { db, calls } = makeDb({ data: [], error: null });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '4155551212' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(calls.rpc).toHaveLength(0);
  });
});

describe('createBroadcast atomicity (#370)', () => {
  it('creates parent + recipients through the atomic RPC, never a bare parent insert', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });

    expect(calls.rpc).toHaveLength(1);
    expect(calls.rpc[0].name).toBe('create_broadcast_with_recipients');
    expect(calls.usedDirectInsert).toBe(0);
    expect(plan.broadcastId).toBe('b-1');
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('throws and leaves no orphaned parent when the atomic create fails', async () => {
    const { db, calls } = makeDb({
      data: null,
      error: { message: 'recipient insert failed' },
    });

    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toBeInstanceOf(BroadcastError);

    // The RPC was the only persistence attempt; because it runs both
    // inserts in a single transaction, its failure rolls the parent back —
    // there is no separate parent insert that could survive as an orphan.
    expect(calls.rpc).toHaveLength(1);
    expect(calls.usedDirectInsert).toBe(0);
  });
});

// ============================================================
// Terminal status (#472). Derived from the recipient rows, not from a
// counter local to one delivery pass — a resume only sends the
// leftovers, so "nothing sent this pass" must not condemn a campaign
// that already delivered hundreds.
// ============================================================

function statusDb(
  counts: Record<string, number>,
  total: number,
  writes: { update?: Record<string, unknown> },
) {
  return {
    from(table: string) {
      let status: string | null = null;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          if (col === 'status') status = val as string;
          return b;
        },
        update: (row: Record<string, unknown>) => {
          if (table === 'broadcasts') writes.update = row;
          return b;
        },
        then: (resolve: (r: { count: number; error: null }) => unknown) =>
          resolve({
            count: status === null ? total : (counts[status] ?? 0),
            error: null,
          }),
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('finalizeBroadcastStatus', () => {
  it('leaves a capped pass in "sending" while recipients are still pending', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(statusDb({ pending: 25 }, 1025, writes), 'b-1');
    // No write at all — the UI keeps offering Resume.
    expect(writes.update).toBeUndefined();
  });

  it('marks a fully-failed broadcast failed', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 10 }, 10, writes),
      'b-1',
    );
    expect(writes.update?.status).toBe('failed');
  });

  it('marks a partially-failed broadcast sent', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 3 }, 10, writes),
      'b-1',
    );
    // 7 people got the message; failed_count carries the other 3.
    expect(writes.update?.status).toBe('sent');
  });

  it('does not condemn a campaign whose resume pass sent nothing new', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    // 800 delivered on the original pass, the 200-recipient resume all
    // failed. Pre-fix this wrote 'failed' off a pass-local counter.
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 200 }, 1000, writes),
      'b-1',
    );
    expect(writes.update?.status).toBe('sent');
  });
});

describe('deliverBroadcast concurrency and safety', () => {
  function makeDeliveryDb() {
    const updates: Record<string, unknown>[] = [];
    const db = {
      from(table: string) {
        const query: Record<string, unknown> = {
          select: () => query,
          eq: () => query,
          update: (data: Record<string, unknown>) => {
            updates.push({ table, ...data });
            return query;
          },
          then: (resolve: (r: { count: number; error: null }) => unknown) =>
            resolve({ count: 0, error: null }),
        };
        return query;
      },
    } as unknown as SupabaseClient;

    return { db, updates };
  }

  it('delivers recipients concurrently and stamps sent status', async () => {
    const { db, updates } = makeDeliveryDb();
    const plan: BroadcastPlan = {
      broadcastId: 'bc-1',
      templateName: 'promo',
      templateLanguage: 'en',
      phoneNumberId: 'pn-1',
      accessToken: 'tok-1',
      templateRow: null,
      rejected: 0,
      planned: [
        { recipientRowId: 'r-1', phone: '+14155550001', params: [] },
        { recipientRowId: 'r-2', phone: '+14155550002', params: [] },
        { recipientRowId: 'r-3', phone: '+14155550003', params: [] },
      ],
    };

    const result = await deliverBroadcast(db, plan, { concurrency: 3 });

    expect(result.sentCount).toBe(3);
    expect(result.failedCount).toBe(0);
    expect(result.circuitBreakerTripped).toBe(false);

    const recipientUpdates = updates.filter((u) => u.table === 'broadcast_recipients');
    expect(recipientUpdates).toHaveLength(3);
    expect(recipientUpdates.every((u) => u.status === 'sent')).toBe(true);
  });

  it('trips the circuit breaker when failure rate crosses threshold', async () => {
    const { db, updates } = makeDeliveryDb();
    const planned = Array.from({ length: 15 }, (_, i) => ({
      recipientRowId: `r-${i}`,
      phone: i < 10 ? `+1415fail-meta-limit-${i}` : `+141555500${i}`,
      params: [],
    }));

    const plan: BroadcastPlan = {
      broadcastId: 'bc-2',
      templateName: 'promo',
      templateLanguage: 'en',
      phoneNumberId: 'pn-1',
      accessToken: 'tok-1',
      templateRow: null,
      rejected: 0,
      planned,
    };

    const result = await deliverBroadcast(db, plan, {
      concurrency: 2,
      circuitBreakerMinSamples: 5,
      circuitBreakerThreshold: 0.5,
    });

    expect(result.circuitBreakerTripped).toBe(true);
    expect(result.circuitBreakerReason).toContain('High failure rate');
    // Not all 15 should have run because circuit breaker halted it early
    expect(result.totalProcessed).toBeLessThan(15);

    // Verify error categorization tags
    const failedUpdates = updates.filter(
      (u) => u.table === 'broadcast_recipients' && u.status === 'failed'
    );
    expect(failedUpdates.length).toBeGreaterThan(0);
    expect(failedUpdates[0].error_message).toContain('[131049] Meta Ecosystem Marketing Limit');
  });

  it('halts immediately when broadcast status is stopped/deleted mid-pass', async () => {
    let broadcastStatus: string | null = 'sending';
    let recipientSendCount = 0;
    const db = {
      from(table: string) {
        const query: Record<string, unknown> = {
          select: () => query,
          eq: () => query,
          update: () => {
            if (table === 'broadcast_recipients') {
              recipientSendCount++;
              if (recipientSendCount >= 2) {
                broadcastStatus = 'failed';
              }
            }
            return query;
          },
          then: (resolve: (r: unknown) => unknown) => {
            if (table === 'broadcasts') {
              return resolve({
                data: broadcastStatus ? [{ status: broadcastStatus }] : [],
                error: null,
              });
            }
            return resolve({ count: 0, error: null });
          },
        };
        return query;
      },
    } as unknown as SupabaseClient;

    const planned = Array.from({ length: 10 }, (_, i) => ({
      recipientRowId: `r-${i}`,
      phone: `+1415555000${i}`,
      params: [],
    }));

    const result = await deliverBroadcast(
      db,
      {
        broadcastId: 'bc-stop',
        templateName: 'promo',
        templateLanguage: 'en',
        phoneNumberId: 'pn-1',
        accessToken: 'tok-1',
        templateRow: null,
        rejected: 0,
        planned,
      },
      { concurrency: 1, statusCheckIntervalMs: 0 }
    );

    expect(result.cancelled).toBe(true);
    expect(result.totalProcessed).toBeLessThan(10);
  });

  it('trips the circuit breaker on asynchronous webhook failed_count', async () => {
    let sentSends = 0;
    const db = {
      from(table: string) {
        const query: Record<string, unknown> = {
          select: () => query,
          eq: () => query,
          update: () => {
            if (table === 'broadcast_recipients') {
              sentSends++;
            }
            return query;
          },
          then: (resolve: (r: unknown) => unknown) => {
            if (table === 'broadcasts') {
              // Simulate Meta sending async 131049/131026 webhooks once 5 are sent.
              const asyncFailed = sentSends >= 5 ? sentSends : 0;
              return resolve({
                data: [
                  {
                    status: 'sending',
                    sent_count: sentSends - asyncFailed,
                    failed_count: asyncFailed,
                  },
                ],
                error: null,
              });
            }
            return resolve({ count: 0, error: null });
          },
        };
        return query;
      },
    } as unknown as SupabaseClient;

    const planned = Array.from({ length: 12 }, (_, i) => ({
      recipientRowId: `r-${i}`,
      phone: `+1415555000${i}`,
      params: [],
    }));

    const result = await deliverBroadcast(
      db,
      {
        broadcastId: 'bc-async-cb',
        templateName: 'promo',
        templateLanguage: 'en',
        phoneNumberId: 'pn-1',
        accessToken: 'tok-1',
        templateRow: null,
        rejected: 0,
        planned,
      },
      {
        concurrency: 1,
        circuitBreakerMinSamples: 5,
        circuitBreakerThreshold: 0.4,
        statusCheckIntervalMs: 0,
      }
    );

    expect(result.circuitBreakerTripped).toBe(true);
    expect(result.circuitBreakerReason).toContain('Meta webhook rejections');
    expect(result.totalProcessed).toBeLessThan(12);
  });
});
