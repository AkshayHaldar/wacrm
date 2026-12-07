import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  contacts: [] as Array<{
    id: string;
    phone: string;
    whatsapp_undeliverable?: boolean;
    marketing_cooldown_until?: string | null;
    marketing_opted_out?: boolean;
  }>,
  templateRow: null as { category?: string; language?: string } | null,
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

function makeSupabaseMock() {
  return {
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
      throw new Error(`Unexpected table: ${table}`);
    },
  };
}

beforeEach(() => {
  h.requireRole.mockResolvedValue({
    supabase: makeSupabaseMock(),
    accountId: 'acc-1',
    userId: 'user-1',
  });
  h.contacts = [];
  h.templateRow = { category: 'Marketing', language: 'en_US' };
});

describe('POST /api/whatsapp/broadcast/preview', () => {
  it('computes CSV suppression counts across existing and new contacts', async () => {
    const future = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    h.contacts = [
      { id: 'c-ok', phone: '+919876543210' },
      { id: 'c-bad', phone: '+919876543211', whatsapp_undeliverable: true },
      { id: 'c-cool', phone: '+919876543212', marketing_cooldown_until: future },
      { id: 'c-opt', phone: '+919876543213', marketing_opted_out: true },
    ];

    const res = await POST(
      new Request('http://localhost/api/whatsapp/broadcast/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          template_name: 'leisure_park',
          audience_type: 'csv',
          phones: [
            '+919876543210',
            '+919876543211',
            '+919876543212',
            '+919876543213',
            '+919876543299', // brand-new number not yet in contacts
            '919876543210', // duplicate normalized phone
          ],
        }),
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      total: 5,
      eligible: 2,
      skipped_undeliverable: 1,
      skipped_cooldown: 1,
      skipped_opted_out: 1,
      is_marketing_template: true,
    });
  });

  it('allows cooldown and opted-out contacts for Utility templates', async () => {
    const future = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    h.templateRow = { category: 'Utility', language: 'en_US' };
    h.contacts = [
      { id: 'c-bad', phone: '+919876543211', whatsapp_undeliverable: true },
      { id: 'c-cool', phone: '+919876543212', marketing_cooldown_until: future },
      { id: 'c-opt', phone: '+919876543213', marketing_opted_out: true },
    ];

    const res = await POST(
      new Request('http://localhost/api/whatsapp/broadcast/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          template_name: 'order_update',
          audience_type: 'csv',
          phones: ['+919876543211', '+919876543212', '+919876543213'],
        }),
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      total: 3,
      eligible: 2,
      skipped_undeliverable: 1,
      skipped_cooldown: 0,
      skipped_opted_out: 0,
      is_marketing_template: false,
    });
  });
});
