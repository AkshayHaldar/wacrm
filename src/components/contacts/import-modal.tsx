'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import {
  dedupeByPhone,
  isUniqueViolation,
  normalizeKey,
} from '@/lib/contacts/dedupe';
import {
  parseContactCsv,
  type ParsedContactRow,
} from '@/lib/contacts/parse-contact-csv';
import {
  assignImportedContactTags,
  resolveImportTagIds,
  type ContactTagAssignment,
} from '@/lib/contacts/resolve-import-tags';
import {
  POPULAR_COUNTRY_CODES,
  normalizeToInternationalPhone,
} from '@/lib/whatsapp/phone-utils';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Upload,
  FileText,
  Loader2,
  CheckCircle,
  XCircle,
  AlertTriangle,
  Tag,
  Globe,
  Sparkles,
  FlaskConical,
  Trash2,
  FolderPlus,
  ListFilter,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

const DEFAULT_TAG_COLOR = '#3b82f6';
const PREVIEW_LIMIT = 5;

function truncateFilename(name: string, max = 48): string {
  if (name.length <= max) return name;
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  const base = name.slice(0, name.length - ext.length);
  const keep = max - ext.length - 1;
  return `${base.slice(0, Math.max(keep, 12))}…${ext}`;
}

function PreviewCell({
  value,
  mono,
  maxWidth = 'max-w-[9rem]',
}: {
  value: string;
  mono?: boolean;
  maxWidth?: string;
}) {
  return (
    <span
      className={cn(
        'block truncate',
        maxWidth,
        mono && 'font-mono text-[11px]'
      )}
      title={value}
    >
      {value}
    </span>
  );
}

function ImportPreviewTags({
  tagNames,
  tagColorByKey,
}: {
  tagNames: string[];
  tagColorByKey: Map<string, string>;
}) {
  const t = useTranslations('Contacts.importModal');

  if (tagNames.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }

  return (
    <div className="flex min-w-[4.5rem] flex-wrap gap-1">
      {tagNames.map((name) => {
        const color =
          tagColorByKey.get(name.trim().toLowerCase()) ?? DEFAULT_TAG_COLOR;
        const isKnown = tagColorByKey.has(name.trim().toLowerCase());
        return (
          <span
            key={name}
            className="inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[10px] leading-none font-medium"
            style={{
              backgroundColor: `${color}18`,
              color,
              border: `1px solid ${color}${isKnown ? '55' : '30'}`,
            }}
            title={isKnown ? name : t('willBeCreated', { name })}
          >
            <span
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: color }}
            />
            <span className="truncate">{name}</span>
          </span>
        );
      })}
    </div>
  );
}

interface ImportModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: () => void;
}

