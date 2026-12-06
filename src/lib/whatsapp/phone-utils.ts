/**
 * Sanitize phone number for Meta WhatsApp API.
 * Meta requires digits only — no + prefix, no spaces, no dashes.
 * e.g. "+370 63949836" → "37063949836"
 */
export function sanitizePhoneForMeta(phone: string): string {
  if (!phone) return ''
  return phone.replace(/\D/g, '')
}

/**
 * Normalize phone number by removing all non-digit characters.
 * Used for comparing phone numbers in different formats.
 */
export function normalizePhone(phone: string): string {
  if (!phone) return ''
  return phone.replace(/\D/g, '')
}

/**
 * Compare two phone numbers accounting for trunk prefix differences.
 * e.g. "370063949836" (with trunk 0) matches "37063949836" (without trunk 0)
 * by comparing the last 8 digits.
 */
export function phonesMatch(phone1: string, phone2: string): boolean {
  const n1 = normalizePhone(phone1)
  const n2 = normalizePhone(phone2)
  if (n1 === n2) return true
  if (n1.length >= 8 && n2.length >= 8) {
    return n1.slice(-8) === n2.slice(-8)
  }
  return false
}

/**
 * Validate a *stored or inbound* phone number is E.164-like: 8–15 digits
 * starting with a non-zero digit, optional + prefix.
 *
 * This is the check for digit strings we already hold — a contact row,
 * Meta's `wa_id`, a broadcast recipient — so it accepts the digits-only
 * form Meta uses. It cannot tell a national number from an international
 * one ("4155551212" is a US number to the person who typed it and a Swiss
 * one to Meta), which is why numbers entered by a person or an integrator
 * must go through `parseInternationalPhone` instead (issue #586).
 *
 * The floor is 8 digits, not E.164's theoretical 7: a country code plus the
 * shortest national numbering plans in real use is 8+, and 7 admitted most
 * national formats. (Only a handful of tiny territories — Niue, Tokelau,
 * Saint Helena — have 7-digit international numbers.)
 */
export function isValidE164(phone: string): boolean {
  return /^\+?[1-9]\d{7,14}$/.test(phone)
}

/**
 * Parse a phone number as typed by a person or sent by an API integrator.
 *
 * Requires the international `+` prefix so the country code is explicit,
 * then returns the digits-only form Meta wants — or null. Formatting noise
 * (spaces, dots, dashes, parentheses) between the digits is tolerated:
 * "+1 (415) 555-1212" → "14155551212".
 *
 * Without the `+` requirement a national-format number passes `isValidE164`
 * and is delivered to whichever country its leading digits happen to spell:
 * "4155551212" (US, national) is sent as +41 55 555 12 12 (Switzerland),
 * Meta accepts it, and the send looks successful (issue #586). Making the
 * `+` load-bearing at every boundary where raw input enters is what the
 * error messages ("E.164 format, e.g. +14155550123") already promised.
 */
export function parseInternationalPhone(raw: string | null | undefined): string | null {
  if (!raw) return null
  const compact = raw.trim().replace(/[\s().-]/g, '')
  if (!compact.startsWith('+')) return null
  const digits = compact.slice(1)
  if (!/^\d+$/.test(digits)) return null
  return isValidE164(digits) ? digits : null
}

/**
 * Generate plausible phone number variants for retry when Meta's
 * sandbox rejects a number with error #131030 ("not in allowed list").
 *
 * Many countries use a "trunk prefix" 0 for domestic dialing that is
 * meant to be dropped in international format (e.g. Lithuanian
 * "+370 063 949 836" domestically → "+370 63 949 836" international).
 * But some sandboxes register the number with the trunk 0 included,
 * causing sends to the correct international format to fail.
 *
 * This helper yields up to 3 variants:
 *   1. The original sanitized number (first attempt)
 *   2. With a trunk 0 inserted after the country code
 *   3. With a trunk 0 removed after the country code
 *
 * Country-code lengths of 1, 2, and 3 digits are tried because we
 * don't know the user's country ahead of time.
 *
 * @param sanitized - digits-only phone number (from sanitizePhoneForMeta)
 * @returns deduplicated list of variants, original first
 */
export function phoneVariants(sanitized: string): string[] {
  if (!sanitized) return []
  const seen = new Set<string>()
  const push = (v: string) => {
    if (v && !seen.has(v)) seen.add(v)
  }

  // 1. Original
  push(sanitized)

  // 2. Insert a 0 after each plausible country-code length
  for (const ccLen of [1, 2, 3]) {
    if (sanitized.length <= ccLen) continue
    const cc = sanitized.slice(0, ccLen)
    const rest = sanitized.slice(ccLen)
    if (!rest.startsWith('0')) {
      push(cc + '0' + rest)
    }
  }

  // 3. Remove a leading 0 after each plausible country-code length
  for (const ccLen of [1, 2, 3]) {
    if (sanitized.length <= ccLen + 1) continue
    const cc = sanitized.slice(0, ccLen)
    const rest = sanitized.slice(ccLen)
    if (rest.startsWith('0')) {
      push(cc + rest.slice(1))
    }
  }

  return [...seen]
}

