import { describe, expect, it } from "vitest";
import {
  FORM_DOC_VERSION,
  blankFormDocument,
  canonicalSettings,
  responseSentAt,
  latestResponses,
  newEditToken,
  newQuestionId,
  parseFormDocument,
  responsesSiblingPath,
  responsesToCsv,
  serializeFormDocument,
} from "./formDocument.js";

describe("formDocument", () => {
  it("writes blank forms at envelope version 3", () => {
    expect(FORM_DOC_VERSION).toBe(4);
    expect(blankFormDocument().version).toBe(4);
    expect(blankFormDocument("Party").version).toBe(FORM_DOC_VERSION);
  });

  it("opens version 1 to 3 files, and refuses version 4", () => {
    for (const version of [1, 2, 3]) {
      const parsed = parseFormDocument(JSON.stringify({ version, title: "Old", questions: [] }));
      expect(parsed.ok).toBe(true);
      expect(parsed.doc.version).toBe(version);
    }
    const future = parseFormDocument(JSON.stringify({ version: 4, questions: [] }));
    expect(future.ok).toBe(false);
    expect(future.error).toMatch(/newer version of Luna/i);
  });

  it("gives blank forms the form behavior defaults", () => {
    const { settings } = blankFormDocument();
    expect(settings).toMatchObject({
      submitText: "",
      redirectUrl: "",
      allowRefill: false,
      refillText: "",
      prefillFromUrl: false,
      autoDeleteDays: 0,
      closedMessage: "",
      fullMessage: "",
      autoSave: true,
    });
  });

  it("fills form behavior defaults for a version 2 file that predates them", () => {
    const parsed = parseFormDocument(
      JSON.stringify({ version: 2, settings: { collecting: false }, questions: [] }),
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.doc.settings).toMatchObject({
      collecting: false,
      submitText: "",
      redirectUrl: "",
      allowRefill: false,
      refillText: "",
      prefillFromUrl: false,
      autoDeleteDays: 0,
      closedMessage: "",
      fullMessage: "",
      autoSave: true,
    });
  });

  it("keeps valid form behavior settings as written", () => {
    const settings = canonicalSettings({
      submitText: "Send it",
      redirectUrl: "https://example.org/thanks",
      allowRefill: true,
      refillText: "Add another guest",
      prefillFromUrl: true,
      autoDeleteDays: 30,
      closedMessage: "Closed for now.",
      fullMessage: "All spots are taken.",
      autoSave: false,
    });
    expect(settings).toMatchObject({
      submitText: "Send it",
      redirectUrl: "https://example.org/thanks",
      allowRefill: true,
      refillText: "Add another guest",
      prefillFromUrl: true,
      autoDeleteDays: 30,
      closedMessage: "Closed for now.",
      fullMessage: "All spots are taken.",
      autoSave: false,
    });
  });

  it("coerces bad form behavior values to their defaults", () => {
    const settings = canonicalSettings({
      submitText: 42,
      redirectUrl: "javascript:alert(1)",
      allowRefill: "yes",
      refillText: null,
      prefillFromUrl: 1,
      autoDeleteDays: -5,
      closedMessage: ["x"],
      fullMessage: {},
      autoSave: "no",
    });
    expect(settings).toMatchObject({
      submitText: "",
      redirectUrl: "",
      allowRefill: false,
      refillText: "",
      prefillFromUrl: false,
      autoDeleteDays: 0,
      closedMessage: "",
      fullMessage: "",
      autoSave: true,
    });
    // autoSave only turns off on an explicit false, just like allowEdits.
    expect(canonicalSettings({ autoSave: false }).autoSave).toBe(false);
  });

  it("keeps only http and https redirect addresses", () => {
    expect(canonicalSettings({ redirectUrl: "  https://example.org/a  " }).redirectUrl).toBe(
      "https://example.org/a",
    );
    expect(canonicalSettings({ redirectUrl: "http://localhost:3000/done" }).redirectUrl).toBe(
      "http://localhost:3000/done",
    );
    for (const bad of ["", "   ", "example.org", "ftp://example.org/x", "javascript:void(0)", "not a url"]) {
      expect(canonicalSettings({ redirectUrl: bad }).redirectUrl).toBe("");
    }
  });

  it("caps and floors auto-delete days, with 0 meaning never", () => {
    expect(canonicalSettings({ autoDeleteDays: 0 }).autoDeleteDays).toBe(0);
    expect(canonicalSettings({ autoDeleteDays: 7.9 }).autoDeleteDays).toBe(7);
    expect(canonicalSettings({ autoDeleteDays: "90" }).autoDeleteDays).toBe(90);
    expect(canonicalSettings({ autoDeleteDays: 3650 }).autoDeleteDays).toBe(3650);
    expect(canonicalSettings({ autoDeleteDays: 99999 }).autoDeleteDays).toBe(3650);
    expect(canonicalSettings({ autoDeleteDays: Infinity }).autoDeleteDays).toBe(0);
    expect(canonicalSettings({ autoDeleteDays: "soon" }).autoDeleteDays).toBe(0);
    expect(canonicalSettings({ autoDeleteDays: true }).autoDeleteDays).toBe(0);
  });

  it("puts unknown settings ahead of the known ones after canonicalizing", () => {
    const settings = canonicalSettings({ futureFlag: 1, submitText: "Go", autoSave: false });
    expect(Object.keys(settings).slice(0, 1)).toEqual(["futureFlag"]);
    expect(settings).toHaveProperty("futureFlag", 1);
    expect(settings.submitText).toBe("Go");
  });

  it("refuses a file one version past the current one", () => {
    const next = parseFormDocument(JSON.stringify({ version: FORM_DOC_VERSION + 1, questions: [] }));
    expect(next.ok).toBe(false);
    expect(next.error).toMatch(/newer version of Luna/i);
  });

  it("drops the legacy logic shape and keeps section-style logic", () => {
    const doc = {
      version: 2,
      questions: [
        { id: "q_1", type: "yes_no", label: "Coming?", logic: { questionId: "q_0", equals: "yes" } },
        {
          id: "q_2",
          type: "choice",
          label: "Meal",
          logic: { conditions: [{ questionId: "q_1", equals: "yes" }] },
        },
        { id: "q_3", type: "short_text", label: "Name" },
      ],
    };
    const { ok, doc: parsed } = parseFormDocument(JSON.stringify(doc));
    expect(ok).toBe(true);
    expect(parsed.questions[0]).not.toHaveProperty("logic");
    expect(parsed.questions[0].label).toBe("Coming?");
    expect(parsed.questions[1].logic).toEqual({ conditions: [{ questionId: "q_1", equals: "yes" }] });
    expect(parsed.questions[2]).not.toHaveProperty("logic");
  });

  it("parses a version 1 form with the current defaults", () => {
    const parsed = parseFormDocument(JSON.stringify({ version: 1, questions: [] }));
    expect(parsed.ok).toBe(true);
    expect(parsed.doc.settings.responseLimit).toBe("unlimited");
  });

  it("names the sibling responses file next to the form", () => {
    expect(responsesSiblingPath("forms/rsvp.lunaform")).toBe("forms/.rsvp.lunaform.responses.sqlite");
    expect(responsesSiblingPath("Party.LUNAFORM")).toBe(".Party.lunaform.responses.sqlite");
    expect(responsesSiblingPath("odd")).toBe(".odd.lunaform.responses.sqlite");
  });

  it("parses a real document and treats an empty file as a new form", () => {
    const doc = {
      version: 1,
      title: "RSVP",
      description: "Tell us",
      settings: { collecting: false },
      questions: [{ id: "q_1", type: "yes_no", label: "Coming?" }],
    };
    const parsed = parseFormDocument(JSON.stringify(doc));
    expect(parsed.ok).toBe(true);
    expect(parsed.doc.title).toBe("RSVP");
    expect(parsed.doc.settings.collecting).toBe(false);
    // Defaults fill in missing settings keys.
    expect(parsed.doc.settings.allowEdits).toBe(true);

    const empty = parseFormDocument("   ");
    expect(empty.ok).toBe(true);
    expect(empty.doc.questions).toEqual([]);
  });

  it("round-trips unknown fields instead of stripping them", () => {
    const doc = {
      version: 1,
      title: "T",
      futureTopLevel: { keeps: "me" },
      settings: { collecting: true, futureFlag: 7 },
      questions: [
        { id: "q_1", type: "choice", label: "Pick", config: { options: ["a"], future: true } },
      ],
    };
    const { ok, doc: parsed } = parseFormDocument(JSON.stringify(doc));
    expect(ok).toBe(true);
    const out = JSON.parse(serializeFormDocument(parsed));
    expect(out.futureTopLevel).toEqual({ keeps: "me" });
    expect(out.settings.futureFlag).toBe(7);
    expect(out.questions[0].config.future).toBe(true);
  });

  it("refuses newer versions and non-form JSON", () => {
    const newer = parseFormDocument(JSON.stringify({ version: 99, questions: [] }));
    expect(newer.ok).toBe(false);
    expect(newer.error).toMatch(/newer version of Luna/i);
    expect(parseFormDocument("[1,2]").ok).toBe(false);
    expect(parseFormDocument("not json").ok).toBe(false);
  });

  it("makes distinct question ids and url-safe edit tokens", () => {
    expect(newQuestionId()).not.toBe(newQuestionId());
    expect(newQuestionId()).toMatch(/^q_[0-9a-f]+$/);
    const token = newEditToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(newEditToken()).not.toBe(token);
  });

  it("resolves edits latest-wins without inflating the count", () => {
    const latest = latestResponses([
      { id: "r_1", at: 1, answers: { q_1: "Yes" } },
      { id: "r_2", at: 2, answers: { q_1: "No" } },
      { id: "r_1", at: 3, answers: { q_1: "Maybe" } },
    ]);
    expect(latest).toHaveLength(2);
    // r_1 keeps its original slot but carries the edited answers.
    expect(latest[0].id).toBe("r_1");
    expect(latest[0].answers.q_1).toBe("Maybe");
    expect(latestResponses([])).toHaveLength(0);
  });

  it("exports CSV with a column per question, escaping commas and quotes", () => {
    const responses = latestResponses([
      { id: "r_1", at: 1727000000, answers: { q_1: "Yes, chef", q_2: ["a", "b"] } },
    ]);
    const columns = [
      { id: "q_1", label: "Coming?" },
      { id: "q_2", label: "Sides" },
      { id: "q_gone", label: "q_gone" },
    ];
    const csv = responsesToCsv(columns, responses, (col, value) =>
      Array.isArray(value) ? value.join("; ") : String(value ?? ""),
    );
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe("Submitted,Coming?,Sides,q_gone");
    expect(lines[1]).toContain('"Yes, chef"');
    expect(lines[1]).toContain("a; b");
    // Deleted question keeps its (empty) column.
    expect(lines[1].endsWith(",")).toBe(true);
  });

  it("keeps typed formulas from running when the CSV opens in a spreadsheet", () => {
    const csv = responsesToCsv(
      [{ id: "q", label: "Note" }],
      [{ id: "r", at: 1, answers: { q: "=HYPERLINK(\"x\")" } }, { id: "s", at: 2, answers: { q: "-1+1" } }],
      (_col, value) => String(value ?? ""),
    );
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain("'-1+1");
  });

  it("drops deleted responses and keeps the first send time", () => {
    const live = latestResponses([
      { id: "a", at: 1, answers: {} },
      { id: "b", at: 2, answers: {} },
      { id: "a", deleted: true, at: 3 },
    ]);
    expect(live.map((r) => r.id)).toEqual(["b"]);
    expect(responseSentAt({ id: "x", at: 9, sent_at: 4 })).toBe(4);
    expect(responseSentAt({ id: "x", at: 9 })).toBe(9);
  });

  it("keeps one slot per id across edits, deletes, and a later resend", () => {
    const live = latestResponses([
      { id: "a", at: 1, answers: { q: "first" } },
      { id: "b", at: 2, answers: {} },
      { id: "a", deleted: true, at: 3 },
      { id: "c", at: 4, answers: {} },
      { id: "a", at: 5, answers: { q: "again" } },
      { id: "b", at: 6, answers: {} },
    ]);
    expect(live.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(live[0].answers.q).toBe("again");
    expect(live[1].at).toBe(6);
    // A tombstone with no earlier live record never creates a response.
    expect(latestResponses([{ id: "x", deleted: true }])).toEqual([]);
  });
});

describe("form variables", () => {
  it("a blank form has none and a parse cleans the list", () => {
    expect(blankFormDocument().variables).toEqual([]);
    const parsed = parseFormDocument(JSON.stringify({
      version: 3,
      variables: [
        { id: "v_a", name: "A", expression: "1" },
        { id: "v_a", name: "Dup", expression: "2" },
        { name: "No id", expression: "3" },
        { id: "v_b" },
        { id: "calc", name: "Old id", expression: "3" },
        "junk",
      ],
      questions: [],
    }));
    expect(parsed.doc.variables).toEqual([
      { id: "v_a", name: "A", expression: "1" },
      { id: "v_b", name: "", expression: "" },
      { id: "calc", name: "Old id", expression: "3" },
    ]);
    expect(parseFormDocument(JSON.stringify({ version: 3, variables: "x", questions: [] })).doc.variables).toEqual([]);
  });
});
