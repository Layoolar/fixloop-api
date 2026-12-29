// PII masking at ingest (Brainstorm §7). Applied to message text before it is stored, so a
// masked value never reaches the database, the AI or the logs.

export interface PiiRules {
  cards: boolean;
  contacts: boolean;
}

/** Luhn checksum: real card numbers pass it, most random digit runs don't. */
export function luhnOk(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

// 13-19 digits, optionally split by single spaces or dashes (4242 4242 4242 4242).
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
// Phone numbers: 9-15 digits written with a leading + or with separators (+44 20 7946 0958, 0803-555-0199).
const PHONE = /(?<![\w@])\+?\(?\d{1,4}\)?(?:[ .-]?\(?\d{2,4}\)?){2,5}(?!\w)/g;

export function maskPii(text: string, rules: PiiRules): string {
  let out = text;
  if (rules.cards) {
    out = out.replace(CARD, (m) => {
      const digits = m.replace(/\D/g, "");
      return digits.length >= 13 && digits.length <= 19 && luhnOk(digits) ? `[card ending ${digits.slice(-4)}]` : m;
    });
  }
  if (rules.contacts) {
    out = out.replace(EMAIL, "[email]");
    out = out.replace(PHONE, (m) => {
      const digits = m.replace(/\D/g, "").length;
      // A bare run of digits is more likely an order or account number than a phone.
      const looksLikePhone = m.startsWith("+") || /[ .()-]/.test(m.trim());
      return looksLikePhone && digits >= 9 && digits <= 15 ? "[phone]" : m;
    });
  }
  return out;
}
