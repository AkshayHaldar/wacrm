import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  dueRows: [] as { id: string; account_id: string }[],
  contRows: [] as { id: string; account_id: string }[],
  claimSucceedsFor: new Set<string>(),
  planBehavior: new Map<string, 'ok' | 'nothing' | 'error'>(),
  afterCallbacks: [] as Array<() => Promise<void> | void>,
  broadcastUpdates: [] as Array<{ id: string; patch: Record<string, unknown> }>,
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

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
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
            lte() {
              return chain;
            },
            not() {
              return chain;
            },
            or() {
              return chain;
            },
            order() {
              return chain;
            },
            limit: async () => ({
              data: filters.status === 'scheduled' ? h.dueRows : h.contRows,
              error: null,
            }),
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
            lte() {
              return chain;
            },
            not() {
              return chain;
            },
            or() {
              return chain;
            },
            select() {
              return chain;
            },
            maybeSingle: async () => {
              const id = String(filters.id ?? '');
              if (h.claimSucceedsFor.has(id)) {
                h.broadcastUpdates.push({ id, patch });
                return { data: { id }, error: null };
              }
              return { data: null, error: null };
            },
            then(resolve: (v: { data: null; error: null }) => unknown) {
              const id = String(filters.id ?? '');
              h.broadcastUpdates.push({ id, patch });
              return Promise.resolve({ data: null, error: null }).then(resolve);
            },
          };
          return chain;
        },
      };
    },
  }),
}));

vi.mock('@/lib/whatsapp/broadcast-core', async () => {
  const actual = await vi.importActual<typeof import('@/lib/whatsapp/broadcast-core')>(
    '@/lib/whatsapp/broadcast-core'
  );
  return {
    ...actual,
    finalizeBroadcastStatus: vi.fn(async () => {}),
  };
});

vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  DELIVERY_LOCK_STALE_MS: 30 * 60 * 1000,
  releaseBroadcastDelivery: vi.fn(async () => {}),
  planBroadcastResume: vi.fn(
    async (_db: unknown, _accountId: string, broadcastId: string) => {
      const mode = h.planBehavior.get(broadcastId) ?? 'ok';
      if (mode === 'nothing') {
        const { BroadcastError } = await import('@/lib/whatsapp/broadcast-core');
        throw new BroadcastError('nothing_to_resume', 'none', 400);
      }
      if (mode === 'error') {
        const { BroadcastError } = await import('@/lib/whatsapp/broadcast-core');
        throw new BroadcastError('whatsapp_not_configured', 'no config', 400);
      }
      return {
        plan: {
          broadcastId,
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
      };
    }
  ),
}));

vi.mock('@/lib/whatsapp/broadcast-runner', () => ({
  runBroadcastPass: vi.fn(async (_admin: unknown, _acc: string, id: string) => {
    h.ranPasses.push(id);
  }),
}));

import { GET } from './route';

describe('GET /api/whatsapp/broadcast/cron', () => {
  const origSecret = process.env.AUTOMATION_CRON_SECRET;

  beforeEach(() => {
    process.env.AUTOMATION_CRON_SECRET = 'test-cron-secret';
    h.dueRows = [];
    h.contRows = [];
    h.claimSucceedsFor.clear();
    h.planBehavior.clear();
    h.afterCallbacks = [];
    h.broadcastUpdates = [];
    h.ranPasses = [];
  });

  afterEach(() => {
    if (origSecret === undefined) {
      delete process.env.AUTOMATION_CRON_SECRET;
    } else {
      process.env.AUTOMATION_CRON_SECRET = origSecret;
    }
  });

  it('returns 503 when AUTOMATION_CRON_SECRET is not configured', async () => {
    delete process.env.AUTOMATION_CRON_SECRET;
    const res = (await GET(new Request('http://localhost/api/whatsapp/broadcast/cron'))) as unknown as {
      status: number;
    };
    expect(res.status).toBe(503);
  });

  it('returns 401 when x-cron-secret is invalid', async () => {
    const res = (await GET(
      new Request('http://localhost/api/whatsapp/broadcast/cron', {
        headers: { 'x-cron-secret': 'wrong-secret' },
      })
    )) as unknown as { status: number };
    expect(res.status).toBe(401);
  });

  it('atomically claims due broadcasts and dispatches delivery in after()', async () => {
    h.dueRows = [
      { id: 'bc-1', account_id: 'acc-1' },
      { id: 'bc-claimed-elsewhere', account_id: 'acc-1' },
    ];
    h.claimSucceedsFor.add('bc-1');

    const res = (await GET(
      new Request('http://localhost/api/whatsapp/broadcast/cron', {
        headers: { 'x-cron-secret': 'test-cron-secret' },
      })
    )) as unknown as { status: number; body: Record<string, number> };

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      dispatched: 1,
      finalized: 0,
      failed: 0,
      skipped: 1,
    });

    for (const cb of h.afterCallbacks) await cb();
    expect(h.ranPasses).toEqual(['bc-1']);
  });

  it('finalizes unsendable broadcasts and marks config errors failed', async () => {
    h.dueRows = [
      { id: 'bc-empty', account_id: 'acc-1' },
      { id: 'bc-noconfig', account_id: 'acc-2' },
    ];
    h.claimSucceedsFor.add('bc-empty');
    h.claimSucceedsFor.add('bc-noconfig');
    h.planBehavior.set('bc-empty', 'nothing');
    h.planBehavior.set('bc-noconfig', 'error');

    const res = (await GET(
      new Request('http://localhost/api/whatsapp/broadcast/cron', {
        headers: { 'x-cron-secret': 'test-cron-secret' },
      })
    )) as unknown as { status: number; body: Record<string, number> };

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      dispatched: 0,
      finalized: 1,
      failed: 1,
      skipped: 0,
    });
    expect(
      h.broadcastUpdates.some(
        (u) => u.id === 'bc-noconfig' && u.patch.status === 'failed'
      )
    ).toBe(true);
  });

  it('continues yielded immediate or scheduled sending broadcasts past the grace window', async () => {
    h.contRows = [{ id: 'bc-yielded-immediate', account_id: 'acc-1' }];
    h.claimSucceedsFor.add('bc-yielded-immediate');

    const res = (await GET(
      new Request('http://localhost/api/whatsapp/broadcast/cron', {
        headers: { 'x-cron-secret': 'test-cron-secret' },
      })
    )) as unknown as { status: number; body: Record<string, number> };

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      dispatched: 1,
      finalized: 0,
      failed: 0,
      skipped: 0,
    });
    for (const cb of h.afterCallbacks) await cb();
    expect(h.ranPasses).toEqual(['bc-yielded-immediate']);
  });
});
