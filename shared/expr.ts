/**
 * Tiny, safe arithmetic expression evaluator for plan numbers such as
 * "0.25 + 0.5 * wingspan". No property access, no calls except a fixed
 * whitelist of math functions. Angles for sin/cos/tan are in degrees.
 */

type Node =
  | { k: "num"; v: number }
  | { k: "id"; name: string }
  | { k: "neg"; a: Node }
  | { k: "bin"; op: "+" | "-" | "*" | "/" | "^"; a: Node; b: Node }
  | { k: "call"; fn: string; args: Node[] };

const FUNCTIONS: Record<string, (...a: number[]) => number> = {
  min: (...a) => Math.min(...a),
  max: (...a) => Math.max(...a),
  abs: (a) => Math.abs(a),
  sqrt: (a) => Math.sqrt(Math.max(a, 0)),
  sin: (a) => Math.sin((a * Math.PI) / 180),
  cos: (a) => Math.cos((a * Math.PI) / 180),
  tan: (a) => Math.tan((a * Math.PI) / 180),
  round: (a) => Math.round(a),
  floor: (a) => Math.floor(a),
  ceil: (a) => Math.ceil(a),
  clamp: (x, lo, hi) => Math.min(Math.max(x, lo), hi),
  lerp: (a, b, t) => a + (b - a) * t,
};

const CONSTANTS: Record<string, number> = { pi: Math.PI };

export class ExprError extends Error {}

function tokenize(src: string): string[] {
  const tokens: string[] = [];
  const re = /\s*(?:(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(\*\*|[-+*/^(),]))/gy;
  let m: RegExpExecArray | null;
  let last = 0;
  while ((m = re.exec(src)) !== null) {
    if (m[0].length === 0) break;
    tokens.push(m[1] ?? m[2] ?? m[3]!);
    last = re.lastIndex;
  }
  if (src.slice(last).trim().length > 0) {
    throw new ExprError(`unexpected "${src.slice(last).trim().slice(0, 12)}"`);
  }
  return tokens;
}

function parse(src: string): Node {
  if (src.length > 400) throw new ExprError("expression too long");
  const t = tokenize(src);
  let i = 0;
  const peek = () => t[i];
  const take = () => t[i++];

  function primary(): Node {
    const tok = take();
    if (tok === undefined) throw new ExprError("unexpected end");
    if (tok === "(") {
      const n = additive();
      if (take() !== ")") throw new ExprError("missing )");
      return n;
    }
    if (tok === "-") return { k: "neg", a: power() };
    if (tok === "+") return power();
    if (/^[\d.]/.test(tok)) return { k: "num", v: Number(tok) };
    if (/^[A-Za-z_]/.test(tok)) {
      if (peek() === "(") {
        take();
        const fn = tok.toLowerCase();
        if (!(fn in FUNCTIONS)) throw new ExprError(`unknown function ${tok}`);
        const args: Node[] = [];
        if (peek() !== ")") {
          args.push(additive());
          while (peek() === ",") {
            take();
            args.push(additive());
          }
        }
        if (take() !== ")") throw new ExprError("missing ) after arguments");
        return { k: "call", fn, args };
      }
      return { k: "id", name: tok };
    }
    throw new ExprError(`unexpected "${tok}"`);
  }
  function power(): Node {
    const base = primary();
    if (peek() === "^" || peek() === "**") {
      take();
      return { k: "bin", op: "^", a: base, b: power() };
    }
    return base;
  }
  function multiplicative(): Node {
    let n = power();
    while (peek() === "*" || peek() === "/") {
      const op = take() as "*" | "/";
      n = { k: "bin", op, a: n, b: power() };
    }
    return n;
  }
  function additive(): Node {
    let n = multiplicative();
    while (peek() === "+" || peek() === "-") {
      const op = take() as "+" | "-";
      n = { k: "bin", op, a: n, b: multiplicative() };
    }
    return n;
  }
  const n = additive();
  if (i < t.length) throw new ExprError(`unexpected "${t[i]}"`);
  return n;
}

function evalNode(n: Node, vars: Record<string, number>): number {
  switch (n.k) {
    case "num":
      return n.v;
    case "id": {
      if (n.name in vars) return vars[n.name]!;
      const c = CONSTANTS[n.name.toLowerCase()];
      if (c !== undefined) return c;
      throw new ExprError(`unknown name ${n.name}`);
    }
    case "neg":
      return -evalNode(n.a, vars);
    case "bin": {
      const a = evalNode(n.a, vars);
      const b = evalNode(n.b, vars);
      switch (n.op) {
        case "+":
          return a + b;
        case "-":
          return a - b;
        case "*":
          return a * b;
        case "/":
          return b === 0 ? 0 : a / b;
        case "^":
          return Math.pow(a, b);
      }
      break;
    }
    case "call":
      return FUNCTIONS[n.fn]!(...n.args.map((x) => evalNode(x, vars)));
  }
  throw new ExprError("bad node");
}

function collect(n: Node, out: Set<string>) {
  switch (n.k) {
    case "id":
      if (!(n.name.toLowerCase() in CONSTANTS)) out.add(n.name);
      return;
    case "neg":
      collect(n.a, out);
      return;
    case "bin":
      collect(n.a, out);
      collect(n.b, out);
      return;
    case "call":
      n.args.forEach((a) => collect(a, out));
      return;
  }
}

const cache = new Map<string, Node>();

function compiled(src: string): Node {
  let n = cache.get(src);
  if (!n) {
    n = parse(src);
    if (cache.size > 5000) cache.clear();
    cache.set(src, n);
  }
  return n;
}

/** Evaluates a plan number: a literal number or an expression string. */
export function evaluate(value: unknown, vars: Record<string, number>): number {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "string") throw new ExprError("not a number");
  const trimmed = value.trim();
  if (trimmed === "") throw new ExprError("empty expression");
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum)) return asNum;
  const v = evalNode(compiled(trimmed), vars);
  if (!Number.isFinite(v)) throw new ExprError("result is not finite");
  return v;
}

/** Names referenced by a plan number (empty for literals). */
export function referencedNames(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (trimmed === "" || Number.isFinite(Number(trimmed))) return [];
  try {
    const out = new Set<string>();
    collect(compiled(trimmed), out);
    return [...out];
  } catch {
    return [];
  }
}
