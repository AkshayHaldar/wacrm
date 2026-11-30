import { describe, it, expect } from 'vitest';
import {
  parseScheduledAt,
  combineLocalDateAndTime,
  getDefaultScheduleDate,
  toLocalDateAndTimeInputs,
} from './broadcast-schedule';

describe('parseScheduledAt', () => {
  const now = new Date('2026-11-30T10:00:00.000Z');

  it('accepts a valid future ISO timestamp and valid timezone', () => {
    const res = parseScheduledAt('2026-11-30T11:30:00.000Z', 'Asia/Karachi', now);
    expect(res).toEqual({
      ok: true,
      value: {
        iso: '2026-11-30T11:30:00.000Z',
        timezone: 'Asia/Karachi',
      },
    });
  });

  it('rejects empty or non-string timestamps', () => {
    expect(parseScheduledAt('', undefined, now)).toMatchObject({ ok: false });
    expect(parseScheduledAt(null, undefined, now)).toMatchObject({ ok: false });
  });

  it('rejects malformed dates', () => {
    expect(parseScheduledAt('not-a-date', undefined, now)).toMatchObject({
      ok: false,
    });
  });

  it('rejects timestamps at or before now', () => {
    expect(
      parseScheduledAt('2026-11-30T10:00:00.000Z', undefined, now)
    ).toMatchObject({ ok: false });
    expect(
      parseScheduledAt('2026-11-30T09:59:00.000Z', undefined, now)
    ).toMatchObject({ ok: false });
  });

  it('rejects invalid IANA timezones', () => {
    expect(
      parseScheduledAt('2026-11-30T11:00:00.000Z', 'Mars/Olympus', now)
    ).toMatchObject({ ok: false });
  });
});

describe('local date/time helpers', () => {
  it('combines valid local YYYY-MM-DD and HH:mm strings', () => {
    const dt = combineLocalDateAndTime('2026-12-01', '14:30');
    expect(dt).not.toBeNull();
    expect(dt!.getFullYear()).toBe(2026);
    expect(dt!.getMonth()).toBe(11);
    expect(dt!.getDate()).toBe(1);
    expect(dt!.getHours()).toBe(14);
    expect(dt!.getMinutes()).toBe(30);
  });

  it('rejects invalid calendar dates like Feb 31', () => {
    expect(combineLocalDateAndTime('2026-02-31', '10:00')).toBeNull();
  });

  it('picks a rounded 15-minute slot at least 15 minutes ahead', () => {
    const now = new Date('2026-11-30T10:07:00.000Z');
    const def = getDefaultScheduleDate(now);
    expect(def.getTime()).toBeGreaterThanOrEqual(now.getTime() + 15 * 60 * 1000);
    expect(def.getMinutes() % 15).toBe(0);

    const formatted = toLocalDateAndTimeInputs(def);
    expect(formatted.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(formatted.time).toMatch(/^\d{2}:\d{2}$/);
  });
});
