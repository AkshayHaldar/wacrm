import type { SupabaseClient } from '@supabase/supabase-js';

import {
  BroadcastError,
  deliverBroadcast,
  finalizeBroadcastStatus,
  type BroadcastPlan,
} from '@/lib/whatsapp/broadcast-core';
import {
  planBroadcastResume,
  releaseBroadcastDelivery,
  type ResumeScope,
} from '@/lib/whatsapp/broadcast-resume';

/** Stay safely inside the 300s Next.js serverless route budget. */
export const DEFAULT_PASS_BUDGET_MS = 240 * 1000;

export interface RunBroadcastPassOptions {
  scope?: ResumeScope;
  maxExecutionMs?: number;
  logPrefix?: string;
}

/**
 * Execute one bounded server-side delivery pass for an already-claimed
 * broadcast, chaining subsequent slices until either all recipients are
 * processed, the safety circuit breaker trips, or the serverless time
 * budget is reached. Always finalizes on unexpected errors and releases
 * `delivery_locked_at` in `finally`.
 */
export async function runBroadcastPass(
  admin: SupabaseClient,
  accountId: string,
  broadcastId: string,
  initialPlan: BroadcastPlan,
  options: RunBroadcastPassOptions = {}
): Promise<void> {
  const {
    scope = 'pending',
    maxExecutionMs = DEFAULT_PASS_BUDGET_MS,
    logPrefix = '[broadcast-runner]',
  } = options;
  const startTime = Date.now();

  try {
    let currentPlan: BroadcastPlan | null = initialPlan;
    while (currentPlan && currentPlan.planned.length > 0) {
      const result = await deliverBroadcast(admin, currentPlan);

      if (result.cancelled) {
        console.log(`${logPrefix} Broadcast ${broadcastId} stopped/deleted mid-pass.`);
        break;
      }

      if (result.circuitBreakerTripped) {
        console.warn(
          `${logPrefix} Broadcast ${broadcastId} halted by safety circuit breaker: ${result.circuitBreakerReason}`
        );
        break;
      }

      if (Date.now() - startTime > maxExecutionMs) {
        console.log(
          `${logPrefix} Broadcast ${broadcastId} pass reached ${Math.round(
            maxExecutionMs / 1000
          )}s safety budget. Yielding remaining.`
        );
        break;
      }

      try {
        const next = await planBroadcastResume(admin, accountId, broadcastId, scope);
        if (!next || next.plan.planned.length === 0) {
          break;
        }
        currentPlan = next.plan;
      } catch (planErr) {
        if (planErr instanceof BroadcastError && planErr.code === 'nothing_to_resume') {
          break;
        }
        throw planErr;
      }
    }
  } catch (err) {
    console.error(
      `${logPrefix} delivery threw:`,
      err instanceof Error ? err.message : err
    );
    await finalizeBroadcastStatus(admin, broadcastId).catch(() => {});
  } finally {
    await releaseBroadcastDelivery(admin, broadcastId);
  }
}
