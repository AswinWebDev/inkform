/**
 * Repairs the small, recurring mistakes the panel model makes in OpenUI Lang
 * before the program is validated, so no button ends up without an action:
 *
 * - `Chip("Wheels", "Adds landing wheels", @Remix(...))`: the parser keeps the
 *   first two arguments and silently drops the action. The description goes.
 * - `Paint("Colour", Swatch(...), Swatch(...))`: swatches outside the list.
 * - a Chip with no action at all is removed (a button that does nothing).
 * - a Chip that only jumps to another part (`@Select`) is labelled
 *   "Edit <part>", never something that promises a change ("Match middle leg").
 */

interface Call {
  start: number;
  open: number;
  end: number;
  args: string[];
}

/** Arguments of the call whose "(" is at `open`; strings, brackets and nesting aware. */
function scanCall(src: string, open: number): { args: string[]; end: number } | null {
  const args: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = open; i < src.length; i++) {
    const c = src[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      cur += src.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      if (depth === 1) continue;
    } else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) {
        if (cur.trim()) args.push(cur.trim());
        return { args, end: i };
      }
    } else if (c === "," && depth === 1) {
      args.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  return null;
}

function findCalls(src: string, name: string): Call[] {
  const out: Call[] = [];
  const re = new RegExp(`\\b${name}\\s*\\(`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    // skip matches inside strings: count quotes before the match on this line
    const line = src.slice(src.lastIndexOf("\n", m.index) + 1, m.index);
    if ((line.match(/(?<!\\)"/g)?.length ?? 0) % 2 === 1) continue;
    const open = m.index + m[0].length - 1;
    const call = scanCall(src, open);
    if (call) out.push({ start: m.index, open, end: call.end, args: call.args });
  }
  return out;
}

/** Applies replacements from the end so earlier offsets stay valid. */
function replaceAll(src: string, edits: { start: number; end: number; text: string }[]): string {
  let out = src;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end + 1);
  return out;
}

const isString = (a: string) => a.startsWith('"');
const isAction = (a: string) => a.startsWith("@");

const PAIRS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/**
 * The model often forgets a closing bracket, e.g. `Chip("x", @Remix("…")])`.
 * Inserts the missing closers where a different closer appears, and at the end
 * of the statement. Strings are left alone.
 */
export function balanceLine(line: string): string {
  const stack: string[] = [];
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < line.length && line[j] !== '"') j += line[j] === "\\" ? 2 : 1;
      out += line.slice(i, j + 1);
      i = j;
      continue;
    }
    if (PAIRS[c]) stack.push(PAIRS[c]!);
    else if (c === ")" || c === "]" || c === "}") {
      if (!stack.includes(c)) continue; // a stray closer: drop it
      while (stack.length && stack[stack.length - 1] !== c) out += stack.pop();
      stack.pop();
    }
    out += c;
  }
  while (stack.length) out += stack.pop();
  return out;
}

export function repairPanel(program: string, partNames: Map<string, string>): string {
  let src = program
    .split("\n")
    .map((l) => (/^\s*[A-Za-z_]\w*\s*=/.test(l) ? balanceLine(l) : l))
    .join("\n");

  // 1. Chips: keep (label, action); relabel @Select; mark dead chips
  const dead: { start: number; end: number }[] = [];
  const chipEdits: { start: number; end: number; text: string }[] = [];
  for (const call of findCalls(src, "Chip")) {
    const label = call.args.find(isString);
    const action = call.args.find(isAction);
    if (!action) {
      dead.push({ start: call.start, end: call.end });
      continue;
    }
    let text = `Chip(${label ?? '"Try it"'}, ${action})`;
    const sel = action.match(/^@Select\(\s*(?:\{\s*part\s*:\s*)?"([^"]+)"/);
    if (sel) {
      const name = partNames.get(sel[1]!);
      text = `Chip(${JSON.stringify(`Edit ${(name ?? sel[1]!.replace(/_/g, " ")).toLowerCase()}`)}, ${action})`;
    }
    if (text !== src.slice(call.start, call.end + 1)) chipEdits.push({ start: call.start, end: call.end, text });
  }
  // dead chips: remove the call (and a neighbouring comma) where it sits in a list,
  // or the whole statement when it was written as `x = Chip("…")`
  const deadIds = new Set<string>();
  for (const d of dead) {
    const lineStart = src.lastIndexOf("\n", d.start) + 1;
    const stmt = src.slice(lineStart, d.start).match(/^\s*([A-Za-z_]\w*)\s*=\s*$/);
    if (stmt) deadIds.add(stmt[1]!);
  }
  src = replaceAll(src, chipEdits.filter((e) => !dead.some((d) => d.start === e.start)));
  // remove inline dead chips (re-scan: offsets changed)
  for (let guard = 0; guard < 20; guard++) {
    const next = findCalls(src, "Chip").find((c) => !c.args.some(isAction));
    if (!next) break;
    const lineStart = src.lastIndexOf("\n", next.start) + 1;
    if (/^\s*[A-Za-z_]\w*\s*=\s*$/.test(src.slice(lineStart, next.start))) {
      const lineEnd = src.indexOf("\n", next.end);
      src = src.slice(0, lineStart) + src.slice(lineEnd === -1 ? src.length : lineEnd + 1);
      continue;
    }
    let s = next.start;
    let e = next.end + 1;
    const after = src.slice(e).match(/^\s*,/);
    if (after) e += after[0].length;
    else {
      const before = src.slice(0, s).match(/,\s*$/);
      if (before) s -= before[0].length;
    }
    src = src.slice(0, s) + src.slice(e);
  }
  // references to removed chip statements
  for (const id of deadIds) {
    src = src.replace(new RegExp(`\\s*,\\s*\\b${id}\\b(?!\\s*=)`, "g"), "").replace(new RegExp(`\\b${id}\\b\\s*,\\s*`, "g"), "").replace(new RegExp(`\\[\\s*\\b${id}\\b\\s*\\]`, "g"), "[]");
  }

  // 2. Paint("label", Swatch(...), Swatch(...)) -> Paint("label", [Swatch(...), ...])
  const paintEdits: { start: number; end: number; text: string }[] = [];
  for (const call of findCalls(src, "Paint")) {
    if (call.args.length > 2 && call.args.slice(1).every((a) => a.startsWith("Swatch"))) {
      paintEdits.push({ start: call.start, end: call.end, text: `Paint(${call.args[0]}, [${call.args.slice(1).join(", ")}])` });
    }
  }
  src = replaceAll(src, paintEdits);
  return src;
}
