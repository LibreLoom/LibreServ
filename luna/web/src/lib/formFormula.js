/**
 * Formula language for computed variables, conditions, text blocks and payment amounts.
 *
 * A hand-written tokenizer feeds a recursive-descent parser. Nothing here uses eval or Function.
 * The Rust mirror in lunad reads formFormula.vectors.json, so both sides must agree on every case there.
 *
 * Grammar, lowest precedence first:
 *   ||  ->  &&  ->  < <= > >= == !=  ->  + -  ->  * / %  ->  unary - !  ->  numbers, strings, true/false,
 *   {q_...} and {v_...} references, (parentheses) and function calls.
 */

/** @typedef {{ type: string, [key: string]: any }} FormulaNode */
/** @typedef {{ kind: string, value: any, pos: number }} Token */
/** @typedef {{ answers?: Record<string, unknown>, variables?: Record<string, unknown>, today?: string }} FormulaContext */
/** @typedef {{ id: string, name?: string, expression: string }} FormulaVariable */

const REF_PATTERN = /^[qv]_[A-Za-z0-9_-]+$/;
const NUMBER_PATTERN = /\d+(?:\.\d+)?|\.\d+/y;
const WORD_PATTERN = /[A-Za-z_][A-Za-z0-9_]*/y;
const NUMERIC_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const TWO_CHAR_OPS = ["<=", ">=", "==", "!=", "&&", "||"];
const ONE_CHAR_OPS = "<>+-*/%!(),";

/** Argument counts checked at parse time, so evaluation never sees a bad call. */
const FUNCTIONS = {
  sum: { min: 1, max: Infinity },
  min: { min: 1, max: Infinity },
  max: { min: 1, max: Infinity },
  round: { min: 1, max: 2 },
  floor: { min: 1, max: 1 },
  ceil: { min: 1, max: 1 },
  abs: { min: 1, max: 1 },
  if: { min: 3, max: 3 },
  concat: { min: 0, max: Infinity },
  len: { min: 1, max: 1 },
  number: { min: 1, max: 1 },
  text: { min: 1, max: 1 },
  today: { min: 0, max: 0 },
};

class FormulaError extends Error {}

/** @param {string} message @returns {never} */
function fail(message) {
  throw new FormulaError(message);
}

/** Positions are 1-based, counted in characters from the start of the formula. */
/** @param {number} pos */
const at = (pos) => `near position ${pos}`;

/** @param {Record<string, any>} obj @param {string} key */
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** @param {number} n */
const finiteOrZero = (n) => (Number.isFinite(n) ? n + 0 : 0);

/**
 * Returns the matched text when `pattern` (sticky) matches exactly at `index`, otherwise null.
 * @param {RegExp} pattern @param {string} src @param {number} index
 */
function matchAt(pattern, src, index) {
  pattern.lastIndex = index;
  const match = pattern.exec(src);
  return match ? match[0] : null;
}

/** @param {string} src @returns {Token[]} */
function tokenize(src) {
  /** @type {Token[]} */
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const pos = i + 1;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let out = "";
      for (;;) {
        if (j >= src.length) fail(`Check the quotes ${at(pos)}.`);
        const ch = src[j];
        if (ch === '"') break;
        if (ch === "\\") {
          const next = src[j + 1];
          if (next !== '"' && next !== "\\") fail(`Check the backslash ${at(j + 1)}.`);
          out += next;
          j += 2;
          continue;
        }
        out += ch;
        j += 1;
      }
      tokens.push({ kind: "str", value: out, pos });
      i = j + 1;
      continue;
    }
    const numText = matchAt(NUMBER_PATTERN, src, i);
    if (numText !== null) {
      tokens.push({ kind: "num", value: Number(numText), pos });
      i += numText.length;
      continue;
    }
    if (c === "{") {
      const end = src.indexOf("}", i);
      if (end === -1) fail(`Check the braces ${at(pos)}.`);
      const name = src.slice(i + 1, end);
      if (!REF_PATTERN.test(name)) fail(`Check the reference {${name}} ${at(pos)}.`);
      tokens.push({ kind: "ref", value: name, pos });
      i = end + 1;
      continue;
    }
    const word = matchAt(WORD_PATTERN, src, i);
    if (word !== null) {
      const lower = word.toLowerCase();
      if (lower === "true" || lower === "false") {
        tokens.push({ kind: "bool", value: lower === "true", pos });
      } else {
        tokens.push({ kind: "word", value: word, pos });
      }
      i += word.length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO_CHAR_OPS.includes(two)) {
      tokens.push({ kind: "op", value: two, pos });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.includes(c)) {
      tokens.push({ kind: "op", value: c, pos });
      i += 1;
      continue;
    }
    fail(`Check the symbol "${c}" ${at(pos)}.`);
  }
  return tokens;
}