/**
 * Returns true when the Meta API error indicates the recipient
 * phone number isn't in the allowed list (sandbox restriction).
 * Detected via error code 131030 or the standard error text.
 */
export function isRecipientNotAllowedError(message: string): boolean {
  return /131030|not in allowed list|not in the allowed list/i.test(message)
}

/**
 * Common country definitions for phone number parsing and UI country selection.
 */
export interface CountryCodeItem {
  code: string; // digits only, e.g. "91"
  iso: string; // ISO 3166-1 alpha-2, e.g. "IN"
  name: string; // e.g. "India"
  flag: string; // emoji flag, e.g. "🇮🇳"
  nationalLength?: number | number[]; // standard national subscriber number digit count(s)
}

export const POPULAR_COUNTRY_CODES: CountryCodeItem[] = [
  { code: '91', iso: 'IN', name: 'India', flag: '🇮🇳', nationalLength: 10 },
  { code: '1', iso: 'US', name: 'United States / Canada', flag: '🇺🇸', nationalLength: 10 },
  { code: '44', iso: 'GB', name: 'United Kingdom', flag: '🇬🇧', nationalLength: 10 },
  { code: '971', iso: 'AE', name: 'United Arab Emirates', flag: '🇦🇪', nationalLength: 9 },
  { code: '966', iso: 'SA', name: 'Saudi Arabia', flag: '🇸🇦', nationalLength: 9 },
  { code: '55', iso: 'BR', name: 'Brazil', flag: '🇧🇷', nationalLength: [10, 11] },
  { code: '52', iso: 'MX', name: 'Mexico', flag: '🇲🇽', nationalLength: 10 },
  { code: '62', iso: 'ID', name: 'Indonesia', flag: '🇮🇩', nationalLength: [9, 10, 11, 12] },
  { code: '49', iso: 'DE', name: 'Germany', flag: '🇩🇪', nationalLength: [10, 11] },
  { code: '34', iso: 'ES', name: 'Spain', flag: '🇪🇸', nationalLength: 9 },
  { code: '33', iso: 'FR', name: 'France', flag: '🇫🇷', nationalLength: 9 },
  { code: '61', iso: 'AU', name: 'Australia', flag: '🇦🇺', nationalLength: 9 },
  { code: '65', iso: 'SG', name: 'Singapore', flag: '🇸🇬', nationalLength: 8 },
  { code: '60', iso: 'MY', name: 'Malaysia', flag: '🇲🇾', nationalLength: [9, 10] },
  { code: '234', iso: 'NG', name: 'Nigeria', flag: '🇳🇬', nationalLength: 10 },
  { code: '27', iso: 'ZA', name: 'South Africa', flag: '🇿🇦', nationalLength: 9 },
  { code: '92', iso: 'PK', name: 'Pakistan', flag: '🇵🇰', nationalLength: 10 },
  { code: '880', iso: 'BD', name: 'Bangladesh', flag: '🇧🇩', nationalLength: 10 },
  { code: '63', iso: 'PH', name: 'Philippines', flag: '🇵🇭', nationalLength: 10 },
  { code: '20', iso: 'EG', name: 'Egypt', flag: '🇪🇬', nationalLength: 10 },
  { code: '90', iso: 'TR', name: 'Turkey', flag: '🇹🇷', nationalLength: 10 },
  { code: '39', iso: 'IT', name: 'Italy', flag: '🇮🇹', nationalLength: 10 },
  { code: '7', iso: 'RU', name: 'Russia / Kazakhstan', flag: '🇷🇺', nationalLength: 10 },
  { code: '81', iso: 'JP', name: 'Japan', flag: '🇯🇵', nationalLength: 10 },
  { code: '82', iso: 'KR', name: 'South Korea', flag: '🇰🇷', nationalLength: [9, 10] },
  { code: '84', iso: 'VN', name: 'Vietnam', flag: '🇻🇳', nationalLength: [9, 10] },
  { code: '57', iso: 'CO', name: 'Colombia', flag: '🇨🇴', nationalLength: 10 },
  { code: '54', iso: 'AR', name: 'Argentina', flag: '🇦🇷', nationalLength: 10 },
];

