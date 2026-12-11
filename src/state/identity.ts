/**
 * Telling an edit ("add wheels") from a correction of what was drawn ("it's a fan").
 * Pure, so it is unit-tested (tests/identity.test.ts).
 */
const NOT_A_THING = /^(?:a|an)\s+(?:bit|little|lot|tad|few|couple|lot)\b|\b(?:bigger|smaller|taller|shorter|wider|narrower|thinner|thicker|longer|brighter|darker|colou?r|size|copy|duplicate|mistake|wrong|same)\b/i;

/**
 * What the person says the drawn thing really is ("it's a fan", "this is a ceiling fan",
 * "not a propeller, a fan", "I drew a dog", "make it a lamp"), or null for an ordinary edit.
 */
export function identityOf(text: string): string | null {
  const t = text.trim().replace(/[.!?]+$/, "").replace(/\s+/g, " ");
  const patterns = [
    /^(?:no[,.!]?\s+)?(?:it'?s|its|it is|this is|this'?s|that'?s|thats|that is)\s+(?:actually\s+|really\s+|supposed to be\s+|meant to be\s+|meant as\s+)?((?:a|an|the)\s+.+)$/i,
    /^(?:i drew|i meant|i wanted|i want it to be|it should be|should be|make it|turn it into|change it (?:in)?to)\s+((?:a|an)\s+.+)$/i,
    /^not an?\s+[^,;.]+?[,;.]?\s+(?:it'?s\s+|its\s+|but\s+)?((?:a|an)\s+.+)$/i,
  ];
  for (const re of patterns) {
    const m = re.exec(t);
    const what = m?.[1]?.trim();
    if (what && what.split(" ").length <= 7 && !NOT_A_THING.test(what)) return what;
  }
  return null;
}