/**
 * @param {string} name @param {{ min: number, max: number }} spec @param {number} pos
 */
function arityMessage(name, spec, pos) {
  if (spec.max === 0) return `${name} takes no values ${at(pos)}.`;
  if (spec.min === spec.max) {
    return `${name} takes ${spec.min} ${spec.min === 1 ? "value" : "values"} ${at(pos)}.`;
  }
  if (spec.max === Infinity) {
    return `${name} needs at least ${spec.min} ${spec.min === 1 ? "value" : "values"} ${at(pos)}.`;
  }
  return `${name} takes ${spec.min} or ${spec.max} values ${at(pos)}.`;
}

/**
 * Parses the token list into an AST. Throws FormulaError on the first problem.
 * @param {Token[]} tokens
 * @returns {{ ast: FormulaNode, refs: string[] }}
 */
function parseTokens(tokens) {
  if (tokens.length === 0) fail("Write a formula first.");
  let index = 0;
  /** @type {string[]} */
  const refs = [];
  const peek = () => tokens[index];
  /** @param {Token | undefined} tok @param {string[]} values */
  const isOp = (tok, values) => tok !== undefined && tok.kind === "op" && values.includes(tok.value);

  /**
   * One left-associative level of binary operators.
   * @param {string[]} ops @param {() => FormulaNode} parseOperand
   */
  function parseBinary(ops, parseOperand) {
    let left = parseOperand();
    while (isOp(peek(), ops)) {
      const op = tokens[index].value;
      index += 1;
      const right = parseOperand();
      left = { type: "binary", op, left, right };
    }
    return left;
  }

  const parseOr = () => parseBinary(["||"], parseAnd);
  const parseAnd = () => parseBinary(["&&"], parseCompare);
  const parseCompare = () => parseBinary(["==", "!=", "<", "<=", ">", ">="], parseAdditive);
  const parseAdditive = () => parseBinary(["+", "-"], parseMultiplicative);
  const parseMultiplicative = () => parseBinary(["*", "/", "%"], parseUnary);

  /** @returns {FormulaNode} */
  function parseUnary() {
    const tok = peek();
    if (isOp(tok, ["-", "!"])) {
      index += 1;
      return { type: "unary", op: tok.value, arg: parseUnary() };
    }
    return parsePrimary();
  }

  /** @returns {FormulaNode} */
  function parsePrimary() {
    const tok = peek();
    if (tok === undefined) fail("The formula ends too early.");
    index += 1;
    switch (tok.kind) {
      case "num":
        return { type: "num", value: tok.value };
      case "str":
        return { type: "str", value: tok.value };
      case "bool":
        return { type: "bool", value: tok.value };
      case "ref":
        if (!refs.includes(tok.value)) refs.push(tok.value);
        return { type: "ref", id: tok.value };
      case "word":
        return parseCall(tok);
      default:
        break;
    }
    if (isOp(tok, ["("])) {
      const inner = parseOr();
      if (!isOp(peek(), [")"])) fail(`Check the brackets ${at(tok.pos)}.`);
      index += 1;
      return inner;
    }
    if (isOp(tok, [")"])) fail(`Check the brackets ${at(tok.pos)}.`);
    fail(`Check the "${tok.value}" ${at(tok.pos)}.`);
  }

  /** @param {Token} tok @returns {FormulaNode} */
  function parseCall(tok) {
    if (!isOp(peek(), ["("])) fail(`Check the word "${tok.value}" ${at(tok.pos)}.`);
    const name = tok.value.toLowerCase();
    if (!hasOwn(FUNCTIONS, name)) fail(`Unknown function "${tok.value}" ${at(tok.pos)}.`);
    const open = tokens[index];
    index += 1;
    /** @type {FormulaNode[]} */
    const args = [];
    if (isOp(peek(), [")"])) {
      index += 1;
    } else {
      for (;;) {
        args.push(parseOr());
        if (isOp(peek(), [","])) {
          index += 1;
          continue;
        }
        if (isOp(peek(), [")"])) {
          index += 1;
          break;
        }
        fail(`Check the brackets ${at(open.pos)}.`);
      }
    }
    const spec = FUNCTIONS[name];
    if (args.length < spec.min || args.length > spec.max) {
      fail(arityMessage(name, spec, tok.pos));
    }
    return { type: "call", name, args };
  }

  const ast = parseOr();
  const rest = peek();
  if (rest !== undefined) {
    if (isOp(rest, [")"])) fail(`Check the brackets ${at(rest.pos)}.`);
    fail(`Check the "${rest.value}" ${at(rest.pos)}.`);
  }
  return { ast, refs };
}

