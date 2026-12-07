'use client';

import { useEffect, useMemo, useState } from 'react';
import { countAudience, type AudienceConfig } from '@/lib/broadcast-audience';
import { createClient } from '@/lib/supabase/client';
import { MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { ArrowLeft, Send, Loader2, Users, Save, CalendarClock, ShieldAlert, Activity } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useNow } from '@/hooks/use-now';
import {
  ScheduleDateTimePicker,
  getBrowserTimezone,
} from '@/components/broadcasts/schedule-datetime-picker';
import {
  combineLocalDateAndTime,
  getDefaultScheduleDate,
  toLocalDateAndTimeInputs,
} from '@/lib/whatsapp/broadcast-schedule';

export interface BroadcastScheduleSelection {
  scheduledAt: string;
  scheduledTimezone: string;
}

interface Step4Props {
  name: string;
  onNameChange: (name: string) => void;
  template: MessageTemplate;
  audience: AudienceConfig;
  onSend: (schedule?: BroadcastScheduleSelection) => void;
  onSaveDraft?: () => void;
  onBack: () => void;
  isProcessing: boolean;
  progress: number;
}

interface PreviewSummary {
  total: number;
  eligible: number;
  skipped_undeliverable: number;
  skipped_cooldown: number;
  skipped_opted_out: number;
}

interface ConfigHealthSummary {
  available: boolean;
  quality_rating?: string | null;
  messaging_limit_tier?: string | null;
  display_phone_number?: string | null;
}

