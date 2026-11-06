/**
 * CSV parsing for the contacts import modal. Shared + unit-tested so
 * tag-column handling stays aligned with phone/name/email/company.
 */

export interface ParsedContactRow {
  phone: string;
  name?: string;
  email?: string;
  company?: string;
  /** Tag names from the optional `tags` column (comma/semicolon separated). */
  tagNames: string[];
}

/** Split a CSV cell into unique tag names (case-insensitive de-dupe). */
export function parseTagCell(value: string | undefined): string[] {
  if (!value?.trim()) return [];

  const seen = new Set<string>();
  const names: string[] = [];

  for (const part of value.split(/[,;]/)) {
    const name = part.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }

  return names;
}

export interface ParseContactCsvResult {
  rows: ParsedContactRow[];
  /**
   * True when the CSV header includes the required `phone` column.
   * `rows` is empty both when the column is missing and when the file
   * simply has no usable data rows; callers that need to tell those
   * apart (to pick the right error message) read this flag.
   */
  hasPhoneColumn: boolean;
  /** True when the CSV header includes a `tags` column. */
  hasTagsColumn: boolean;
  /** True when the CSV header includes a `company` column. */
  hasCompanyColumn: boolean;
}

export function parseContactCsv(text: string): ParseContactCsvResult {
  const cleanedText = text.replace(/^\uFEFF/, '').trim();
  const lines = cleanedText.split(/\r?\n/);
  if (lines.length < 2) {
    return {
      rows: [],
      hasPhoneColumn: false,
      hasTagsColumn: false,
      hasCompanyColumn: false,
    };
  }

  // Detect delimiter: comma, semicolon, tab
  const firstLine = lines[0];
  const countChar = (str: string, char: string) => str.split(char).length - 1;
  const commaCount = countChar(firstLine, ',');
  const semiCount = countChar(firstLine, ';');
  const tabCount = countChar(firstLine, '\t');

  let delimiter = ',';
  if (semiCount > commaCount && semiCount > tabCount) {
    delimiter = ';';
  } else if (tabCount > commaCount && tabCount > semiCount) {
    delimiter = '\t';
  }

  const headers = parseCsvLine(firstLine, delimiter).map((h) =>
    h.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/["']/g, '')
  );

  const PHONE_HEADERS = [
    'phone',
    'phone number',
    'phone_number',
    'phonenumber',
    'mobile',
    'mobile number',
    'mobile_number',
    'mobilenumber',
    'contact',
    'contact number',
    'contact_number',
    'telephone',
    'tel',
    'whatsapp',
    'whatsapp number',
    'whatsapp_number',
    'cell',
    'numero',
    'telefono',
  ];

  const phoneIdx = headers.findIndex((h) => PHONE_HEADERS.includes(h));
  if (phoneIdx === -1) {
    return {
      rows: [],
      hasPhoneColumn: false,
      hasTagsColumn: false,
      hasCompanyColumn: false,
    };
  }

  const NAME_HEADERS = [
    'name',
    'full name',
    'fullname',
    'full_name',
    'contact name',
    'contact_name',
    'first name',
    'firstname',
    'nombre',
  ];
  const nameIdx = headers.findIndex((h) => NAME_HEADERS.includes(h));

  const EMAIL_HEADERS = [
    'email',
    'email address',
    'email_address',
    'e-mail',
    'correo',
  ];
  const emailIdx = headers.findIndex((h) => EMAIL_HEADERS.includes(h));

  const COMPANY_HEADERS = [
    'company',
    'organization',
    'organisation',
    'business',
    'empresa',
  ];
  const companyIdx = headers.findIndex((h) => COMPANY_HEADERS.includes(h));

  const TAG_HEADERS = ['tags', 'tag', 'labels', 'label', 'etiquetas'];
  const tagsIdx = headers.findIndex((h) => TAG_HEADERS.includes(h));

  const rows: ParsedContactRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const values = parseCsvLine(line, delimiter);
    const phone = values[phoneIdx]?.replace(/["']/g, '').trim() ?? '';

    rows.push({
      phone,
      name:
        nameIdx >= 0
          ? values[nameIdx]?.replace(/["']/g, '').trim() || undefined
          : undefined,
      email:
        emailIdx >= 0
          ? values[emailIdx]?.replace(/["']/g, '').trim() || undefined
          : undefined,
      company:
        companyIdx >= 0
          ? values[companyIdx]?.replace(/["']/g, '').trim() || undefined
          : undefined,
      tagNames:
        tagsIdx >= 0 ? parseTagCell(values[tagsIdx]?.replace(/["']/g, '')) : [],
    });
  }

  return {
    rows,
    hasPhoneColumn: true,
    hasTagsColumn: tagsIdx >= 0,
    hasCompanyColumn: companyIdx >= 0,
  };
}

/** Simple CSV line parse (handles quoted fields and custom delimiter). */
function parseCsvLine(line: string, delimiter = ','): string[] {
  const values: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === delimiter && !inQuotes) {
      values.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  values.push(current.trim());
  return values;
}
