import { randomToken, hmacSha256Hex, safeEqual, sha256 } from "../lib/crypto.js";

// Signed calls between Chattaloop and a shop's plugin (WooCommerce-Plan §4.2). Every call carries
// an HMAC (a fingerprint made with the shop's secret) over the direction, time, a one-time number,
// the method, the path and the body, so a call can't be changed, replayed, or sent back to its sender.
// The plugin has the same code in PHP (includes/class-chattaloop-signer.php); both test the same example.

export const SIGNATURE_WINDOW_S = 300;
export const HEADER = {
  shop: "x-chattaloop-shop",
  timestamp: "x-chattaloop-timestamp",
  nonce: "x-chattaloop-nonce",
  signature: "x-chattaloop-signature",
} as const;

export type Direction = "shop-to-api" | "api-to-shop";

export interface SignedParts {
  direction: Direction;
  timestamp: string;
  nonce: string;
  method: string;
  path: string;
  body: string | Buffer;
}

export function signature(secret: string, p: SignedParts): string {
  const bodyHash = typeof p.body === "string" ? sha256(p.body) : sha256(p.body.toString("utf8"));
  return `v1=${hmacSha256Hex(secret, ["v1", p.direction, p.timestamp, p.nonce, p.method.toUpperCase(), p.path, bodyHash].join("\n"))}`;
}

export function signedHeaders(secret: string, shopId: string, p: Pick<SignedParts, "direction" | "method" | "path" | "body">, now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000));
  const nonce = randomToken(18);
  return {
    nonce,
    headers: {
      [HEADER.shop]: shopId,
      [HEADER.timestamp]: timestamp,
      [HEADER.nonce]: nonce,
      [HEADER.signature]: signature(secret, { ...p, timestamp, nonce }),
    },
  };
}

/** Checks the time window and the signature. The caller must also refuse a nonce it has seen. */
export function signatureValid(secret: string, p: SignedParts, given: string, now = Date.now()): boolean {
  if (!/^\d{9,11}$/.test(p.timestamp) || !/^[A-Za-z0-9_-]{16,64}$/.test(p.nonce)) return false;
  if (Math.abs(now / 1000 - Number(p.timestamp)) > SIGNATURE_WINDOW_S) return false;
  return safeEqual(given, signature(secret, p));
}

/** What the shop answers a check with, to prove it holds the secret (not just that it replies). */
export const pingProof = (secret: string, nonce: string) => hmacSha256Hex(secret, `proof\n${nonce}`);