/** Parsed formulas are pure, so the same source string can share one AST. Bounded so a long session cannot grow without limit. */
const PARSE_CACHE_LIMIT = 500;
/** @type {Map<string, ReturnType<typeof parseFormula>>} */
const parseCache = new Map();

/**
 * Checks a formula without running it. Errors come back as plain sentences, never as exceptions.
 * @param {string} src
 * @returns {{ ok: true, ast: FormulaNode, refs: string[] } | { ok: false, error: string }}
 */
export function parseFormula(src) {
  if (typeof src === "string") {
    const cached = parseCache.get(src);
    if (cached) return cached;
  }
  /** @type {{ ok: true, ast: FormulaNode, refs: string[] } | { ok: false, error: string }} */
  let result;
  try {
    if (typeof src !== "string") fail("Write a formula first.");
    const { ast, refs } = parseTokens(tokenize(src));
    result = { ok: true, ast, refs };
  } catch (err) {
    result = err instanceof FormulaError
      ? { ok: false, error: err.message }
      : { ok: false, error: "Check the formula." };
  }
  if (typeof src === "string") {
    if (parseCache.size >= PARSE_CACHE_LIMIT) parseCache.clear();
    parseCache.set(src, result);
  }
  return result;
}

/** Numeric context: unanswered, text that is not a number, and lists all count as 0. */
/** @param {unknown} v @returns {number} */
function toNumber(v) {
  if (typeof v === "number") return finiteOrZero(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") {
    const t = v.trim();
    const n = Number(t);
    return NUMERIC_TEXT.test(t) && Number.isFinite(n) ? n + 0 : 0;
  }
  return 0;
}

/** String context: unanswered is blank. */
/** @param {unknown} v @returns {string} */
function toText(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (Array.isArray(v)) return v.map(toText).join(", ");
  return "";
}

/** @param {unknown} v @returns {boolean} */
function toBool(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v);
  if (typeof v === "string") return v !== "";
  if (Array.isArray(v)) return v.length > 0;
  return false;
}

/** @param {string} text */
const isNumericText = (text) => NUMERIC_TEXT.test(text.trim());

/** @param {unknown} a @param {unknown} b */
function looseEquals(a, b) {
  if (typeof a === "boolean" || typeof b === "boolean") return toBool(a) === toBool(b);
  if (typeof a === "number" || typeof b === "number") {
    const other = typeof a === "number" ? b : a;
    // Text that is not a number can never equal a number; blank text counts as 0.
    if (typeof other === "string" && other.trim() !== "" && !isNumericText(other)) return false;
    return toNumber(a) === toNumber(b);
  }
  return toText(a) === toText(b);
}

/** @param {string} op @param {unknown} a @param {unknown} b */
function ordered(op, a, b) {
  const bothText = typeof a === "string" && typeof b === "string";
  const x = bothText ? a : toNumber(a);
  const y = bothText ? b : toNumber(b);
  switch (op) {
    case "<":
      return x < y;
    case "<=":
      return x <= y;
    case ">":
      return x > y;
    case ">=":
      return x >= y;
    default:
      return false;
  }
}

/** Shifts a number by a power of ten without float drift, e.g. 1.005 * 100 is exactly 100.5. */
/** @param {number} n @param {number} places */
function shiftDecimal(n, places) {
  const [mantissa, exponent = "0"] = String(n).split("e");
  return Number(`${mantissa}e${Number(exponent) + places}`);
}

/** Rounds half away from zero. */
/** @param {number} x @param {number} digits */
function roundHalfAway(x, digits) {
  const sign = x < 0 ? -1 : 1;
  const rounded = Math.round(shiftDecimal(Math.abs(x), digits));
  return finiteOrZero(sign * shiftDecimal(rounded, -digits));
}

/** Numbers inside lists count one by one; anything else counts as one number. */
/** @param {unknown[]} args */
function flattenNumbers(args) {
  /** @type {number[]} */
  const out = [];
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (const item of arg) out.push(toNumber(item));
    } else {
      out.push(toNumber(arg));
    }
  }
  return out;
}

