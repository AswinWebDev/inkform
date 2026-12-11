/**
 * Repeated parts move together. A table drawn with four legs becomes four
 * parts ("Front left leg", "Back right leg", ...); a person who drags one leg's
 * length expects every leg to follow, the way a wingspan slider moves both
 * wings. Parts are siblings when they hang off the same parent and share a name
 * once position words are removed. Their controls with the same key are linked.
 *
 * Used by the browser (instant preview) and the server (presets, any client).
 */

const POSITION_WORDS = new Set([
  "front", "back", "rear", "left", "right", "middle", "mid", "center", "centre", "central",
  "top", "bottom", "upper", "lower", "inner", "outer", "near", "far", "first", "second",
  "third", "fourth", "fifth", "sixth", "other", "side", "port", "starboard", "fore", "aft",
  "one", "two", "three", "four", "five", "six", "a", "b", "c", "d", "l", "r", "fl", "fr", "bl", "br",
]);

export function familyName(name: string): string {
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w && !POSITION_WORDS.has(w) && !/^\d+$/.test(w));
  const last = words.length ? words[words.length - 1]! : "";
  // "legs" and "leg" are one family
  if (last.length > 3 && last.endsWith("s") && !last.endsWith("ss")) words[words.length - 1] = last.slice(0, -1);
  return words.join(" ");
}

interface PartLike {
  id: string;
  name: string;
  on?: string;
}

/** Groups of part ids (two or more) that are copies of one another. */
export function partFamilies(parts: PartLike[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const p of parts) {
    const base = familyName(p.name);
    if (!base) continue;
    const k = `${base}|${p.on ?? ""}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(p.id);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

/** For each parameter id, the ids of the same control on its sibling parts. */
export function paramLinks(parts: PartLike[], paramIds: Iterable<string>): Map<string, string[]> {
  const ids = new Set(paramIds);
  const links = new Map<string, string[]>();
  for (const family of partFamilies(parts)) {
    const byKey = new Map<string, string[]>();
    for (const pid of family) {
      for (const id of ids) {
        if (!id.startsWith(`${pid}__`)) continue;
        const key = id.slice(pid.length + 2);
        // where a part sits is its own; only its shape controls are shared
        if (/^u(x|y|z|rx|ry|rz|s)$/.test(key)) continue;
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key)!.push(id);
      }
    }
    for (const group of byKey.values()) {
      if (group.length < 2) continue;
      for (const id of group) links.set(id, group.filter((x) => x !== id));
    }
  }
  return links;
}

/** Copies each value onto the linked controls of sibling parts. */
export function expandLinked(values: Record<string, number>, links: Map<string, string[]>): Record<string, number> {
  if (!links.size) return values;
  const out = { ...values };
  for (const [id, v] of Object.entries(values)) for (const sib of links.get(id) ?? []) if (!(sib in values)) out[sib] = v;
  return out;
}

/** The part ids that move with the given parts. */
export function withSiblings(parts: PartLike[], ids: string[]): string[] {
  const out = new Set(ids);
  for (const family of partFamilies(parts)) if (family.some((id) => out.has(id))) for (const id of family) out.add(id);
  return [...out];
}