export function ImportModal({
  open,
  onOpenChange,
  onImported,
}: ImportModalProps) {
  const t = useTranslations('Contacts.importModal');
  const supabase = createClient();
  const { accountId, canEditSettings } = useAuth();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [file, setFile] = useState<File | null>(null);
  const [parsedRows, setParsedRows] = useState<ParsedContactRow[]>([]);
  const [hasTagsColumn, setHasTagsColumn] = useState(false);
  const [hasCompanyColumn, setHasCompanyColumn] = useState(false);
  const [tagColorByKey, setTagColorByKey] = useState<Map<string, string>>(
    new Map()
  );
  const [importing, setImporting] = useState(false);
  const [defaultCountryCode, setDefaultCountryCode] = useState<string>('91');
  const [isTestMode, setIsTestMode] = useState(false);
  const [deletingMatching, setDeletingMatching] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  // Contact list segmentation
  const [existingLists, setExistingLists] = useState<{ id: string; name: string }[]>([]);
  const [listMode, setListMode] = useState<'new' | 'existing' | 'none'>('new');
  const [newListName, setNewListName] = useState('');
  const [selectedExistingListId, setSelectedExistingListId] = useState('');

  const [result, setResult] = useState<{
    imported: number;
    skipped: number;
    skippedDetails: { phone: string; name?: string; reason: string }[];
    invalidPhone: number;
    invalidDetails: { phone: string; name?: string; reason: string }[];
    failed: number;
    failedDetails: { phone: string; name?: string; reason: string }[];
    tagsAssigned: number;
    isTestMode?: boolean;
    listName?: string;
    listMembersCount?: number;
  } | null>(null);

  useEffect(() => {
    if (!open || !accountId) return;
    async function loadLists() {
      const { data } = await supabase
        .from('contact_lists')
        .select('id, name')
        .eq('account_id', accountId)
        .order('name');
      if (data) {
        setExistingLists(data);
        if (data.length > 0 && !selectedExistingListId) {
          setSelectedExistingListId(data[0].id);
        }
      }
    }
    loadLists();
  }, [open, accountId, supabase, selectedExistingListId]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('wacrm_default_country_code');
      if (saved) setDefaultCountryCode(saved);
    } catch {
      // localStorage may be unavailable
    }
  }, []);

  function handleCountryChange(code: string) {
    setDefaultCountryCode(code);
    try {
      localStorage.setItem('wacrm_default_country_code', code);
    } catch {
      // localStorage may be unavailable
    }
  }

  function reset() {
    setFile(null);
    setParsedRows([]);
    setHasTagsColumn(false);
    setHasCompanyColumn(false);
    setTagColorByKey(new Map());
    setResult(null);
    setIsTestMode(false);
    setDeleteConfirmOpen(false);
    setListMode('new');
    setNewListName('');
    setSelectedExistingListId('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  async function handleDeleteMatchingContacts() {
    if (parsedRows.length === 0 || !accountId) return;
    setDeletingMatching(true);

    try {
      const cc = defaultCountryCode !== 'none' ? defaultCountryCode : undefined;
      const phones = parsedRows
        .map((r) => {
          const norm = normalizeToInternationalPhone(r.phone, cc);
          return norm ? normalizeKey(norm) : null;
        })
        .filter((p): p is string => !!p);

      const uniquePhoneKeys = [...new Set(phones)];
      if (uniquePhoneKeys.length === 0) {
        toast.info('No valid phone numbers found in this CSV.');
        return;
      }

      let totalDeleted = 0;
      const chunkSize = 100;
      for (let i = 0; i < uniquePhoneKeys.length; i += chunkSize) {
        const chunk = uniquePhoneKeys.slice(i, i + chunkSize);
        const { error, count } = await supabase
          .from('contacts')
          .delete({ count: 'exact' })
          .eq('account_id', accountId)
          .in('phone_normalized', chunk);

        if (error) throw error;
        totalDeleted += count ?? 0;
      }

      toast.success(t('toastDeletedMatching', { count: totalDeleted }));
      onImported();
      setDeleteConfirmOpen(false);
      reset();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to delete contacts';
      toast.error(msg);
    } finally {
      setDeletingMatching(false);
    }
  }

  function handleOpenChange(next: boolean) {
    if (!next) reset();
    onOpenChange(next);
  }

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = e.target.files?.[0];
    if (!selected) return;

    setFile(selected);
    setResult(null);

    const rawName = selected.name.replace(/\.[^/.]+$/, '').replace(/[-_]+/g, ' ').trim();
    setNewListName(rawName || 'Imported Contacts');
    setListMode('new');

    const text = await selected.text();
    const {
      rows,
      hasTagsColumn: csvHasTags,
      hasCompanyColumn: csvHasCompany,
    } = parseContactCsv(text);

    if (rows.length === 0) {
      toast.error(t('toastNoValidRows'));
      setParsedRows([]);
      setHasTagsColumn(false);
      setHasCompanyColumn(false);
      setTagColorByKey(new Map());
      return;
    }

    setParsedRows(rows);
    setHasTagsColumn(csvHasTags);
    setHasCompanyColumn(csvHasCompany);

    if (csvHasTags && accountId) {
      const { data: tags } = await supabase
        .from('tags')
        .select('name, color')
        .eq('account_id', accountId);

      const colors = new Map<string, string>();
      for (const tag of tags ?? []) {
        const key = tag.name.trim().toLowerCase();
        if (!colors.has(key)) colors.set(key, tag.color);
      }
      setTagColorByKey(colors);
    } else {
      setTagColorByKey(new Map());
    }
  }

  async function handleImport() {
    if (parsedRows.length === 0) return;
    setImporting(true);

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) throw new Error(t('notAuthenticated'));
      if (!accountId)
        throw new Error(t('notLinkedToAccount'));

      let imported = 0;
      let skipped = 0;
      let failed = 0;
      const failedDetails: { phone: string; name?: string; reason: string }[] =
        [];

      // 1) De-dupe within the file by normalized phone (keep first).
      //    Rows with no usable phone at all are counted separately —
      //    they never duplicated anything, so lumping them into
      //    `skipped` would misreport them as dupes (see dedupeByPhone).
      const {
        unique,
        duplicates: inFileDupes,
        invalid: invalidPhone,
        duplicateDetails,
        invalidDetails,
      } = dedupeByPhone(
        parsedRows,
        defaultCountryCode !== 'none' ? defaultCountryCode : undefined
      );
      skipped += inFileDupes;
      const skippedDetails: { phone: string; name?: string; reason: string }[] = [
        ...duplicateDetails.map((d) => ({
          ...d,
          reason: t('reasonDupeInCsv') || d.reason,
        })),
      ];

      // 2) Skip numbers already in this account. One read of the
      //    generated `phone_normalized` column (migration 022) → Set.
      const { data: existingRows } = await supabase
        .from('contacts')
        .select('phone_normalized')
        .eq('account_id', accountId);
      const existing = new Set(
        (existingRows ?? [])
          .map(
            (r) => (r as { phone_normalized: string | null }).phone_normalized
          )
          .filter((p): p is string => !!p)
      );

      const toInsert = unique.filter((row) => {
        if (existing.has(normalizeKey(row.phone))) {
          skipped++;
          skippedDetails.push({
            phone: row.phone,
            name: row.name,
            reason: t('reasonAlreadyExists') || 'Already exists in contacts',
          });
          return false;
        }
        return true;
      });

      // DRY RUN / TEST MODE: Simulate import without saving to database
      if (isTestMode) {
        setResult({
          imported: toInsert.length,
          skipped,
          skippedDetails,
          invalidPhone,
          invalidDetails,
          failed: 0,
          failedDetails: [],
          tagsAssigned: 0,
          isTestMode: true,
        });
        toast.info(t('toastTestModeComplete'));
        return;
      }

      // 3) Resolve tag names → ids (admin+ may auto-create missing tags).
      //    Skip the round-trip when the import carries no tag names.
      const allTagNames = toInsert.flatMap((row) => row.tagNames);
      let tagIdByKey = new Map<string, string>();
      let skippedNames: string[] = [];
      if (allTagNames.length > 0) {
        ({ tagIdByKey, skippedNames } = await resolveImportTagIds(supabase, {
          accountId,
          userId: user.id,
          tagNames: allTagNames,
          canCreateTags: canEditSettings,
        }));
      }

      // Collect IDs of contacts to assign to list
      const existingPhoneKeysInFile = unique
        .filter((row) => existing.has(normalizeKey(row.phone)))
        .map((row) => normalizeKey(row.phone));

      const existingContactIds: string[] = [];
      if (existingPhoneKeysInFile.length > 0) {
        const chunkSize = 100;
        for (let i = 0; i < existingPhoneKeysInFile.length; i += chunkSize) {
          const chunk = existingPhoneKeysInFile.slice(i, i + chunkSize);
          const { data: found } = await supabase
            .from('contacts')
            .select('id')
            .eq('account_id', accountId)
            .in('phone_normalized', chunk);
          if (found) {
            existingContactIds.push(...found.map((c) => c.id));
          }
        }
      }

      const insertedContactIds: string[] = [];
      const tagAssignments: ContactTagAssignment[] = [];

      // 4) Batch insert the genuinely-new rows in chunks of 50. The DB
      //    unique index is the backstop: a 23505 (race, or a format
      //    that normalizes equal) counts as skipped, not failed.
      const chunkSize = 50;

      for (let i = 0; i < toInsert.length; i += chunkSize) {
        const chunk = toInsert.slice(i, i + chunkSize);
        const rows = chunk.map((row) => ({
          user_id: user.id,
          account_id: accountId,
          phone: row.phone,
          name: row.name || null,
          email: row.email || null,
          company: row.company || null,
        }));

        const { data, error } = await supabase
          .from('contacts')
          .insert(rows)
          .select('id');

        if (error) {
          // Retry individually so one bad/duplicate row doesn't sink
          // the whole chunk.
          for (let j = 0; j < rows.length; j++) {
            const row = rows[j];
            const source = chunk[j];
            const { data: singleData, error: singleErr } = await supabase
              .from('contacts')
              .insert(row)
              .select('id')
              .single();

            if (!singleErr && singleData) {
              imported++;
              insertedContactIds.push(singleData.id);
              if (source.tagNames.length > 0) {
                tagAssignments.push({
                  contactId: singleData.id,
                  tagNames: source.tagNames,
                });
              }
            } else if (isUniqueViolation(singleErr)) {
              skipped++;
              skippedDetails.push({
                phone: row.phone,
                name: source.name,
                reason: t('reasonAlreadyExists') || 'Already exists in contacts',
              });
            } else {
              failed++;
              console.error(
                '[contacts import] insert failed for',
                row.phone,
                singleErr
              );
              failedDetails.push({
                phone: row.phone,
                name: row.name ?? undefined,
                reason:
                  (singleErr as { message?: string } | null)?.message ||
                  t('unknownReason'),
              });
            }
          }
        } else {
          const inserted = data ?? [];
          imported += inserted.length;
          for (const item of inserted) {
            if (item?.id) insertedContactIds.push(item.id);
          }
          for (let j = 0; j < inserted.length; j++) {
            const source = chunk[j];
            if (!source || source.tagNames.length === 0) continue;
            tagAssignments.push({
              contactId: inserted[j].id,
              tagNames: source.tagNames,
            });
          }
        }
      }

      // 5) Wire tags onto the contacts we just created. Failure here must
      //    not mask a successful contact import.
      let tagsAssigned = 0;
      try {
        tagsAssigned = await assignImportedContactTags(
          supabase,
          tagAssignments,
          tagIdByKey
        );
      } catch {
        toast.warning(t('toastTagsWarning'));
      }

      // 6) Create or assign to Contact List
      let targetListId: string | null = null;
      let finalListName = '';

      if (listMode === 'new' && newListName.trim()) {
        const { data: createdList, error: listErr } = await supabase
          .from('contact_lists')
          .insert({
            account_id: accountId,
            user_id: user.id,
            name: newListName.trim(),
            description: `Imported from ${file?.name ?? 'CSV'} on ${new Date().toLocaleDateString()}`,
          })
          .select('id, name')
          .single();

        if (listErr) {
          console.error('[contacts import] create list failed', listErr);
          toast.error('Failed to create contact list in database. Please run migration 047 in Supabase SQL editor.');
        } else if (createdList) {
          targetListId = createdList.id;
          finalListName = createdList.name;
        }
      } else if (listMode === 'existing' && selectedExistingListId) {
        targetListId = selectedExistingListId;
        const match = existingLists.find((l) => l.id === selectedExistingListId);
        finalListName = match?.name || 'Existing List';
      }

      const allListContactIds = Array.from(
        new Set([...insertedContactIds, ...existingContactIds])
      );

      if (targetListId && allListContactIds.length > 0) {
        const memberRows = allListContactIds.map((cid) => ({
          account_id: accountId,
          contact_list_id: targetListId,
          contact_id: cid,
        }));
        const memberChunkSize = 100;
        for (let m = 0; m < memberRows.length; m += memberChunkSize) {
          const { error: memberErr } = await supabase
            .from('contact_list_members')
            .upsert(memberRows.slice(m, m + memberChunkSize), {
              onConflict: 'contact_list_id,contact_id',
              ignoreDuplicates: true,
            });
          if (memberErr) {
            console.error('[contacts import] list member insert failed', memberErr);
          }
        }
      }

      setResult({
        imported,
        skipped,
        skippedDetails,
        invalidPhone,
        invalidDetails,
        failed,
        failedDetails,
        tagsAssigned,
        listName: finalListName || undefined,
        listMembersCount: targetListId ? allListContactIds.length : undefined,
      });

      if (finalListName) {
        toast.success(t('toastListCreated', { name: finalListName }));
      }
      if (imported > 0) {
        toast.success(t('toastImported', { count: imported }));
        onImported();
      }
      if (tagsAssigned > 0) {
        toast.success(t('toastTagsAssigned', { count: tagsAssigned }));
      }
      if (skippedNames.length > 0) {
        const sample = skippedNames.slice(0, 3).join(', ');
        const more =
          skippedNames.length > 3 ? t('toastTagsSkippedMore', { count: skippedNames.length - 3 }) : '';
        toast.info(t('toastTagsSkipped', { sample, more }));
      }
      if (skipped > 0) {
        toast.info(t('toastSkipped', { count: skipped }));
      }
      if (invalidPhone > 0) {
        toast.warning(t('toastInvalidPhone', { count: invalidPhone }));
      }
      if (failed > 0) {
        toast.error(t('toastFailed', { count: failed }));
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : t('toastError');
      toast.error(message);
    } finally {
      setImporting(false);
    }
  }

  const preview = parsedRows.slice(0, PREVIEW_LIMIT);

  const formatStats = useMemo(() => {
    if (parsedRows.length === 0) return { missingCountry: 0, formatted: 0 };
    let missingCountry = 0;
    let formatted = 0;
    const cc = defaultCountryCode !== 'none' ? defaultCountryCode : undefined;

    for (const r of parsedRows) {
      const raw = r.phone?.trim() ?? '';
      if (!raw.startsWith('+')) {
        missingCountry++;
      }
      if (cc) {
        const norm = normalizeToInternationalPhone(raw, cc);
        if (norm && norm !== raw) {
          formatted++;
        }
      }
    }
    return { missingCountry, formatted };
  }, [parsedRows, defaultCountryCode]);

  const normalizedPreview = useMemo(() => {
    const cc = defaultCountryCode !== 'none' ? defaultCountryCode : undefined;
    return preview.map((row) => {
      const formatted = normalizeToInternationalPhone(row.phone, cc);
      return {
        ...row,
        normalizedPhone: formatted ?? row.phone,
        isFormatted: !!formatted && formatted !== row.phone,
        isValid: !!formatted,
      };
    });
  }, [preview, defaultCountryCode]);

  // Tags: OR — show when the CSV declares a column or preview rows carry
  // values, so an all-empty tags column still renders for validation.
  const previewHasTags =
    hasTagsColumn || preview.some((row) => row.tagNames.length > 0);
  // Company: AND — hide unless the CSV declares it and preview has data,
  // avoiding an all-dash column that wastes horizontal space.
  const previewHasCompany =
    hasCompanyColumn && preview.some((row) => row.company?.trim());

  const tagStats = useMemo(() => {
    const names = new Set<string>();
    let rowsWithTags = 0;
    for (const row of parsedRows) {
      if (row.tagNames.length === 0) continue;
      rowsWithTags++;
      for (const name of row.tagNames) names.add(name.trim().toLowerCase());
    }
    return { unique: names.size, rowsWithTags };
  }, [parsedRows]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[min(90vh,720px)] flex-col gap-0 overflow-hidden border-border/80 bg-popover p-0 text-popover-foreground sm:max-w-2xl">
        <div className="shrink-0 border-b border-border/80 px-6 pt-5 pb-4">
          <DialogHeader className="gap-1.5">
            <DialogTitle className="text-lg text-popover-foreground">
              {t('title')}
            </DialogTitle>
            <DialogDescription className="leading-relaxed text-muted-foreground text-xs"
              dangerouslySetInnerHTML={{
                __html: t.markup('desc', {
                  phoneCode: (chunks) => `<code class="rounded bg-muted px-1 py-0.5 text-[11px] text-muted-foreground">${chunks}</code>`,
                  nameCode: (chunks) => `<code class="rounded bg-muted px-1 py-0.5 text-[11px] text-muted-foreground">${chunks}</code>`,
                  emailCode: (chunks) => `<code class="rounded bg-muted px-1 py-0.5 text-[11px] text-muted-foreground">${chunks}</code>`,
                  companyCode: (chunks) => `<code class="rounded bg-muted px-1 py-0.5 text-[11px] text-muted-foreground">${chunks}</code>`,
                  tagsCode: (chunks) => `<code class="rounded bg-muted px-1 py-0.5 text-[11px] text-muted-foreground">${chunks}</code>`,
                })
              }}
            />
          </DialogHeader>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4 space-y-4">

          <div
            role="button"
            tabIndex={0}
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ')
                fileInputRef.current?.click();
            }}
            className={cn(
              'group flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed p-5 transition-all',
              file
                ? 'border-primary/35 bg-primary/[0.04]'
                : 'hover:border-primary/40 border-border/80 bg-background/40 hover:bg-background/70'
            )}
          >
            {file ? (
              <>
                <div className="bg-primary/15 ring-primary/25 flex size-10 items-center justify-center rounded-lg ring-1">
                  <FileText className="text-primary size-5" />
                </div>
                <p
                  className="max-w-full truncate px-2 text-sm font-medium text-popover-foreground"
                  title={file.name}
                >
                  {truncateFilename(file.name)}
                </p>
                <span className="rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                  {t('rowsReady', { count: parsedRows.length })}
                </span>
              </>
            ) : (
              <>
                <div className="flex size-10 items-center justify-center rounded-lg bg-muted/80 ring-1 ring-border/80 transition-colors group-hover:bg-muted">
                  <Upload className="size-5 text-muted-foreground group-hover:text-foreground" />
                </div>
                <p className="text-sm text-muted-foreground">
                  {t('uploadDropzone')}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {t('uploadHint')}
                </p>
              </>
            )}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,text/csv"
            onChange={handleFileChange}
            className="hidden"
          />

          {file && parsedRows.length > 0 && !result && (
            <div className="space-y-2.5 pt-1">
              {/* Contact List destination */}
              <div className="space-y-2.5 rounded-xl border border-border/80 bg-background/50 p-3">
                <div className="flex items-center gap-2">
                  <div className="bg-primary/10 flex size-7 items-center justify-center rounded-lg">
                    <FolderPlus className="size-3.5 text-primary shrink-0" />
                  </div>
                  <div className="flex flex-col">
                    <span className="text-xs font-medium text-popover-foreground">
                      {t('listSectionTitle')}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {t('listSectionDesc')}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setListMode('new')}
                    className={cn(
                      'flex items-center gap-1.5 rounded-lg border p-2 text-xs font-medium transition-all text-left',
                      listMode === 'new'
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'border-border/80 bg-card/60 text-muted-foreground hover:bg-muted'
                    )}
                  >
                    <FolderPlus className="size-3.5 shrink-0" />
                    <span>{t('listModeCreate')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setListMode('existing')}
                    className={cn(
                      'flex items-center gap-1.5 rounded-lg border p-2 text-xs font-medium transition-all text-left',
                      listMode === 'existing'
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'border-border/80 bg-card/60 text-muted-foreground hover:bg-muted'
                    )}
                  >
                    <ListFilter className="size-3.5 shrink-0" />
                    <span>{t('listModeExisting')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setListMode('none')}
                    className={cn(
                      'flex items-center gap-1.5 rounded-lg border p-2 text-xs font-medium transition-all text-left',
                      listMode === 'none'
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'border-border/80 bg-card/60 text-muted-foreground hover:bg-muted'
                    )}
                  >
                    <XCircle className="size-3.5 shrink-0" />
                    <span>{t('listModeNone')}</span>
                  </button>
                </div>

                {listMode === 'new' && (
                  <div className="space-y-1 pt-1">
                    <label className="text-[11px] font-medium text-muted-foreground">
                      {t('listNameLabel')}
                    </label>
                    <Input
                      value={newListName}
                      onChange={(e) => setNewListName(e.target.value)}
                      placeholder={t('listNamePlaceholder')}
                      className="h-8 text-xs bg-muted border-border text-foreground"
                    />
                  </div>
                )}

                {listMode === 'existing' && (
                  <div className="space-y-1 pt-1">
                    {existingLists.length === 0 ? (
                      <p className="text-xs text-muted-foreground italic py-1">
                        {t('noListsFound')}
                      </p>
                    ) : (
                      <Select
                        value={selectedExistingListId}
                        onValueChange={(val) => {
                          if (val) setSelectedExistingListId(val as string);
                        }}
                      >
                        <SelectTrigger className="w-full bg-muted border-border text-foreground h-8 text-xs">
                          <SelectValue placeholder={t('selectListPlaceholder')} />
                        </SelectTrigger>
                        <SelectContent className="max-h-60 border-border bg-popover z-50">
                          {existingLists.map((l) => (
                            <SelectItem key={l.id} value={l.id}>
                              {l.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </div>
                )}
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-background/50 p-3">
                <div className="flex items-center gap-2">
                  <div className="bg-primary/10 flex size-7 items-center justify-center rounded-lg">
                    <Globe className="size-3.5 text-primary shrink-0" />
                  </div>
                  <div className="flex flex-col">
                    <span className="text-xs font-medium text-popover-foreground">
                      {t('defaultCountryLabel')}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {t('defaultCountryDesc')}
                    </span>
                  </div>
                </div>
                <div className="w-full sm:w-60">
                  <Select
                    value={defaultCountryCode}
                    onValueChange={(val) => {
                      if (val) handleCountryChange(val as string);
                    }}
                  >
                    <SelectTrigger className="w-full bg-muted border-border text-foreground h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="max-h-60 border-border bg-popover z-50">
                      {POPULAR_COUNTRY_CODES.map((c) => (
                        <SelectItem key={c.code} value={c.code}>
                          <span className="flex items-center gap-2">
                            <span>{c.flag}</span>
                            <span className="font-medium">{c.name}</span>
                            <span className="text-muted-foreground font-mono text-[11px]">
                              +{c.code}
                            </span>
                          </span>
                        </SelectItem>
                      ))}
                      <SelectItem value="none">
                        <span className="flex items-center gap-2">
                          <span>🌐</span>
                          <span>{t('strictCountryMode')}</span>
                        </span>
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {formatStats.formatted > 0 && (
                <div className="flex items-center gap-2 rounded-lg bg-primary/10 border border-primary/20 px-3 py-2 text-xs text-primary">
                  <Sparkles className="size-3.5 shrink-0" />
                  <span>
                    {t('autoFormattingBanner', {
                      count: formatStats.formatted,
                      code: defaultCountryCode,
                    })}
                  </span>
                </div>
              )}

              {formatStats.formatted === 0 && formatStats.missingCountry === 0 && (
                <div className="flex items-center gap-2 rounded-lg bg-emerald-500/10 border border-emerald-500/20 px-3 py-2 text-xs text-emerald-400">
                  <CheckCircle className="size-3.5 shrink-0" />
                  <span>{t('allNumbersValidBanner')}</span>
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-xl border border-dashed border-border/80 bg-background/40 p-2.5">
                <label
                  htmlFor="test-mode-toggle"
                  className="flex items-center gap-2 cursor-pointer select-none"
                >
                  <Checkbox
                    id="test-mode-toggle"
                    checked={isTestMode}
                    onCheckedChange={(c) => setIsTestMode(!!c)}
                  />
                  <div className="flex flex-col">
                    <span className="text-xs font-medium text-popover-foreground flex items-center gap-1.5">
                      <FlaskConical className="size-3.5 text-amber-400" />
                      {t('testModeLabel')}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {t('testModeDesc')}
                    </span>
                  </div>
                </label>

                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setDeleteConfirmOpen(true)}
                  disabled={deletingMatching || importing}
                  className="text-red-400 hover:text-red-300 hover:bg-red-500/10 text-xs h-7 px-2 shrink-0 self-start sm:self-auto"
                >
                  <Trash2 className="size-3.5 mr-1" />
                  {t('deleteMatchingBtn')}
                </Button>
              </div>
            </div>
          )}

          {preview.length > 0 && !result && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] font-semibold tracking-[0.14em] text-muted-foreground uppercase">
                  {t('preview', { count: preview.length })}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {tagStats.rowsWithTags > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-muted/90 px-2 py-0.5 text-[11px] text-muted-foreground">
                      <Tag className="text-primary/80 size-3" />
                      {t('previewTags', { tags: tagStats.unique, contacts: tagStats.rowsWithTags })}
                    </span>
                  )}
                </div>
              </div>

              <div className="overflow-hidden rounded-xl border border-border ring-1 ring-border/50">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[32rem] text-xs">
                    <thead>
                      <tr className="border-b border-border bg-background/60">
                        <th className="px-3 py-2 text-left font-medium whitespace-nowrap text-muted-foreground">
                          {t('columns.phone')}
                        </th>
                        <th className="px-3 py-2 text-left font-medium whitespace-nowrap text-muted-foreground">
                          {t('columns.name')}
                        </th>
                        <th className="px-3 py-2 text-left font-medium whitespace-nowrap text-muted-foreground">
                          {t('columns.email')}
                        </th>
                        {previewHasCompany && (
                          <th className="px-3 py-2 text-left font-medium whitespace-nowrap text-muted-foreground">
                            {t('columns.company')}
                          </th>
                        )}
                        {previewHasTags && (
                          <th className="px-3 py-2 text-left font-medium whitespace-nowrap text-muted-foreground">
                            {t('columns.tags')}
                          </th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {normalizedPreview.map((row, i) => (
                        <tr
                          key={i}
                          className="bg-popover/40 transition-colors hover:bg-muted/30"
                        >
                          <td className="px-3 py-2 whitespace-nowrap">
                            <div className="flex flex-col gap-0.5">
                              <span
                                className={cn(
                                  'font-mono text-[11px]',
                                  row.isValid
                                    ? 'text-popover-foreground'
                                    : 'text-amber-400 font-medium'
                                )}
                                title={row.normalizedPhone}
                              >
                                {row.normalizedPhone}
                              </span>
                              {row.isFormatted && (
                                <span
                                  className="text-[10px] text-muted-foreground line-through font-mono"
                                  title={row.phone}
                                >
                                  {row.phone}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-popover-foreground">
                            <PreviewCell
                              value={row.name || '—'}
                              maxWidth="max-w-[8.5rem]"
                            />
                          </td>
                          <td className="px-3 py-2 text-muted-foreground">
                            <PreviewCell
                              value={row.email || '—'}
                              maxWidth="max-w-[10rem]"
                            />
                          </td>
                          {previewHasCompany && (
                            <td className="px-3 py-2 text-muted-foreground">
                              <PreviewCell
                                value={row.company || '—'}
                                maxWidth="max-w-[7rem]"
                              />
                            </td>
                          )}
                          {previewHasTags && (
                            <td className="px-3 py-2 align-top">
                              <ImportPreviewTags
                                tagNames={row.tagNames}
                                tagColorByKey={tagColorByKey}
                              />
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {parsedRows.length > PREVIEW_LIMIT && (
                <p className="text-center text-[11px] text-muted-foreground">
                  {t('moreRows', { count: parsedRows.length - PREVIEW_LIMIT })}
                </p>
              )}
            </div>
          )}

          {result && (
            <div className="rounded-xl border border-border bg-background/50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium text-popover-foreground">{t('importComplete')}</p>
                {result.isTestMode && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 border border-amber-500/30 px-2.5 py-0.5 text-[11px] font-medium text-amber-400">
                    <FlaskConical className="size-3" />
                    {t('testModeActiveBadge')}
                  </span>
                )}
              </div>
              <div className="mt-3 flex flex-wrap gap-3">
                {result.listName && (
                  <div className="flex items-center gap-1.5 text-sm text-primary font-medium bg-primary/10 border border-primary/20 rounded-md px-2.5 py-1">
                    <FolderPlus className="size-4 shrink-0 text-primary" />
                    <span>{t('toastListCreated', { name: result.listName })}</span>
                    {result.listMembersCount !== undefined && (
                      <span className="text-xs text-muted-foreground ml-1">
                        ({result.listMembersCount} contacts)
                      </span>
                    )}
                  </div>
                )}
                {result.imported > 0 && (
                  <div className="text-primary flex items-center gap-1.5 text-sm">
                    <CheckCircle className="size-4 shrink-0" />
                    {t('resultImported', { count: result.imported })}
                  </div>
                )}
                {result.tagsAssigned > 0 && (
                  <div className="flex items-center gap-1.5 text-sm text-cyan-400">
                    <CheckCircle className="size-4 shrink-0" />
                    {t('resultTags', { count: result.tagsAssigned })}
                  </div>
                )}
                {result.skipped > 0 && (
                  <div className="flex items-center gap-1.5 text-sm text-amber-400">
                    <AlertTriangle className="size-4 shrink-0" />
                    {t('resultSkipped', { count: result.skipped })}
                  </div>
                )}
                {result.invalidPhone > 0 && (
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-sm text-amber-400">
                      <AlertTriangle className="size-4 shrink-0" />
                      {t('resultInvalidPhone', { count: result.invalidPhone })}
                    </div>
                    <p className="pl-[1.375rem] text-xs text-muted-foreground">
                      {t('invalidPhoneHint')}
                    </p>
                  </div>
                )}
                {result.failed > 0 && (
                  <div className="flex items-center gap-1.5 text-sm text-red-400">
                    <XCircle className="size-4 shrink-0" />
                    {t('resultFailed', { count: result.failed })}
                  </div>
                )}
              </div>

              {result.skippedDetails.length > 0 && (
                <div className="mt-3 space-y-1.5 border-t border-border/80 pt-3">
                  <div className="flex items-center justify-between">
                    <p className="text-[11px] font-semibold tracking-[0.14em] text-amber-400 uppercase">
                      {t('skippedRowsHeading', { count: result.skippedDetails.length })}
                    </p>
                    <span className="text-[11px] text-muted-foreground">
                      {t('skippedRowsSubtext')}
                    </span>
                  </div>
                  <ul className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg bg-background/60 p-2.5 text-xs border border-border/60">
                    {result.skippedDetails.map((row, i) => (
                      <li
                        key={i}
                        className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/40 pb-1 last:border-b-0 last:pb-0"
                      >
                        <span className="font-mono text-popover-foreground">
                          {row.name ? `${row.name} (${row.phone})` : row.phone}
                        </span>
                        <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-400">
                          {row.reason}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {result.invalidDetails.length > 0 && (
                <div className="mt-3 space-y-1.5 border-t border-border/80 pt-3">
                  <p className="text-[11px] font-semibold tracking-[0.14em] text-amber-400 uppercase">
                    {t('invalidRowsHeading', { count: result.invalidDetails.length })}
                  </p>
                  <ul className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg bg-background/60 p-2.5 text-xs border border-border/60">
                    {result.invalidDetails.map((row, i) => (
                      <li
                        key={i}
                        className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/40 pb-1 last:border-b-0 last:pb-0"
                      >
                        <span className="font-mono text-popover-foreground">
                          {row.name ? `${row.name} (${row.phone})` : row.phone}
                        </span>
                        <span className="inline-flex items-center rounded-full bg-red-500/10 px-2 py-0.5 text-[10px] font-medium text-red-400">
                          {row.reason}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {result.failedDetails.length > 0 && (
                <div className="mt-3 space-y-1 border-t border-border/80 pt-3">
                  <p className="text-[11px] font-semibold tracking-[0.14em] text-muted-foreground uppercase">
                    {t('failedRowsHeading')}
                  </p>
                  <ul className="max-h-32 space-y-1 overflow-y-auto text-xs">
                    {result.failedDetails.map((row, i) => (
                      <li
                        key={i}
                        className="flex items-baseline gap-2 text-muted-foreground"
                      >
                        <span className="shrink-0 font-mono text-popover-foreground">
                          {row.name ? `${row.name} (${row.phone})` : row.phone}
                        </span>
                        <span className="truncate">{row.reason}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="mt-0 shrink-0 gap-2 border-t border-border/80 bg-background/50 px-6 py-4 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={() => handleOpenChange(false)}
            className="border-border text-muted-foreground hover:bg-muted"
          >
            {result ? t('close') : t('cancel')}
          </Button>
          {!result && (
            <Button
              type="button"
              disabled={parsedRows.length === 0 || importing || deletingMatching}
              onClick={handleImport}
              className={cn(
                'text-primary-foreground',
                isTestMode
                  ? 'bg-amber-600 hover:bg-amber-500'
                  : 'bg-primary hover:bg-primary/90'
              )}
            >
              {importing && <Loader2 className="size-4 animate-spin mr-1.5" />}
              {isTestMode ? (
                <>
                  <FlaskConical className="size-4 mr-1.5" />
                  {parsedRows.length > 0
                    ? t('btnTestImport', { count: parsedRows.length })
                    : t('btnTestImport', { count: 0 })}
                </>
              ) : (
                parsedRows.length > 0
                  ? t('importBtn', { count: parsedRows.length })
                  : t('importBtn', { count: 0 })
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>

      {deleteConfirmOpen && (
        <Dialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
          <DialogContent className="border-border/80 bg-popover sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-destructive flex items-center gap-2">
                <Trash2 className="size-5" />
                {t('deleteMatchingConfirmTitle')}
              </DialogTitle>
              <DialogDescription className="text-muted-foreground pt-1">
                {t('deleteMatchingConfirmDesc', { count: parsedRows.length })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="mt-4 gap-2">
              <Button
                variant="outline"
                type="button"
                onClick={() => setDeleteConfirmOpen(false)}
                disabled={deletingMatching}
              >
                {t('cancel')}
              </Button>
              <Button
                variant="destructive"
                type="button"
                disabled={deletingMatching}
                onClick={handleDeleteMatchingContacts}
              >
                {deletingMatching && <Loader2 className="size-4 animate-spin mr-1.5" />}
                {t('confirmDeleteBtn')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Dialog>
  );
}
