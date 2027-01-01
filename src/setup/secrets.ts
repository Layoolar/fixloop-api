// Save to GitHub from the browser (Easy-Setup-Plan §4.2): the browser seals a value with the
// repo's public key (libsodium sealed box) and we only relay the sealed bytes to GitHub.
// We never see, store or log the value itself.

/** Secrets the setup pages may save, and only these. */
export const SAVABLE_SECRETS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "FIXLOOP_DATABASE_URL",
  // Used once by the db_setup job to make a read-only login, then deleted.
  "FIXLOOP_DB_OWNER_URL",
  "FIXLOOP_PROXY_TOKEN",
  "SENTRY_AUTH_TOKEN",
  "DATADOG_API_KEY",
  "DATADOG_APP_KEY",
  "LOKI_TOKEN",
  "BETTERSTACK_API_TOKEN",
] as const;
export type SavableSecret = (typeof SAVABLE_SECRETS)[number];

/** A sealed box adds a 32-byte public key and a 16-byte tag to the message. */
const SEAL_OVERHEAD = 48;
const MAX_SEALED_BYTES = 48 * 1024;

/**
 * True when the input can only be a sealed box: strict base64 of at least 49 bytes, and not
 * something typed by a person (a key, a token or a database address pasted by mistake).
 */
export function looksSealed(value: string): boolean {
  if (value.length > (MAX_SEALED_BYTES * 4) / 3 + 4) return false;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length <= SEAL_OVERHEAD) return false;
  // (Keys and addresses contain '-', '_', ':' or '.', which base64 doesn't; a random sealed box can start with any letters.)
  // Sealed output is random: printable-ASCII-only bytes are plaintext that was base64 encoded.
  const printable = bytes.every((b) => b >= 0x20 && b < 0x7f);
  return !printable;
}