/**
 * @param {string} name @param {unknown[]} args @param {{ answers: Record<string, unknown>, variables: Record<string, unknown>, today: string }} ctx
 */
function callFunction(name, args, ctx) {
  switch (name) {
    case "sum":
      return finiteOrZero(flattenNumbers(args).reduce((total, n) => total + n, 0));
    case "min": {
      const numbers = flattenNumbers(args);
      return numbers.length ? Math.min(...numbers) : 0;
    }
    case "max": {
      const numbers = flattenNumbers(args);
      return numbers.length ? Math.max(...numbers) : 0;
    }
    case "round":
      return roundHalfAway(toNumber(args[0]), args.length > 1 ? Math.trunc(toNumber(args[1])) : 0);
    case "floor":
      return finiteOrZero(Math.floor(toNumber(args[0])));
    case "ceil":
      return finiteOrZero(Math.ceil(toNumber(args[0])));
    case "abs":
      return finiteOrZero(Math.abs(toNumber(args[0])));
    case "if":
      return toBool(args[0]) ? args[1] : args[2];
    case "concat":
      return args.map((arg) => toText(arg)).join("");
    case "len": {
      const value = args[0];
      if (Array.isArray(value)) return value.length;
      return toText(value).length;
    }
    case "number":
      return toNumber(args[0]);
    case "text":
      return toText(args[0]);
    case "today":
      return ctx.today;
    default:
      return 0;
  }
}

/**
 * @param {FormulaNode} node @param {{ answers: Record<string, unknown>, variables: Record<string, unknown>, today: string }} ctx
 * @returns {unknown}
 */
function evalNode(node, ctx) {
  switch (node.type) {
    case "num":
    case "str":
    case "bool":
      return node.value;
    case "ref": {
      const id = /** @type {string} */ (node.id);
      const bucket = id.startsWith("q_") ? ctx.answers : ctx.variables;
      return hasOwn(bucket, id) ? bucket[id] : undefined;
    }
    case "unary": {
      const value = evalNode(node.arg, ctx);
      return node.op === "!" ? !toBool(value) : finiteOrZero(-toNumber(value));
    }
    case "binary":
      return evalBinary(node, ctx);
    case "call": {
      const args = node.args.map((arg) => evalNode(arg, ctx));
      return callFunction(node.name, args, ctx);
    }
    default:
      return 0;
  }
}

/** @param {FormulaNode} node @param {{ answers: Record<string, unknown>, variables: Record<string, unknown>, today: string }} ctx */
function evalBinary(node, ctx) {
  if (node.op === "&&") return toBool(evalNode(node.left, ctx)) && toBool(evalNode(node.right, ctx));
  if (node.op === "||") return toBool(evalNode(node.left, ctx)) || toBool(evalNode(node.right, ctx));
  const a = evalNode(node.left, ctx);
  const b = evalNode(node.right, ctx);
  switch (node.op) {
    case "+":
      return finiteOrZero(toNumber(a) + toNumber(b));
    case "-":
      return finiteOrZero(toNumber(a) - toNumber(b));
    case "*":
      return finiteOrZero(toNumber(a) * toNumber(b));
    case "/": {
      const divisor = toNumber(b);
      return divisor === 0 ? 0 : finiteOrZero(toNumber(a) / divisor);
    }
    case "%": {
      const divisor = toNumber(b);
      return divisor === 0 ? 0 : finiteOrZero(toNumber(a) % divisor);
    }
    case "==":
      return looseEquals(a, b);
    case "!=":
      return !looseEquals(a, b);
    default:
      return ordered(node.op, a, b);
  }
}

/**
 * Runs a parsed formula. Never throws: anything unexpected comes back as 0.
 * A list result is returned as its joined text.
 * @param {FormulaNode} ast
 * @param {FormulaContext} context
 * @returns {number | string | boolean}
 */
export function evaluateFormula(ast, context) {
  const ctx = {
    answers: context?.answers ?? {},
    variables: context?.variables ?? {},
    today: context?.today ?? "",
  };
  try {
    const value = evalNode(ast, ctx);
    if (typeof value === "number") return finiteOrZero(value);
    if (typeof value === "string" || typeof value === "boolean") return value;
    if (Array.isArray(value)) return toText(value);
    return 0;
  } catch {
    return 0;
  }
}

