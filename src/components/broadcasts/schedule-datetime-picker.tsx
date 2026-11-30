'use client';

import { useMemo } from 'react';
import { CalendarClock, Globe, AlertCircle } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Input } from '@/components/ui/input';
import { useNow } from '@/hooks/use-now';
import {
  combineLocalDateAndTime,
  toLocalDateAndTimeInputs,
} from '@/lib/whatsapp/broadcast-schedule';

interface ScheduleDateTimePickerProps {
  date: string;
  time: string;
  onDateChange: (date: string) => void;
  onTimeChange: (time: string) => void;
  disabled?: boolean;
}

export function getBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function ScheduleDateTimePicker({
  date,
  time,
  onDateChange,
  onTimeChange,
  disabled = false,
}: ScheduleDateTimePickerProps) {
  const t = useTranslations('Broadcasts.wizard.scheduleSend');

  const nowMs = useNow();
  const timezone = useMemo(() => getBrowserTimezone(), []);
  const minDate = useMemo(() => toLocalDateAndTimeInputs(new Date(nowMs)).date, [nowMs]);
  const combined = useMemo(() => combineLocalDateAndTime(date, time), [date, time]);
  const isInFuture = Boolean(combined && combined.getTime() > nowMs);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
            {t('scheduleDateLabel')}
          </label>
          <Input
            type="date"
            value={date}
            min={minDate}
            disabled={disabled}
            onChange={(e) => onDateChange(e.target.value)}
            className="border-border bg-muted text-foreground"
          />
        </div>
        <div>
          <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
            {t('scheduleTimeLabel')}
          </label>
          <Input
            type="time"
            value={time}
            disabled={disabled}
            onChange={(e) => onTimeChange(e.target.value)}
            className="border-border bg-muted text-foreground"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <Globe className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span>{t('timezoneLabel', { timezone })}</span>
        </div>
        {combined && isInFuture && (
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <CalendarClock className="h-3.5 w-3.5 shrink-0 text-primary" />
            <span>{combined.toLocaleString()}</span>
          </div>
        )}
      </div>

      {!combined || !isInFuture ? (
        <div className="flex items-center gap-1.5 text-xs text-red-400">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{t('scheduleFutureRequired')}</span>
        </div>
      ) : null}
    </div>
  );
}
