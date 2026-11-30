import { describe, expect, it } from "vitest";
import vectorsJson from "./formFormula.vectors.json";
import { evaluateFormula, evaluateVariables, findCycle, interpolate, parseFormula } from "./formFormula.js";

/**
 * @typedef {{ expr: string, answers: Record<string, unknown>, variables: Record<string, unknown>, today: string, expect: unknown }} Vector
 */

/** The same file the Rust mirror reads with include_str!, so every case runs on both sides. */
/** @type {Vector[]} */
const VECTORS = /** @type {any} */ (vectorsJson);

/** @param {unknown} expectation */
const expectsError = (expectation) =>
  typeof expectation === "object" && expectation !== null && /** @type {any} */ (expectation).error === true;

/** The plain error sentence for a formula, or "" when it parses. */
/** @param {string} src @returns {string} */
const errorOf = (src) => {
  const parsed = /** @type {{ ok: boolean, error?: string }} */ (parseFormula(src));
  return parsed.ok ? "" : (parsed.error ?? "");
};

/** Evaluates a source string with the given context, asserting it parses. */
/** @param {string} src @param {Record<string, unknown>} answers @param {Record<string, unknown>} [variables] */
function run(src, answers = {}, variables = {}) {
  const parsed = parseFormula(src);
  if (!parsed.ok) throw new Error(`Expected "${src}" to parse: ${errorOf(src)}`);
  return evaluateFormula(parsed.ast, { answers, variables, today: "2026-11-29" });
}

describe("formula vectors (shared with the Rust mirror)", () => {
  it("has at least 30 cases", () => {
    expect(VECTORS.length).toBeGreaterThanOrEqual(30);
  });

  for (const [index, vector] of VECTORS.entries()) {
    it(`case ${index + 1}: ${vector.expr}`, () => {
      const parsed = parseFormula(vector.expr);
      if (expectsError(vector.expect)) {
        expect(parsed.ok).toBe(false);
        expect(errorOf(vector.expr).length).toBeGreaterThan(0);
        return;
      }
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const value = evaluateFormula(parsed.ast, {
        answers: vector.answers,
        variables: vector.variables,
        today: vector.today,
      });
      expect(value).toEqual(vector.expect);
    });
  }

  it("covers every function at least once", () => {
    const names = ["sum", "min", "max", "round", "floor", "ceil", "abs", "if", "concat", "len", "number", "text", "today"];
    for (const name of names) {
      expect(VECTORS.some((v) => v.expr.includes(`${name}(`)), name).toBe(true);
    }
  });
});

describe("parseFormula", () => {
  it("collects references in order of first appearance, without repeats", () => {
    const parsed = parseFormula("{q_ab12} + {v_cd34} * {q_ab12}");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.refs).toEqual(["q_ab12", "v_cd34"]);
  });

  it("points at the bracket that is never closed", () => {
    expect(parseFormula("1 + (2 * 3")).toEqual({ ok: false, error: "Check the brackets near position 5." });
  });

  it("says when the formula ends too early", () => {
    expect(parseFormula("1 +")).toEqual({ ok: false, error: "The formula ends too early." });
  });

  it("names an unknown function", () => {
    expect(errorOf("foo(1)")).toBe('Unknown function "foo" near position 1.');
  });

  it("reports the wrong number of values for a function", () => {
    expect(errorOf("round()")).toContain("round takes");
  });

  it("refuses a reference that is not a question or variable id", () => {
    const parsed = parseFormula("{name}");
    expect(parsed.ok).toBe(false);
  });

  it("reads a backslash-quote inside a string", () => {
    expect(run('"a\\"b"')).toBe('a"b');
  });

  it("never throws, even for non-string input", () => {
    expect(() => parseFormula(/** @type {any} */ (null))).not.toThrow();
    expect(parseFormula(/** @type {any} */ (null)).ok).toBe(false);
  });
});

describe("evaluateFormula", () => {
  it("treats an unanswered reference as 0 in numbers and blank in text", () => {
    expect(run("{q_none} + 2")).toBe(2);
    expect(run('concat({q_none}, "x")')).toBe("x");
  });

  it("returns 0 when the AST is malformed instead of throwing", () => {
    expect(evaluateFormula(/** @type {any} */ ({ type: "nonsense" }), { answers: {}, variables: {}, today: "" })).toBe(0);
  });

  it("uses the context date for today()", () => {
    expect(run("today()")).toBe("2026-11-29");
  });
});

describe("findCycle", () => {
  it("returns null when nothing refers back to itself", () => {
    expect(
      findCycle([
        { id: "v_a", expression: "{q_x} + 1" },
        { id: "v_b", expression: "{v_a} * 2" },
      ]),
    ).toBeNull();
  });

  it("lists every member of a cycle, and not the variables that only depend on one", () => {
    expect(
      findCycle([
        { id: "v_c", expression: "{v_d} + 1" },
        { id: "v_d", expression: "{v_c}" },
        { id: "v_e", expression: "{v_c} + 5" },
      ]),
    ).toEqual(["v_c", "v_d"]);
  });

  it("finds a variable that refers to itself", () => {
    expect(findCycle([{ id: "v_s", expression: "{v_s} + 1" }])).toEqual(["v_s"]);
  });
});

describe("evaluateVariables", () => {
  it("evaluates dependencies first, whatever order they were listed in", () => {
    const result = evaluateVariables(
      [
        { id: "v_b", expression: "{v_a} * 2" },
        { id: "v_a", expression: "{q_x} + 1" },
      ],
      { q_x: 4 },
      "2026-11-29",
    );
    expect(result).toEqual({ v_a: 5, v_b: 10 });
    expect(Object.keys(result)).toEqual(["v_a", "v_b"]);
  });

  it("sets cycle members to 0 and lets their dependents read that 0", () => {
    const result = evaluateVariables(
      [
        { id: "v_c", expression: "{v_d} + 1" },
        { id: "v_d", expression: "{v_c}" },
        { id: "v_e", expression: "{v_c} + 5" },
      ],
      {},
      "2026-11-29",
    );
    expect(result).toEqual({ v_c: 0, v_d: 0, v_e: 5 });
  });

  it("gives 0 for a variable whose expression does not parse", () => {
    expect(evaluateVariables([{ id: "v_bad", expression: "1 +" }], {}, "2026-11-29")).toEqual({ v_bad: 0 });
  });
});

describe("interpolate", () => {
  it("replaces known names and formats numbers with up to two decimals", () => {
    expect(interpolate("Total {{ Total }}", { v_t: 3.456 }, { Total: "v_t" })).toBe("Total 3.46");
    expect(interpolate("Count {{Count}}", { q_n: 3 }, { Count: "q_n" })).toBe("Count 3");
  });

  it("leaves an unknown name as written", () => {
    expect(interpolate("Hi {{Nope}}", {}, {})).toBe("Hi {{Nope}}");
  });

  it("writes an unanswered value as blank and a list as joined text", () => {
    expect(interpolate("[{{A}}] [{{B}}]", { q_b: ["x", "y"] }, { A: "q_a", B: "q_b" })).toBe("[] [x, y]");
  });
});
