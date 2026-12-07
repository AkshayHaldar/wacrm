import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { decrypt } from '@/lib/whatsapp/encryption';
import { verifyPhoneNumber } from '@/lib/whatsapp/meta-api';

/**
 * GET /api/whatsapp/config/health
 *
 * Non-blocking read of the account's live Meta Phone Number Quality Rating
 * (`GREEN` / `YELLOW` / `RED`) and Messaging Limit Tier so operators see
 * account health warnings in Step 4 before launching a broadcast.
 */
export async function GET() {
  try {
    const { accountId } = await requireRole('agent');

    const { data: config, error } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', accountId)
      .maybeSingle();

    if (error || !config?.phone_number_id || !config?.access_token) {
      return NextResponse.json({
        configured: false,
        available: false,
      });
    }

    try {
      const accessToken = decrypt(config.access_token);
      const info = await Promise.race([
        verifyPhoneNumber({
          phoneNumberId: config.phone_number_id,
          accessToken,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Meta health check timeout')), 4000)
        ),
      ]);

      return NextResponse.json({
        configured: true,
        available: true,
        display_phone_number: info.display_phone_number ?? null,
        quality_rating: info.quality_rating ?? null,
        messaging_limit_tier: info.messaging_limit_tier ?? null,
      });
    } catch {
      // Fail-open: never block sending if Meta Graph API is slow or unreachable.
      return NextResponse.json({
        configured: true,
        available: false,
      });
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
