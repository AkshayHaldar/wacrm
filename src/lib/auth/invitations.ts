// ============================================================
// Invitation token utilities — pure, server-side, no Supabase.
//
// Why we hash tokens at rest
// --------------------------
// The DB stores only `account_invitations.token_hash` (SHA-256
// of the random token), never the plaintext. A leaked DB snapshot
// (logs, backups, support exports) therefore can't be used to
// redeem invites — the attacker would need the original token,
// which is returned exactly once at creation time.
//
// Why 32 bytes
// ------------
// 32 bytes of CSPRNG entropy is the standard for opaque session-
// style tokens. base64url-encodes to a 43-char string, fits
// comfortably in a URL, and is well past the practical brute-
// force boundary even with SHA-256 collisions (256 bits >> any
// realistic adversary).
//
// Why base64url (not hex)
// -----------------------
// URL-safe and shorter than hex. `crypto.randomBytes(32).toString
// ('base64url')` lands at 43 characters; hex would be 64.
// ============================================================

import { createHash, randomBytes } from "node:crypto";

/** Default invite link lifetime if the caller doesn't specify. */
export const DEFAULT_INVITE_EXPIRY_DAYS = 7;

/** Hard ceiling on user-supplied `expiresInDays` (1 year). */
export const MAX_INVITE_EXPIRY_DAYS = 365;

export interface GeneratedToken {
  /** Plaintext token — return to the creator ONCE, never persist. */
  token: string;
  /** SHA-256 hex digest of the token. Persist this in the DB. */
  hash: string;
}

/**
 * Generate a fresh invite token + its hash. Call once per invite
 * creation; the plaintext is shown to the admin in the UI and
 * embedded in the shareable link, the hash is stored in
 * `account_invitations.token_hash`.
 */
export function generateInviteToken(): GeneratedToken {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashInviteToken(token) };
}

/**
 * Deterministic SHA-256 of a plaintext token. Used at redeem time
 * to look up the matching `account_invitations` row by `token_hash`.
 * Pure function — same input always produces the same output.
 */
export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Build the public invite URL the admin will share. The token is
 * carried in the path (not the query) so referrer-policy noise
 * and browser autocomplete don't trip up token preservation.
 *
 * `baseUrl` must NOT have a trailing slash. The function tolerates
 * one anyway (so callers can pass `NEXT_PUBLIC_APP_URL` verbatim
 * without sweating slash hygiene).
 */
export function inviteUrl(token: string, baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return `${trimmed}/join/${token}`;
}

/**
 * Compute the `expires_at` timestamp for a new invite.
 *
 * - Clamps `expiresInDays` to `[1, MAX_INVITE_EXPIRY_DAYS]`.
 * - Falls back to `DEFAULT_INVITE_EXPIRY_DAYS` for missing input.
 * - `now` is injectable so tests don't need timer mocking.
 */
export function inviteExpiresAt(
  expiresInDays: number | undefined,
  now: Date = new Date(),
): Date {
  const days = clampExpiryDays(expiresInDays);
  const ms = days * 24 * 60 * 60 * 1000;
  return new Date(now.getTime() + ms);
}

/** Exposed for tests and for the API route that echoes the clamped value back. */
export function clampExpiryDays(expiresInDays: number | undefined): number {
  if (
    expiresInDays === undefined ||
    !Number.isFinite(expiresInDays) ||
    expiresInDays <= 0
  ) {
    return DEFAULT_INVITE_EXPIRY_DAYS;
  }
  return Math.min(Math.floor(expiresInDays), MAX_INVITE_EXPIRY_DAYS);
}

/**
 * Check if a hostname or domain is a placeholder/dummy domain
 * (e.g. crm.example.com, example.com, your-crm.example.com, .invalid, .test).
 */
export function isPlaceholderHost(host: string): boolean {
  const clean = host.toLowerCase().split(":")[0].trim();
  return (
    clean === "example.com" ||
    clean.endsWith(".example.com") ||
    clean === "example" ||
    clean.endsWith(".example") ||
    clean.endsWith(".invalid") ||
    clean.endsWith(".test") ||
    clean === "your-crm.example.com"
  );
}

/**
 * Check if a URL string contains a dummy/placeholder hostname.
 */
export function isPlaceholderUrl(urlStr: string): boolean {
  try {
    const url = new URL(
      urlStr.startsWith("http://") || urlStr.startsWith("https://")
        ? urlStr
        : `https://${urlStr}`,
    );
    return isPlaceholderHost(url.hostname);
  } catch {
    return true;
  }
}

export interface ResolveBaseUrlOptions {
  allowedHosts?: readonly string[] | null;
  explicitSiteUrl?: string | null;
  vercelUrl?: string | null;
}

/**
 * Robustly resolve the base URL for invitations.
 *
 * Dynamically resolves to whatever domain the user is currently accessing
 * (whether Vercel .vercel.app, custom .com, .in, preview deploys, or localhost),
 * while guarding against dummy placeholder domains like crm.example.com.
 *
 * Resolution order:
 * 1. X-Forwarded-Host (+ X-Forwarded-Proto) from reverse proxy (Vercel, Cloudflare, etc.).
 * 2. Origin header (always sent by modern browsers on POST requests).
 * 3. Host header + request protocol (bare deployments or localhost).
 * 4. Explicit `NEXT_PUBLIC_SITE_URL` (only if set and NOT a dummy placeholder).
 * 5. Vercel deployment URL (VERCEL_PROJECT_PRODUCTION_URL or VERCEL_URL).
 * 6. Fallback to https://wacrm.tech.
 */
export function resolveInviteBaseUrl(
  request: Request,
  options?: ResolveBaseUrlOptions,
): string {
  const allowList = options?.allowedHosts;

  const isAllowed = (hostname: string): boolean => {
    if (!allowList || allowList.length === 0) return true;
    return allowList.includes(hostname.toLowerCase());
  };

  // 1. Check reverse proxy forwarded host (Vercel, Hostinger, Cloudflare, nginx)
  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim();

  if (
    forwardedHost &&
    !isPlaceholderHost(forwardedHost) &&
    isAllowed(forwardedHost)
  ) {
    return `${forwardedProto || "https"}://${forwardedHost}`;
  }

  // 2. Check Origin header sent by browser
  const origin = request.headers.get("origin")?.trim();
  if (origin && !isPlaceholderUrl(origin)) {
    try {
      const originUrl = new URL(origin);
      if (isAllowed(originUrl.hostname)) {
        return origin.replace(/\/+$/, "");
      }
    } catch {
      // ignore parse error
    }
  }

  // 3. Check Host header (bare deploys, local development)
  const host = request.headers.get("host")?.trim();
  if (host && !isPlaceholderHost(host) && isAllowed(host)) {
    const reqProto = new URL(request.url).protocol.replace(":", "");
    return `${reqProto}://${host}`;
  }

  // 4. Explicit site URL (only if set and not a placeholder)
  const explicit = options?.explicitSiteUrl?.trim();
  if (explicit && !isPlaceholderUrl(explicit)) {
    return explicit.replace(/\/+$/, "");
  }

  // 5. Vercel deployment URL fallback
  const vercel = options?.vercelUrl?.trim();
  if (vercel && !isPlaceholderHost(vercel)) {
    return `https://${vercel.replace(/\/+$/, "")}`;
  }

  // Fallback
  return "https://wacrm.tech";
}

