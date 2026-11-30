import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  broadcastRow: null as Record<string, unknown> | null,
  pendingCount: 0,
  claimSucceeds: true,
  callerAccountId: 'acc-1',
  callerUserId: 'user-1',
  updates: [] as Record<string, unknown>[],
  afterCallbacks: [] as Array<() => Promise<void> | void>,
  ranPasses: [] as string[],
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
  after: (fn: () => Promise<void> | void) => {
    h.afterCallbacks.push(fn);
  },
}));

vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { broadcast: { limit: 20, windowMs: 60_000 } },
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => ({ status: 429 }),
}));

function buildMockSupabase() {
  return {
    from(table: string) {
      if (table === 'broadcast_recipients') {
        return {
          select() {
            const chain = {
              eq() {
                return chain;
              },
              then(resolve: (v: { count: number; error: null }) => unknown) {
                return Promise.resolve({ count: h.pendingCount, error: null }).then(
                  resolve
                );
              },
            };
            return chain;
          },
        };
      }

      if (table === 'broadcasts') {
        return {
          select() {
            const filters: Record<string, unknown> = {};
            const chain = {
              eq(col: string, val: unknown) {
                filters[col] = val;
                return chain;
              },
              maybeSingle: async () => {
                if (
                  !h.broadcastRow ||
                  h.broadcastRow.id !== filters.id ||
                  h.broadcastRow.account_id !== filters.account_id
                ) {
                  return { data: null, error: null };
                }
                return { data: h.broadcastRow, error: null };
              },
            };
            return chain;
          },
          update(patch: Record<string, unknown>) {
            const filters: Record<string, unknown> = {};
            const inFilters: Record<string, unknown[]> = {};
            const chain = {
              eq(col: string, val: unknown) {
                filters[col] = val;
                return chain;
              },
              in(col: string, vals: unknown[]) {
                inFilters[col] = vals;
                return chain;
              },
              or() {
                return chain;
              },
              select() {
                return chain;
              },
              maybeSingle: async () => {
                if (!h.claimSucceeds || !h.broadcastRow) {
                  return { data: null, error: null };
                }
                const statusAllowed = inFilters.status
                  ? inFilters.status.includes(h.broadcastRow.status)
                  : filters.status
                    ? h.broadcastRow.status === filters.status
                    : true;
                if (!statusAllowed) {
                  return { data: null, error: null };
                }
                h.updates.push(patch);
                h.broadcastRow = { ...h.broadcastRow, ...patch };
                return { data: h.broadcastRow, error: null };
              },
            };
            return chain;
          },
        };
      }

      throw new Error(`Unexpected table ${table}`);
    },
  };
}

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    supabase: buildMockSupabase(),
    accountId: h.callerAccountId,
    userId: h.callerUserId,
    role: 'agent',
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => buildMockSupabase(),
}));

vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  DELIVERY_LOCK_STALE_MS: 30 * 60 * 1000,
  releaseBroadcastDelivery: vi.fn(async () => {}),
  planBroadcastResume: vi.fn(async (_db: unknown, _acc: string, id: string) => ({
    plan: {
      broadcastId: id,
      templateName: 'promo',
      templateLanguage: 'en_US',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      templateRow: null,
      planned: [{ recipientRowId: 'r-1', phone: '+14155550100', params: [] }],
      rejected: 0,
    },
    remaining: 0,
    unsendable: 0,
  })),
}));

vi.mock('@/lib/whatsapp/broadcast-runner', () => ({
  runBroadcastPass: vi.fn(async (_admin: unknown, _acc: string, id: string) => {
    h.ranPasses.push(id);
  }),
}));

import { PATCH, POST, DELETE } from './route';

describe('/api/whatsapp/broadcast/[id]/schedule', () => {
  beforeEach(() => {
    h.broadcastRow = {
      id: 'bc-1',
      account_id: 'acc-1',
      status: 'scheduled',
      scheduled_at: '2026-12-01T12:00:00.000Z',
      scheduled_timezone: 'UTC',
    };
    h.pendingCount = 5;
    h.claimSucceeds = true;
    h.updates = [];
    h.afterCallbacks = [];
    h.ranPasses = [];
  });

  it('PATCH rejects past timestamps with 400', async () => {
    const res = (await PATCH(
      new Request('http://localhost', {
        method: 'PATCH',
        body: JSON.stringify({ scheduled_at: '2020-01-01T00:00:00.000Z' }),
      }),
      { params: Promise.resolve({ id: 'bc-1' }) }
    )) as unknown as { status: number };
    expect(res.status).toBe(400);
  });

  it('PATCH updates scheduled_at on a scheduled broadcast', async () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    const res = (await PATCH(
      new Request('http://localhost', {
        method: 'PATCH',
        body: JSON.stringify({
          scheduled_at: future,
          scheduled_timezone: 'Asia/Karachi',
        }),
      }),
      { params: Promise.resolve({ id: 'bc-1' }) }
    )) as unknown as { status: number; body: { success: boolean } };

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(h.broadcastRow?.scheduled_at).toBe(future);
    expect(h.broadcastRow?.scheduled_timezone).toBe('Asia/Karachi');
  });

  it('PATCH returns 409 when broadcast is already sent', async () => {
    h.broadcastRow!.status = 'sent';
    const future = new Date(Date.now() + 3600_000).toISOString();
    const res = (await PATCH(
      new Request('http://localhost', {
        method: 'PATCH',
        body: JSON.stringify({ scheduled_at: future }),
      }),
      { params: Promise.resolve({ id: 'bc-1' }) }
    )) as unknown as { status: number };
    expect(res.status).toBe(409);
  });

  it('DELETE cancels schedule back to draft while keeping recipients', async () => {
    const res = (await DELETE(new Request('http://localhost', { method: 'DELETE' }), {
      params: Promise.resolve({ id: 'bc-1' }),
    })) as unknown as { status: number };
    expect(res.status).toBe(200);
    expect(h.broadcastRow?.status).toBe('draft');
    expect(h.broadcastRow?.scheduled_at).toBeNull();
  });

  it('POST immediately promotes scheduled broadcast to sending and dispatches', async () => {
    const res = (await POST(new Request('http://localhost', { method: 'POST' }), {
      params: Promise.resolve({ id: 'bc-1' }),
    })) as unknown as { status: number; body: { sending: number } };

    expect(res.status).toBe(202);
    expect(res.body.sending).toBe(1);
    expect(h.broadcastRow?.status).toBe('sending');

    for (const cb of h.afterCallbacks) await cb();
    expect(h.ranPasses).toEqual(['bc-1']);
  });
});
