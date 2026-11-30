/**
 * Validation and formatting helpers for scheduled broadcasts.
 */

export const MIN_SCHEDULE_LEAD_MS = 0;

export interface ParsedSchedule {
  /** Validated UTC ISO-8601 timestamp string. */
  iso: string;
  /** Optional sanitized IANA timezone name. */
  timezone: string | null;
}

/**
 * Validate a caller-supplied `scheduled_at` timestamp and optional IANA
 * timezone. Returns an error message string when invalid so callers can
 * return a 400 consistently across UI APIs and v1 API.
 */
export function parseScheduledAt(
  rawScheduledAt: unknown,
  rawTimezone?: unknown,
  now: Date = new Date()
): { ok: true; value: ParsedSchedule } | { ok: false; error: string } {
  if (typeof rawScheduledAt !== 'string' || !rawScheduledAt.trim()) {
    return { ok: false, error: 'scheduled_at must be an ISO-8601 timestamp string.' };
  }

  const parsed = new Date(rawScheduledAt);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, error: 'scheduled_at is not a valid date/time.' };
  }

  if (parsed.getTime() <= now.getTime() + MIN_SCHEDULE_LEAD_MS) {
    return { ok: false, error: 'scheduled_at must be in the future.' };
  }

  let timezone: string | null = null;
  if (typeof rawTimezone === 'string' && rawTimezone.trim()) {
    const candidate = rawTimezone.trim().slice(0, 100);
    try {
      Intl.DateTimeFormat(undefined, { timeZone: candidate });
      timezone = candidate;
    } catch {
      return { ok: false, error: 'Invalid IANA timezone.' };
    }
  }

  return {
    ok: true,
    value: {
      iso: parsed.toISOString(),
      timezone,
    },
  };
}

/**
 * Format a Date into local `YYYY-MM-DD` and `HH:mm` strings for `<input type="date">`
 * and `<input type="time">` defaults.
 */
export function toLocalDateAndTimeInputs(date: Date): { date: string; time: string } {
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  };
}

/**
 * Default schedule slot: next rounded 15-minute mark at least 15 minutes
 * in the future so users always start with a valid future date/time.
 */
export function getDefaultScheduleDate(now: Date = new Date()): Date {
  const stepMs = 15 * 60 * 1000;
  const minTime = now.getTime() + 15 * 60 * 1000;
  const rounded = Math.ceil(minTime / stepMs) * stepMs;
  return new Date(rounded);
}

/**
 * Combine local `YYYY-MM-DD` and `HH:mm` input values into a local Date.
 * Returns null if either part is missing or invalid.
 */
export function combineLocalDateAndTime(dateStr: string, timeStr: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) {
    return null;
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const dt = new Date(y, m - 1, d, hh, mm, 0, 0);
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getFullYear() !== y ||
    dt.getMonth() !== m - 1 ||
    dt.getDate() !== d
  ) {
    return null;
  }
  return dt;
}