export function Step4ScheduleSend({
  name,
  onNameChange,
  template,
  audience,
  onSend,
  onSaveDraft,
  onBack,
  isProcessing,
  progress,
}: Step4Props) {
  const t = useTranslations('Broadcasts.wizard');
  const [showConfirm, setShowConfirm] = useState(false);
  const [estimatedReach, setEstimatedReach] = useState<number>(0);
  const [previewSummary, setPreviewSummary] = useState<PreviewSummary | null>(null);
  const [loadingReach, setLoadingReach] = useState(true);
  const [health, setHealth] = useState<ConfigHealthSummary | null>(null);

  const [deliveryMode, setDeliveryMode] = useState<'now' | 'schedule'>('now');
  const defaultInputs = useMemo(
    () => toLocalDateAndTimeInputs(getDefaultScheduleDate()),
    [],
  );
  const [scheduleDate, setScheduleDate] = useState(defaultInputs.date);
  const [scheduleTime, setScheduleTime] = useState(defaultInputs.time);

  useEffect(() => {
    let cancelled = false;
    async function calculateReach() {
      setLoadingReach(true);
      try {
        const res = await fetch('/api/whatsapp/broadcast/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            template_name: template.name,
            template_language: template.language ?? 'en_US',
            audience_type: audience.type,
            tag_ids: audience.tagIds,
            exclude_tag_ids: audience.excludeTagIds,
            custom_field: audience.customField,
            phones: audience.csvContacts?.map((c) => c.phone),
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as PreviewSummary;
          if (!cancelled) {
            setPreviewSummary(data);
            setEstimatedReach(data.eligible);
            return;
          }
        }
        const fallback = (await countAudience(createClient(), audience)) ?? 0;
        if (!cancelled) {
          setPreviewSummary(null);
          setEstimatedReach(fallback);
        }
      } catch {
        const fallback = await countAudience(createClient(), audience).catch(() => 0);
        if (!cancelled) {
          setPreviewSummary(null);
          setEstimatedReach(fallback ?? 0);
        }
      } finally {
        if (!cancelled) setLoadingReach(false);
      }
    }

    calculateReach();
    return () => {
      cancelled = true;
    };
  }, [audience, template.name, template.language]);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/whatsapp/config/health')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ConfigHealthSummary | null) => {
        if (!cancelled && data?.available) {
          setHealth(data);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const nowMs = useNow();
  const scheduledDateObj = useMemo(
    () => combineLocalDateAndTime(scheduleDate, scheduleTime),
    [scheduleDate, scheduleTime],
  );
  const isScheduleValid =
    deliveryMode === 'now' ||
    Boolean(scheduledDateObj && scheduledDateObj.getTime() > nowMs);

  const formattedScheduleTime = scheduledDateObj
    ? scheduledDateObj.toLocaleString()
    : '';

  function handleConfirmSend() {
    setShowConfirm(false);
    if (deliveryMode === 'schedule' && scheduledDateObj) {
      onSend({
        scheduledAt: scheduledDateObj.toISOString(),
        scheduledTimezone: getBrowserTimezone(),
      });
      return;
    }
    onSend();
  }

  const audienceLabel =
    audience.type === 'all'
      ? t('scheduleSend.audienceAll')
      : audience.type === 'tags'
        ? t('scheduleSend.audienceTags')
        : audience.type === 'csv'
          ? t('scheduleSend.audienceCsv')
          : t('scheduleSend.audienceField');

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('scheduleSend.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('scheduleSend.subtitle')}
        </p>
      </div>

      {/* Broadcast Name */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-foreground">{t('scheduleSend.broadcastName')}</label>
        <Input
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={t('scheduleSend.broadcastNamePlaceholder')}
          className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
        />
      </div>

      {/* Summary Card */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <p className="text-sm font-medium text-foreground">{t('scheduleSend.summary')}</p>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.template')}</p>
            <p className="text-foreground">{template.name}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.audience')}</p>
            <p className="text-foreground">{audienceLabel}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.estimatedReach')}</p>
            <div className="flex items-center gap-1.5">
              {loadingReach ? (
                <Loader2 className="h-3 w-3 animate-spin text-primary" />
              ) : (
                <>
                  <Users className="h-3.5 w-3.5 text-primary" />
                  <p className="font-medium text-foreground">{estimatedReach.toLocaleString()}</p>
                </>
              )}
            </div>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.language')}</p>
            <p className="text-foreground">{template.language ?? 'en_US'}</p>
          </div>
          {health?.available && health.quality_rating && (
            <div className="col-span-2 flex flex-wrap items-center gap-2 pt-1 text-xs">
              <Activity className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="text-muted-foreground">{t('scheduleSend.metaQualityLabel')}</span>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${
                  health.quality_rating.toUpperCase() === 'GREEN'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                    : health.quality_rating.toUpperCase() === 'YELLOW'
                      ? 'border-amber-500/30 bg-amber-500/10 text-amber-400'
                      : health.quality_rating.toUpperCase() === 'RED'
                        ? 'border-red-500/30 bg-red-500/10 text-red-400'
                        : 'border-border bg-muted text-muted-foreground'
                }`}
              >
                {health.quality_rating.toUpperCase()}
              </span>
              {health.messaging_limit_tier && (
                <span className="text-muted-foreground">
                  ({health.messaging_limit_tier})
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {health?.available &&
        health.quality_rating &&
        (health.quality_rating.toUpperCase() === 'YELLOW' ||
          health.quality_rating.toUpperCase() === 'RED') && (
          <div className="flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/5 p-3.5 text-xs">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <div>
              <p className="font-medium text-foreground">
                {t('scheduleSend.qualityWarningTitle', {
                  rating: health.quality_rating.toUpperCase(),
                })}
              </p>
              <p className="mt-0.5 text-muted-foreground">
                {t('scheduleSend.qualityWarningDesc')}
              </p>
            </div>
          </div>
        )}

      {previewSummary &&
        (previewSummary.skipped_undeliverable > 0 ||
          previewSummary.skipped_cooldown > 0 ||
          previewSummary.skipped_opted_out > 0) && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5 text-xs">
            <p className="font-medium text-foreground">
              {t('scheduleSend.suppressionPreviewTitle', {
                total: previewSummary.total,
                eligible: previewSummary.eligible,
              })}
            </p>
            <p className="mt-0.5 text-muted-foreground">
              {t('scheduleSend.suppressionPreviewDesc', {
                undeliverable: previewSummary.skipped_undeliverable,
                cooldown: previewSummary.skipped_cooldown,
                optedOut: previewSummary.skipped_opted_out,
              })}
            </p>
          </div>
        )}

      {!loadingReach && previewSummary && previewSummary.eligible === 0 && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/5 p-3.5 text-xs text-red-300">
          {t('scheduleSend.noEligibleRecipients')}
        </div>
      )}

      {/* Delivery Schedule */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-4">
        <p className="text-sm font-medium text-foreground">{t('scheduleSend.deliveryTiming')}</p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => setDeliveryMode('now')}
            disabled={isProcessing}
            className={`flex items-start gap-3 rounded-lg border p-3.5 text-left transition-all ${
              deliveryMode === 'now'
                ? 'border-primary bg-primary/10'
                : 'border-border bg-muted/30 hover:border-border/80 hover:bg-muted/60'
            }`}
          >
            <div
              className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                deliveryMode === 'now'
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-muted text-muted-foreground'
              }`}
            >
              <Send className="h-4 w-4" />
            </div>
            <div>
              <p className="text-sm font-medium text-foreground">
                {t('scheduleSend.modeNowTitle')}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t('scheduleSend.modeNowDesc')}
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setDeliveryMode('schedule')}
            disabled={isProcessing}
            className={`flex items-start gap-3 rounded-lg border p-3.5 text-left transition-all ${
              deliveryMode === 'schedule'
                ? 'border-primary bg-primary/10'
                : 'border-border bg-muted/30 hover:border-border/80 hover:bg-muted/60'
            }`}
          >
            <div
              className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                deliveryMode === 'schedule'
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-muted text-muted-foreground'
              }`}
            >
              <CalendarClock className="h-4 w-4" />
            </div>
            <div>
              <p className="text-sm font-medium text-foreground">
                {t('scheduleSend.modeScheduleTitle')}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t('scheduleSend.modeScheduleDesc')}
              </p>
            </div>
          </button>
        </div>

        {deliveryMode === 'schedule' && (
          <ScheduleDateTimePicker
            date={scheduleDate}
            time={scheduleTime}
            onDateChange={setScheduleDate}
            onTimeChange={setScheduleTime}
            disabled={isProcessing}
          />
        )}
      </div>

      {/* Processing overlay */}
      {isProcessing && (
        <div className="rounded-xl border border-primary/20 bg-primary/5 p-4">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              <p className="text-sm font-medium text-foreground">
                {deliveryMode === 'schedule'
                  ? t('scheduleSend.scheduling')
                  : t('scheduleSend.sending')}
              </p>
            </div>
            <span className="text-xs font-medium text-primary">{progress}%</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-muted">
            <div
              className="h-1.5 rounded-full bg-primary transition-all duration-300"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          disabled={isProcessing}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>

        <div className="flex items-center gap-2">
          {onSaveDraft && (
            <Button
              variant="outline"
              onClick={onSaveDraft}
              disabled={!name.trim() || isProcessing}
              className="border-border text-muted-foreground hover:bg-muted disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              {t('scheduleSend.saveDraft')}
            </Button>
          )}

          <Dialog open={showConfirm} onOpenChange={setShowConfirm}>
            <DialogTrigger
              render={
                <Button
                  disabled={
                    !name.trim() ||
                    isProcessing ||
                    !isScheduleValid ||
                    loadingReach ||
                    (previewSummary !== null && previewSummary.eligible === 0)
                  }
                  className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                />
              }
            >
              {deliveryMode === 'schedule' ? (
                <>
                  <CalendarClock className="h-4 w-4" />
                  {t('scheduleSend.scheduleBroadcast')}
                </>
              ) : (
                <>
                  <Send className="h-4 w-4" />
                  {t('scheduleSend.sendNow')}
                </>
              )}
            </DialogTrigger>
            <DialogContent className="border-border bg-popover sm:max-w-md">
              <DialogHeader>
                <DialogTitle className="text-popover-foreground">
                  {deliveryMode === 'schedule'
                    ? t('scheduleSend.confirmScheduleTitle')
                    : t('scheduleSend.confirmTitle')}
                </DialogTitle>
                <DialogDescription className="text-muted-foreground">
                  {deliveryMode === 'schedule'
                    ? t.rich('scheduleSend.confirmScheduleDesc', {
                        count: estimatedReach,
                        template: template.name,
                        dateTime: formattedScheduleTime,
                        b: (chunks) => (
                          <span className="font-medium text-popover-foreground">{chunks}</span>
                        ),
                      })
                    : t.rich('scheduleSend.confirmDesc', {
                        count: estimatedReach,
                        template: template.name,
                        b: (chunks) => (
                          <span className="font-medium text-popover-foreground">{chunks}</span>
                        ),
                      })}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setShowConfirm(false)}
                  className="border-border text-muted-foreground"
                >
                  {t('cancel')}
                </Button>
                <Button
                  onClick={handleConfirmSend}
                  className="bg-primary text-primary-foreground hover:bg-primary/90"
                >
                  {deliveryMode === 'schedule' ? (
                    <>
                      <CalendarClock className="h-4 w-4" />
                      {t('scheduleSend.scheduleBroadcast')}
                    </>
                  ) : (
                    <>
                      <Send className="h-4 w-4" />
                      {t('scheduleSend.sendNow')}
                    </>
                  )}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </div>
    </div>
  );
}
