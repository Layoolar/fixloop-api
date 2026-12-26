import { BUG, INCIDENT, MONEY } from "./basic.js";

// Group chats are mostly chatter. A new issue is only opened for a message that looks like a
// support request; follow-ups are attached by reply or by the same sender (see ingest).

const CHATTER = /^(hi|hello|hey|hiya|thanks|thank you|thx|ty|ok|okay|noted|sure|great|cool|nice|perfect|alright|good (morning|afternoon|evening|night)|gm|gn|lol|yes|yeah|no|nope|done|welcome)\b[\s!.,?]*([a-z]+[\s!.,]*)?$/i;
const EMOJI_ONLY = /^[\p{Extended_Pictographic}\s\uFE0F\u200D]+$/u;

const SIGNALS = [
  BUG,
  INCIDENT,
  MONEY,
  /\b(help|issue|problem|stuck|pending|unable|can'?t|cannot|urgent|asap|declined|missing|delay(ed)?|still waiting|where is|not (received|reflecting|showing|going through|updated|loading|working))\b/i,
  /\b(how (do|can|should) (i|we)|why (is|does|did|are))\b/i,
  /#?\b\d{4,}\b/, // order, transaction or ticket numbers
  /\b[A-Z]{2,}[-_]?\d{3,}\b/, // references like TRK-1042
  /[$₦€£]\s?\d/,
];

export function looksLikeIssue(text: string): boolean {
  const t = text.trim();
  if (t.length < 8 || CHATTER.test(t) || EMOJI_ONLY.test(t)) return false;
  if (SIGNALS.some((r) => r.test(t))) return true;
  return t.endsWith("?") && t.length >= 15;
}

/** A bare bot command such as /start or /help@my_bot. */
export function isBotCommand(text: string): boolean {
  return /^\/[a-z_]+(@\w+)?(\s|$)/i.test(text.trim()) && text.trim().split(/\s+/).length <= 2;
}
