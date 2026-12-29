// Word and identifier helpers for comparing reports (duplicates, knowledge matching).

const STOP = new Set(
  "the and for are but not you your our with this that have has had was were been from they them their what when where which while there here into onto out about after before again just like also very can cant cannot could would should will wont dont does did doing done get got still please help thanks thank hello team issue problem working work works".split(
    " ",
  ),
);

/** Words worth comparing: lowercase, 3+ letters, common words dropped. */
export function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)),
  );
}

/** Order, transaction and ticket numbers (1042, TRK-1042). Years like 2026 are left out. */
export function identifiers(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b[A-Z]{2,}[-_]?\d{3,}\b/g)) out.add(m[0].replace(/[-_]/, "").toUpperCase());
  for (const m of text.matchAll(/(?<![\d.,])\d{4,}(?![\d.,])/g)) if (!/^(19|20)\d{2}$/.test(m[0])) out.add(m[0]);
  return out;
}
