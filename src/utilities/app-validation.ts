// Validation for operator-supplied app settings. Pure functions: a validator
// returns an error message or null; a parser returns the value or `{ error }`.

const CLIENT_ID = /^[a-z0-9._-]{3,64}$/;
const LICENSE_NAME = /^[a-z0-9_:-]{1,64}$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_REDIRECT_URIS = 20;
const MAX_TRIAL_DAYS = 730;

/** Checks a proposed `client_id`. Existing apps may predate this rule, so only apply it on creation. */
export function validateClientId(value: string): string | null {
  return CLIENT_ID.test(value) ? null : "Client IDs must be 3 to 64 characters: lowercase letters, numbers, dots, underscores and hyphens.";
}

/** Checks a tier or permission name. */
export function validateLicenseName(value: string): string | null {
  return LICENSE_NAME.test(value) ? null : "Names must be 1 to 64 characters: lowercase letters, numbers, underscores, hyphens and colons.";
}

/** Parses a string of digits, or null when it is anything else or is below `min`. */
export function parseWholeNumber(raw: string, min: number): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= min ? value : null;
}

/** Parses the trial length; blank means no trial. */
export function parseTrialDays(raw: string): { days: number | null } | { error: string } {
  if (raw.trim() === "") return { days: null };
  const days = parseWholeNumber(raw, 1);
  if (days === null || days > MAX_TRIAL_DAYS) {
    return { error: `Trial days must be blank or a whole number from 1 to ${MAX_TRIAL_DAYS}.` };
  }
  return { days };
}

function redirectUriProblem(uri: string): string | null {
  // Checked on the raw text because the URL parser silently repairs these.
  if (!/^https?:\/\/[^\s\\]+$/.test(uri)) return "must be a full https:// address";
  if (uri.includes("#")) return "cannot contain a # fragment";
  if (uri.includes("*")) return "cannot contain a wildcard";
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return "is not a valid address";
  }
  if (url.username || url.password) return "cannot contain a username or password";
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) return "must use https, except on localhost";
  return null;
}

/**
 * Parses redirect URIs entered one per line. They are kept exactly as typed,
 * not normalised, because the OAuth endpoints compare them exactly.
 */
export function parseRedirectUris(raw: string): { uris: string[] } | { error: string } {
  const lines = raw.split(/\r\n|\r|\n/).map((line) => line.trim());
  const uris = [...new Set(lines.filter(Boolean))];
  if (uris.length === 0) return { error: "At least one redirect URI is required." };
  if (uris.length > MAX_REDIRECT_URIS) return { error: `An app can have at most ${MAX_REDIRECT_URIS} redirect URIs.` };
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem) return { error: `The redirect URI "${uri}" ${problem}.` };
  }
  return { uris };
}