/**
 * The variables a formula reads, limited to the variables that exist.
 * @param {string} expression @param {Set<string>} knownIds
 * @returns {string[]}
 */
function dependenciesOf(expression, knownIds) {
  const parsed = parseFormula(expression);
  if (!parsed.ok) return [];
  return parsed.refs.filter((id) => id.startsWith("v_") && knownIds.has(id));
}

/**
 * Whether `target` can be reached again by following dependencies from `from`.
 * @param {Map<string, string[]>} graph @param {string} from @param {string} target
 */
function reaches(graph, from, target) {
  const seen = new Set();
  const stack = [...(graph.get(from) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(graph.get(id) ?? []));
  }
  return false;
}

/**
 * Lists every variable that sits in a cycle (directly or through others), in input order.
 * @param {FormulaVariable[]} variables
 * @returns {string[] | null}
 */
export function findCycle(variables) {
  const ids = new Set(variables.map((v) => v.id));
  /** @type {Map<string, string[]>} */
  const graph = new Map();
  for (const v of variables) graph.set(v.id, dependenciesOf(v.expression, ids));
  const inCycle = [...new Set(variables.map((v) => v.id))].filter((id) => reaches(graph, id, id));
  return inCycle.length > 0 ? inCycle : null;
}

/**
 * Evaluates every variable in dependency order. Members of a cycle come back as 0, and so does
 * anything that cannot be parsed.
 * @param {FormulaVariable[]} variables
 * @param {Record<string, unknown>} answers
 * @param {string} today
 * @returns {Record<string, number | string | boolean>}
 */
export function evaluateVariables(variables, answers, today) {
  if (!Array.isArray(variables) || variables.length === 0) return {};
  const ids = new Set(variables.map((v) => v.id));
  // Parse each expression once: dependencies, cycle detection and evaluation all read this.
  /** @type {Map<string, ReturnType<typeof parseFormula>>} */
  const parsed = new Map();
  /** @type {Map<string, string[]>} */
  const deps = new Map();
  /** @type {Map<string, string[]>} */
  const graph = new Map();
  let hasDeps = false;
  for (const v of variables) {
    const result = parseFormula(v.expression ?? "");
    parsed.set(v.id, result);
    const refs = result.ok
      ? result.refs.filter((id) => id.startsWith("v_") && ids.has(id))
      : [];
    deps.set(v.id, refs);
    graph.set(v.id, refs);
    if (refs.length > 0) hasDeps = true;
  }
  /** @type {Set<string>} */
  const cyclic = new Set();
  if (hasDeps) {
    for (const id of ids) {
      if ((graph.get(id)?.length ?? 0) > 0 && reaches(graph, id, id)) cyclic.add(id);
    }
  }
  /** @type {Record<string, number | string | boolean>} */
  const result = {};
  for (const id of cyclic) result[id] = 0;
  const visiting = new Set();

  /** @param {string} id */
  const visit = (id) => {
    if (hasOwn(result, id) || visiting.has(id)) return;
    visiting.add(id);
    for (const dep of deps.get(id) ?? []) visit(dep);
    const parsedFormula = parsed.get(id);
    result[id] = parsedFormula?.ok
      ? evaluateFormula(parsedFormula.ast, { answers, variables: result, today })
      : 0;
    visiting.delete(id);
  };
  for (const v of variables) visit(v.id);
  return result;
}

/** Display form for text blocks: numbers get up to two decimals. */
/** @param {unknown} v @returns {string} */
function formatDisplay(v) {
  if (typeof v === "number") return Number.isFinite(v) ? String(Number(v.toFixed(2))) : "";
  if (typeof v === "string" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(formatDisplay).join(", ");
  return "";
}

/**
 * Replaces each {{name}} with that field's value. Names that do not match a question or variable stay as written.
 * @param {string} text
 * @param {Record<string, unknown>} values keyed by id
 * @param {Record<string, string>} nameToId
 * @returns {string}
 */
export function interpolate(text, values, nameToId) {
  const source = text == null ? "" : typeof text === "string" ? text : String(text);
  if (!source.includes("{{")) return source;
  const valueById = values ?? {};
  const idByName = nameToId ?? {};
  return source.replace(/\{\{([^{}]+)\}\}/g, (whole, rawName) => {
    const name = String(rawName).trim();
    const id = hasOwn(idByName, name) ? idByName[name] : undefined;
    if (typeof id !== "string") return whole;
    return formatDisplay(valueById[id]);
  });
}
