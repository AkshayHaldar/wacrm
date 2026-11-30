import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  broadcastRow: null as Record<string, unknown> | null,
  callerAccountId: 'acc-1',
  callerUserId: 'user-1',
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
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
      if (table !== 'broadcasts') {
        throw new Error(`Unexpected table ${table}`);
      }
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
          const chain = {
            eq(col: string, val: unknown) {
              filters[col] = val;
              return chain;
            },
            select() {
              return chain;
            },
            maybeSingle: async () => {
              if (
                !h.broadcastRow ||
                h.broadcastRow.id !== filters.id ||
                h.broadcastRow.account_id !== filters.account_id ||
                h.broadcastRow.status !== filters.status
              ) {
                return { data: null, error: null };
              }
              h.broadcastRow = { ...h.broadcastRow, ...patch };
              return { data: h.broadcastRow, error: null };
            },
          };
          return chain;
        },
      };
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

import { POST } from './route';

describe('POST /api/whatsapp/broadcast/[id]/stop', () => {
  beforeEach(() => {
    h.broadcastRow = {
      id: 'bc-1',
      account_id: 'acc-1',
      status: 'sending',
      delivery_locked_at: '2026-11-30T13:00:00.000Z',
    };
  });

  it('stops an actively sending broadcast and clears delivery lock', async () => {
    const res = (await POST(new Request('http://localhost', { method: 'POST' }), {
      params: Promise.resolve({ id: 'bc-1' }),
    })) as unknown as { status: number; body: { success: boolean } };

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(h.broadcastRow?.status).toBe('failed');
    expect(h.broadcastRow?.delivery_locked_at).toBeNull();
  });

  it('returns 409 when broadcast is not sending', async () => {
    h.broadcastRow!.status = 'sent';
    const res = (await POST(new Request('http://localhost', { method: 'POST' }), {
      params: Promise.resolve({ id: 'bc-1' }),
    })) as unknown as { status: number };

    expect(res.status).toBe(409);
  });

  it('returns 404 when broadcast belongs to another account', async () => {
    h.broadcastRow!.account_id = 'acc-other';
    const res = (await POST(new Request('http://localhost', { method: 'POST' }), {
      params: Promise.resolve({ id: 'bc-1' }),
    })) as unknown as { status: number };

    expect(res.status).toBe(404);
  });
});
