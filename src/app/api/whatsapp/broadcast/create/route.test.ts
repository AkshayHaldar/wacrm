import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  contacts: [] as Array<{
    id: string;
    whatsapp_undeliverable?: boolean;
    marketing_cooldown_until?: string | null;
    marketing_opted_out?: boolean;
  }>,
  templateRow: null as { category?: string; language?: string } | null,
  rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
  broadcastUpdates: [] as Record<string, unknown>[],
  rpcError: null as { message: string } | null,
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: () => h.requireRole(),
  toErrorResponse: (err: unknown) =>
    new Response(JSON.stringify({ error: String(err) }), { status: 500 }),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true, remaining: 10, reset: 0, limit: 10 }),
  rateLimitResponse: () => new Response('rate limited', { status: 429 }),
  RATE_LIMITS: { broadcast: { limit: 10, windowMs: 60000 } },
}));

vi.mock('@/lib/whatsapp/template-body', () => ({
  resolveTemplateRow: async () => ({
    malformed: false,
    language: h.templateRow?.language ?? 'en_US',
    row: h.templateRow,
  }),
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      if (table === 'contacts') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          order: () => chain,
          range: (from: number) =>
            Promise.resolve({
              data: from === 0 ? h.contacts : [],
              error: null,
            }),
        };
        return chain;
      }
      if (table === 'broadcasts') {
        return {
          update: (patch: Record<string, unknown>) => {
            h.broadcastUpdates.push(patch);
            return { eq: () => Promise.resolve({ error: null }) };
          },
          delete: () => ({ eq: () => Promise.resolve({ error: null }) }),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
    rpc(name: string, args: Record<string, unknown>) {
      h.rpcCalls.push({ name, args });
      if (h.rpcError) return Promise.resolve({ data: null, error: h.rpcError });
      return Promise.resolve({
        data: [{ broadcast_id: 'bc-created', recipient_id: 'r-1', contact_id: 'c-1' }],
        error: null,
      });
    },
  }),
}));

beforeEach(() => {
  h.requireRole.mockResolvedValue({ accountId: 'acc-1', userId: 'user-1' });
  h.contacts = [{ id: 'c-1' }, { id: 'c-2' }];
  h.templateRow = { category: 'Marketing', language: 'en_US' };
  h.rpcCalls = [];
  h.broadcastUpdates = [];
  h.rpcError = null;
});

describe('POST /api/whatsapp/broadcast/create', () => {
  it('atomically creates broadcast + recipients via RPC and filters suppressed contacts', async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    h.contacts = [
      { id: 'c-ok' },
      { id: 'c-bad', whatsapp_undeliverable: true },
      { id: 'c-cool', marketing_cooldown_until: future },
      { id: 'c-opt', marketing_opted_out: true },
    ];

    const res = await POST(
      new Request('http://localhost/api/whatsapp/broadcast/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Verona Batch',
          template_name: 'leisure_park',
          recipients: [
            { contact_id: 'c-ok', params: ['A'] },
            { contact_id: 'c-bad', params: ['B'] },
            { contact_id: 'c-cool', params: ['C'] },
            { contact_id: 'c-opt', params: ['D'] },
            { contact_id: 'c-ok', params: ['DUPE'] },
          ],
        }),
      })
    );

    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json).toEqual({
      broadcast_id: 'bc-created',
      total_recipients: 1,
      skipped_undeliverable: 1,
      skipped_cooldown: 1,
      skipped_opted_out: 1,
    });
    expect(h.rpcCalls).toHaveLength(1);
    expect(h.rpcCalls[0].name).toBe('create_broadcast_with_recipients');
    expect(h.rpcCalls[0].args.p_total_recipients).toBe(1);
    expect(h.rpcCalls[0].args.p_contact_ids).toEqual(['c-ok']);
    expect(h.rpcCalls[0].args.p_template_params).toEqual([['A']]);
  });

  it('does not skip marketing cooldown contacts when using a Utility template', async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    h.templateRow = { category: 'Utility', language: 'en_US' };
    h.contacts = [
      { id: 'c-cool', marketing_cooldown_until: future },
      { id: 'c-opt', marketing_opted_out: true },
      { id: 'c-bad', whatsapp_undeliverable: true },
    ];

    const res = await POST(
      new Request('http://localhost/api/whatsapp/broadcast/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Order Update',
          template_name: 'order_update',
          recipients: [
            { contact_id: 'c-cool', params: [] },
            { contact_id: 'c-opt', params: [] },
            { contact_id: 'c-bad', params: [] },
          ],
        }),
      })
    );

    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.total_recipients).toBe(2);
    expect(json.skipped_undeliverable).toBe(1);
    expect(json.skipped_cooldown).toBe(0);
    expect(json.skipped_opted_out).toBe(0);
  });
});