function matchesKnownNationalLength(digits: string, countryCode?: string): boolean {
  // India (+91) strictly uses 10-digit subscriber numbers; 11-digit entries like
  // +9114377762318 are always malformed and fail with Meta 131026.
  if (digits.startsWith('91') && digits.slice(2).length !== 10) {
    return false;
  }

  if (countryCode && digits.startsWith(countryCode)) {
    const meta = POPULAR_COUNTRY_CODES.find((c) => c.code === countryCode);
    if (meta?.nationalLength) {
      const allowed = Array.isArray(meta.nationalLength)
        ? meta.nationalLength
        : [meta.nationalLength];
      return allowed.includes(digits.slice(countryCode.length).length);
    }
  }

  return true;
}

/**
 * Normalize a phone number to standard international E.164 format (with leading `+`).
 *
 * Handles:
 * - Already valid international numbers with `+` (e.g. "+91 98765 43210" -> "+919876543210")
 * - International dialing prefix "00" (e.g. "00919876543210" -> "+919876543210")
 * - Excel scientific notation (e.g. "9.19876E+11" -> "+919876000000")
 * - Excel stripped `+` where country code digits are already present (e.g. "919876543210" with default "91" -> "+919876543210")
 * - Local / national format numbers with defaultCountryCode (e.g. "9876543210" with default "91" -> "+919876543210")
 * - Domestic trunk prefix "0" (e.g. "09876543210" with default "91" -> "+919876543210")
 *
 * Returns normalized "+<digits>" string or null if invalid.
 */
export function normalizeToInternationalPhone(
  raw: string | null | undefined,
  defaultCountryCode?: string
): string | null {
  if (!raw) return null;

  let str = raw.trim();
  if (!str) return null;

  // 1. Handle Excel scientific notation if present (e.g. 9.19876E+11 or 9.8765E+09)
  if (/^[0-9]+(\.[0-9]+)?[eE]\+[0-9]+$/.test(str)) {
    const num = Number(str);
    if (Number.isFinite(num)) {
      str = BigInt(Math.round(num)).toString();
    }
  }

  // Remove common separators and noise
  const compact = str.replace(/[\s().-]/g, '');
  if (!compact) return null;

  // Clean default country code to digits only (e.g. "+91" -> "91")
  const cc = defaultCountryCode ? defaultCountryCode.replace(/\D/g, '') : '';

  // 2. If it already has an explicit `+`, validate standard E.164 and country length
  if (compact.startsWith('+')) {
    const digits = compact.slice(1);
    if (
      /^\d+$/.test(digits) &&
      isValidE164(digits) &&
      matchesKnownNationalLength(digits, cc || undefined)
    ) {
      return '+' + digits;
    }
    return null;
  }

  // 3. International prefix "00" (e.g. "00919876543210")
  if (compact.startsWith('00') && compact.length > 2) {
    const digits = compact.slice(2);
    if (
      /^\d+$/.test(digits) &&
      isValidE164(digits) &&
      matchesKnownNationalLength(digits, cc || undefined)
    ) {
      return '+' + digits;
    }
  }

  // If no default country code is provided, we do NOT guess national numbers
  // (preserves the issue #586 safety guarantee).
  if (!cc) {
    return null;
  }

  // Digits only from input
  const allDigits = compact.replace(/\D/g, '');
  if (!allDigits) return null;

  // Strip leading trunk zero for national dialing (e.g. 09876543210 -> 9876543210)
  const strippedTrunk = allDigits.replace(/^0+/, '');
  if (!strippedTrunk) return null;

  // Check known country metadata if available
  const countryMeta = POPULAR_COUNTRY_CODES.find((c) => c.code === cc);
  const nationalLengths = countryMeta?.nationalLength
    ? Array.isArray(countryMeta.nationalLength)
      ? countryMeta.nationalLength
      : [countryMeta.nationalLength]
    : null;

  // Case A: The number ALREADY starts with the country code digits (e.g. "919876543210")
  if (strippedTrunk.startsWith(cc) && strippedTrunk.length > cc.length) {
    const remainder = strippedTrunk.slice(cc.length);
    if (nationalLengths) {
      if (nationalLengths.includes(remainder.length)) {
        return '+' + strippedTrunk;
      }
      // Do not fall through to Case B and double-prepend the country code.
      return null;
    } else {
      // Generic check: if remainder is a plausible national number (7-14 digits)
      if (remainder.length >= 7 && remainder.length <= 14 && isValidE164(strippedTrunk)) {
        return '+' + strippedTrunk;
      }
    }
  }

  // Case B: The number is national format without the country code (e.g. "9876543210" or "09876543210")
  if (nationalLengths && !nationalLengths.includes(strippedTrunk.length)) {
    return null;
  }
  const full = cc + strippedTrunk;
  if (isValidE164(full)) {
    return '+' + full;
  }

  return null;
}
