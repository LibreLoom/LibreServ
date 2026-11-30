import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prefillFromSearch, PREFILL_TEXT_MAX } from "./formPrefill.js";
import {
  clearDraft,
  DRAFT_MAX_AGE_MS,
  draftKey,
  formFingerprint,
  loadDraft,
  saveDraft,
} from "./formDraft.js";

const questions = [
  { id: "q_name", type: "short_text", label: "Name" },
  { id: "q_note", type: "long_text", label: "Note" },
  { id: "q_mail", type: "email", label: "Email" },
  { id: "q_phone", type: "phone", label: "Phone" },
  { id: "q_site", type: "url", label: "Site" },
  { id: "q_age", type: "number", label: "Age" },
  { id: "q_rate", type: "rating", label: "Rating", config: { max: 5 } },
  { id: "q_pick", type: "choice", label: "Pick", config: { options: ["Red", "Blue"] } },
  { id: "q_drop", type: "dropdown", label: "Drop", config: { options: ["Small", "Large"] } },
  { id: "q_many", type: "multi_choice", label: "Many", config: { options: ["A", "B", "C"] } },
  { id: "q_yn", type: "yes_no", label: "Yes or no" },
  { id: "q_agree", type: "agree", label: "Agree" },
  { id: "q_day", type: "date", label: "Day" },
  { id: "q_time", type: "time", label: "Time" },
  { id: "q_pass", type: "password", label: "Password" },
  { id: "q_file", type: "file", label: "File" },
  { id: "q_sig", type: "signature", label: "Signature" },
  { id: "q_multi_file", type: "multi_file", label: "Files", config: { maxFiles: 3 } },
  { id: "q_pay", type: "payment", label: "Pay" },
  { id: "q_uuid", type: "uuid", label: "Id" },
  { id: "q_auto", type: "auto_id", label: "Auto" },
  { id: "q_unknown", type: "mystery", label: "Unknown" },
];

describe("prefillFromSearch: parsing", () => {
  it("reads each parameter named exactly by the question id", () => {
    const out = prefillFromSearch("?q_name=Mia", [{ id: "q_name", type: "short_text" }]);
    expect(out).toEqual({ q_name: "Mia" });
  });

  it("accepts the search string with or without the leading question mark", () => {
    const qs = [{ id: "q_name", type: "short_text" }];
    expect(prefillFromSearch("q_name=Mia", qs)).toEqual({ q_name: "Mia" });
    expect(prefillFromSearch("?q_name=Mia", qs)).toEqual({ q_name: "Mia" });
  });

  it("decodes percent-encoded and plus-encoded values", () => {
    const qs = [{ id: "q_name", type: "short_text" }];
    expect(prefillFromSearch("?q_name=Mia%20Lee", qs)).toEqual({ q_name: "Mia Lee" });
    expect(prefillFromSearch("?q_name=Mia+Lee", qs)).toEqual({ q_name: "Mia Lee" });
  });

  it("ignores parameters that match no question", () => {
    const out = prefillFromSearch("?q_other=x&name=y", [{ id: "q_name", type: "short_text" }]);
    expect(out).toEqual({});
  });

  it("returns an empty object for missing or invalid inputs", () => {
    expect(prefillFromSearch(undefined, [])).toEqual({});
    expect(prefillFromSearch("?q_name=Mia", undefined)).toEqual({});
    expect(prefillFromSearch("?q_name=Mia", null)).toEqual({});
    expect(prefillFromSearch("", [{ id: "q_name", type: "short_text" }])).toEqual({});
  });

  it("skips entries that are not question objects or have no usable id", () => {
    const qs = /** @type {any[]} */ ([null, "text", { type: "short_text" }, { id: "", type: "short_text" }, { id: 4, type: "short_text" }]);
    expect(prefillFromSearch("?=x&4=y", qs)).toEqual({});
  });

  it("skips questions with no type", () => {
    expect(prefillFromSearch("?q_x=1", [{ id: "q_x" }])).toEqual({});
  });
});

describe("prefillFromSearch: never prefilled types", () => {
  it("never fills password, file, multi_file, signature, payment, uuid or auto_id", () => {
    const search = "?q_pass=secret&q_file=a.pdf&q_sig=x.png&q_multi_file=a.pdf&q_pay=1&q_uuid=abc&q_auto=7";
    const out = prefillFromSearch(search, questions);
    expect(out).toEqual({});
  });

  it("never fills a type the registry does not know", () => {
    expect(prefillFromSearch("?q_unknown=hi", questions)).toEqual({});
  });
});

describe("prefillFromSearch: text coercion", () => {
  it("trims text values", () => {
    expect(prefillFromSearch("?q_name=%20%20%20Mia%20%20", [{ id: "q_name", type: "short_text" }])).toEqual({
      q_name: "Mia",
    });
  });

  it("drops blank text", () => {
    expect(prefillFromSearch("?q_name=%20%20", [{ id: "q_name", type: "short_text" }])).toEqual({});
    expect(prefillFromSearch("?q_name=", [{ id: "q_name", type: "short_text" }])).toEqual({});
  });

  it("caps long text at 2000 characters", () => {
    const long = "a".repeat(PREFILL_TEXT_MAX + 50);
    const out = prefillFromSearch(`?q_note=${long}`, [{ id: "q_note", type: "long_text" }]);
    expect(out.q_note).toHaveLength(PREFILL_TEXT_MAX);
  });

  it("counts the cap in characters, not UTF-16 units", () => {
    const emoji = "\u{1F600}".repeat(PREFILL_TEXT_MAX + 5);
    const out = prefillFromSearch(`?q_note=${encodeURIComponent(emoji)}`, [{ id: "q_note", type: "long_text" }]);
    expect(Array.from(/** @type {string} */ (out.q_note))).toHaveLength(PREFILL_TEXT_MAX);
  });

  it("keeps an email only when it looks like one", () => {
    const qs = [{ id: "q_mail", type: "email" }];
    expect(prefillFromSearch("?q_mail=mia%40example.com", qs)).toEqual({ q_mail: "mia@example.com" });
    expect(prefillFromSearch("?q_mail=not-an-email", qs)).toEqual({});
  });

  it("drops a phone number that fails the phone rule", () => {
    const qs = [{ id: "q_phone", type: "phone" }];
    expect(prefillFromSearch("?q_phone=%2B1%20555%20010%20100", qs)).toEqual({ q_phone: "+1 555 010 100" });
    expect(prefillFromSearch("?q_phone=call%20me", qs)).toEqual({});
  });

  it("keeps a web address only when it starts with http or https", () => {
    const qs = [{ id: "q_site", type: "url" }];
    expect(prefillFromSearch("?q_site=https%3A%2F%2Fexample.com", qs)).toEqual({ q_site: "https://example.com" });
    expect(prefillFromSearch("?q_site=ftp%3A%2F%2Fexample.com", qs)).toEqual({});
  });
});

describe("prefillFromSearch: number coercion", () => {
  it("converts number text with Number", () => {
    expect(prefillFromSearch("?q_age=42", [{ id: "q_age", type: "number" }])).toEqual({ q_age: 42 });
    expect(prefillFromSearch("?q_age=3.5", [{ id: "q_age", type: "number" }])).toEqual({ q_age: 3.5 });
  });

  it("drops text that is not a finite number, including blank text that Number would read as zero", () => {
    const qs = [{ id: "q_age", type: "number" }];
    expect(prefillFromSearch("?q_age=abc", qs)).toEqual({});
    expect(prefillFromSearch("?q_age=%20", qs)).toEqual({});
    expect(prefillFromSearch("?q_age=Infinity", qs)).toEqual({});
  });

  it("applies the rating rule, so only whole numbers in range pass", () => {
    const qs = [{ id: "q_rate", type: "rating", config: { max: 5 } }];
    expect(prefillFromSearch("?q_rate=4", qs)).toEqual({ q_rate: 4 });
    expect(prefillFromSearch("?q_rate=9", qs)).toEqual({});
    expect(prefillFromSearch("?q_rate=2.5", qs)).toEqual({});
  });
});

describe("prefillFromSearch: option coercion", () => {
  it("keeps a choice only when it equals an option exactly", () => {
    const qs = [{ id: "q_pick", type: "choice", config: { options: ["Red", "Blue"] } }];
    expect(prefillFromSearch("?q_pick=Blue", qs)).toEqual({ q_pick: "Blue" });
    expect(prefillFromSearch("?q_pick=blue", qs)).toEqual({});
    expect(prefillFromSearch("?q_pick=Green", qs)).toEqual({});
  });

  it("keeps a dropdown only when it equals an option", () => {
    const qs = [{ id: "q_drop", type: "dropdown", config: { options: ["Small", "Large"] } }];
    expect(prefillFromSearch("?q_drop=Large", qs)).toEqual({ q_drop: "Large" });
    expect(prefillFromSearch("?q_drop=Huge", qs)).toEqual({});
  });

  it("uses the fixed Yes and No options for yes or no questions", () => {
    const qs = [{ id: "q_yn", type: "yes_no" }];
    expect(prefillFromSearch("?q_yn=Yes", qs)).toEqual({ q_yn: "Yes" });
    expect(prefillFromSearch("?q_yn=Maybe", qs)).toEqual({});
  });

  it("builds a checkbox answer from a comma separated list, keeping only options", () => {
    const qs = [{ id: "q_many", type: "multi_choice", config: { options: ["A", "B", "C"] } }];
    expect(prefillFromSearch("?q_many=A,C,Z", qs)).toEqual({ q_many: ["A", "C"] });
    expect(prefillFromSearch("?q_many=%20B%20,%20A", qs)).toEqual({ q_many: ["B", "A"] });
  });

  it("removes repeated checkbox entries and drops a list with nothing valid", () => {
    const qs = [{ id: "q_many", type: "multi_choice", config: { options: ["A", "B", "C"] } }];
    expect(prefillFromSearch("?q_many=A,A,B", qs)).toEqual({ q_many: ["A", "B"] });
    expect(prefillFromSearch("?q_many=X,Y", qs)).toEqual({});
    expect(prefillFromSearch("?q_many=,", qs)).toEqual({});
  });
});

describe("prefillFromSearch: boolean and date coercion", () => {
  it("reads agree answers from true, false, 1, 0, yes and no", () => {
    const qs = [{ id: "q_agree", type: "agree" }];
    expect(prefillFromSearch("?q_agree=true", qs)).toEqual({ q_agree: true });
    expect(prefillFromSearch("?q_agree=YES", qs)).toEqual({ q_agree: true });
    expect(prefillFromSearch("?q_agree=1", qs)).toEqual({ q_agree: true });
    expect(prefillFromSearch("?q_agree=false", qs)).toEqual({ q_agree: false });
    expect(prefillFromSearch("?q_agree=no", qs)).toEqual({ q_agree: false });
    expect(prefillFromSearch("?q_agree=0", qs)).toEqual({ q_agree: false });
  });

  it("drops boolean text outside the accepted words", () => {
    expect(prefillFromSearch("?q_agree=maybe", [{ id: "q_agree", type: "agree" }])).toEqual({});
  });

  it("keeps a date only when it has the YYYY-MM-DD shape and is a real day", () => {
    const qs = [{ id: "q_day", type: "date" }];
    expect(prefillFromSearch("?q_day=2026-03-14", qs)).toEqual({ q_day: "2026-03-14" });
    expect(prefillFromSearch("?q_day=14/03/2026", qs)).toEqual({});
    expect(prefillFromSearch("?q_day=2026-02-30", qs)).toEqual({});
  });

  it("keeps a time only in 24-hour HH:MM form", () => {
    const qs = [{ id: "q_time", type: "time" }];
    expect(prefillFromSearch("?q_time=09:30", qs)).toEqual({ q_time: "09:30" });
    expect(prefillFromSearch("?q_time=9:30pm", qs)).toEqual({});
  });
});

describe("prefillFromSearch: mixed form", () => {
  it("fills every valid question and drops only the bad ones", () => {
    const search =
      "?q_name=Mia&q_age=abc&q_pick=Blue&q_many=A,Z,C&q_agree=yes&q_day=2026-03-14&q_pass=secret";
    const out = prefillFromSearch(search, questions);
    expect(out).toEqual({
      q_name: "Mia",
      q_pick: "Blue",
      q_many: ["A", "C"],
      q_agree: true,
      q_day: "2026-03-14",
    });
  });
});

describe("local draft storage", () => {
  /** @type {Map<string, string>} */
  let items;
  /** @type {PropertyDescriptor | undefined} */
  let original;

  /** A localStorage stand-in backed by a Map. */
  function fakeStorage(overrides = {}) {
    return {
      getItem: (k) => (items.has(k) ? items.get(k) : null),
      setItem: (k, v) => items.set(k, String(v)),
      removeItem: (k) => items.delete(k),
      ...overrides,
    };
  }

  function installStorage(store) {
    Object.defineProperty(window, "localStorage", { configurable: true, get: () => store });
  }

  beforeEach(() => {
    items = new Map();
    original = Object.getOwnPropertyDescriptor(window, "localStorage");
    installStorage(fakeStorage());
  });

  afterEach(() => {
    if (original) Object.defineProperty(window, "localStorage", original);
    vi.restoreAllMocks();
  });

  const qs = [
    { id: "q_name", type: "short_text" },
    { id: "q_pass", type: "password" },
    { id: "q_file", type: "file" },
    { id: "q_multi_file", type: "multi_file" },
    { id: "q_sig", type: "signature" },
    { id: "q_pay", type: "payment" },
    { id: "q_many", type: "multi_choice" },
  ];

  describe("formFingerprint", () => {
    it("is eight hex characters and stable for the same form", () => {
      const fp = formFingerprint(qs);
      expect(fp).toMatch(/^[0-9a-f]{8}$/);
      expect(formFingerprint(qs)).toBe(fp);
    });

    it("changes when a question is added, removed, retyped or reordered", () => {
      const fp = formFingerprint(qs);
      expect(formFingerprint([...qs, { id: "q_new", type: "short_text" }])).not.toBe(fp);
      expect(formFingerprint(qs.slice(1))).not.toBe(fp);
      expect(formFingerprint([{ id: "q_name", type: "long_text" }, ...qs.slice(1)])).not.toBe(fp);
      expect(formFingerprint([...qs].reverse())).not.toBe(fp);
    });

    it("ignores labels and layout", () => {
      const fp = formFingerprint([{ id: "q_name", type: "short_text", label: "Name" }]);
      expect(formFingerprint([{ id: "q_name", type: "short_text", label: "Full name", help: "x" }])).toBe(fp);
    });

    it("handles a missing or non-array question list", () => {
      expect(formFingerprint(undefined)).toMatch(/^[0-9a-f]{8}$/);
      expect(formFingerprint(null)).toBe(formFingerprint([]));
    });
  });

  describe("draftKey", () => {
    it("combines the token and the fingerprint", () => {
      const key = draftKey("tok123", "abcd1234");
      expect(key).toContain("tok123");
      expect(key).toContain("abcd1234");
      expect(draftKey("tok123", "abcd1234")).toBe(key);
      expect(draftKey("tok999", "abcd1234")).not.toBe(key);
      expect(draftKey("tok123", "ffff0000")).not.toBe(key);
    });
  });

  describe("saveDraft and loadDraft", () => {
    it("round trips answers and the page index", () => {
      const key = draftKey("tok", "fp");
      expect(saveDraft(key, { answers: { q_name: "Mia" }, pageIndex: 2, questions: qs })).toBe(true);
      expect(loadDraft(key)).toEqual({ answers: { q_name: "Mia" }, pageIndex: 2 });
    });

    it("never stores password, file, multi_file, signature or payment answers", () => {
      const key = draftKey("tok", "fp");
      saveDraft(key, {
        answers: {
          q_name: "Mia",
          q_pass: "hunter2",
          q_file: "a.pdf",
          q_multi_file: ["a.pdf"],
          q_sig: "sig.png",
          q_pay: "pi_123",
          q_many: ["A"],
        },
        pageIndex: 0,
        questions: qs,
      });
      const raw = items.get(key);
      expect(raw).not.toContain("hunter2");
      expect(raw).not.toContain("a.pdf");
      expect(raw).not.toContain("sig.png");
      expect(raw).not.toContain("pi_123");
      expect(loadDraft(key).answers).toEqual({ q_name: "Mia", q_many: ["A"] });
    });

    it("drops answers for ids that are not questions on the form", () => {
      const key = draftKey("tok", "fp");
      saveDraft(key, { answers: { q_name: "Mia", q_gone: "old" }, pageIndex: 0, questions: qs });
      expect(loadDraft(key).answers).toEqual({ q_name: "Mia" });
    });

    it("writes nothing when the questions are not given, because the types cannot be checked", () => {
      const key = draftKey("tok", "fp");
      expect(saveDraft(key, { answers: { q_pass: "hunter2" }, pageIndex: 0 })).toBe(false);
      expect(items.has(key)).toBe(false);
    });

    it("writes nothing for a missing state", () => {
      expect(saveDraft(draftKey("tok", "fp"), null)).toBe(false);
    });

    it("falls back to empty answers and page 0 for bad fields", () => {
      const key = draftKey("tok", "fp");
      saveDraft(key, /** @type {any} */ ({ answers: ["x"], pageIndex: -3, questions: qs }));
      expect(loadDraft(key)).toEqual({ answers: {}, pageIndex: 0 });
    });

    it("returns null when nothing is saved", () => {
      expect(loadDraft(draftKey("none", "fp"))).toBeNull();
    });

    it("drops a draft older than 14 days on load", () => {
      const key = draftKey("tok", "fp");
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now - DRAFT_MAX_AGE_MS - 1000);
      saveDraft(key, { answers: { q_name: "Mia" }, pageIndex: 0, questions: qs });
      vi.spyOn(Date, "now").mockReturnValue(now);
      expect(loadDraft(key)).toBeNull();
      expect(items.has(key)).toBe(false);
    });

    it("keeps a draft just inside the 14 day limit", () => {
      const key = draftKey("tok", "fp");
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now - DRAFT_MAX_AGE_MS + 60_000);
      saveDraft(key, { answers: { q_name: "Mia" }, pageIndex: 0, questions: qs });
      vi.spyOn(Date, "now").mockReturnValue(now);
      expect(loadDraft(key)).toEqual({ answers: { q_name: "Mia" }, pageIndex: 0 });
    });

    it("removes a corrupt draft and returns null", () => {
      const key = draftKey("tok", "fp");
      items.set(key, "{not json");
      expect(loadDraft(key)).toBeNull();
      expect(items.has(key)).toBe(false);
    });

    it("rejects a draft whose shape is wrong", () => {
      const key = draftKey("tok", "fp");
      items.set(key, JSON.stringify({ savedAt: Date.now(), pageIndex: 0, answers: [] }));
      expect(loadDraft(key)).toBeNull();
      items.set(key, JSON.stringify({ pageIndex: 0, answers: {} }));
      expect(loadDraft(key)).toBeNull();
    });
  });

  describe("clearDraft", () => {
    it("removes the draft", () => {
      const key = draftKey("tok", "fp");
      saveDraft(key, { answers: { q_name: "Mia" }, pageIndex: 0, questions: qs });
      clearDraft(key);
      expect(loadDraft(key)).toBeNull();
    });

    it("is safe when there is no draft", () => {
      expect(() => clearDraft(draftKey("nothing", "fp"))).not.toThrow();
    });
  });

  describe("when localStorage throws", () => {
    function throwingStorage() {
      const boom = () => {
        throw new DOMException("Access denied", "SecurityError");
      };
      return fakeStorage({ getItem: boom, setItem: boom, removeItem: boom });
    }

    it("the accessor itself throwing does not escape", () => {
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        get: () => {
          throw new DOMException("Blocked", "SecurityError");
        },
      });
      const key = draftKey("tok", "fp");
      expect(() => saveDraft(key, { answers: { q_name: "Mia" }, pageIndex: 0, questions: qs })).not.toThrow();
      expect(saveDraft(key, { answers: { q_name: "Mia" }, pageIndex: 0, questions: qs })).toBe(false);
      expect(() => loadDraft(key)).not.toThrow();
      expect(loadDraft(key)).toBeNull();
      expect(() => clearDraft(key)).not.toThrow();
    });

    it("every method that throws is contained", () => {
      installStorage(throwingStorage());
      const key = draftKey("tok", "fp");
      expect(saveDraft(key, { answers: { q_name: "Mia" }, pageIndex: 0, questions: qs })).toBe(false);
      expect(loadDraft(key)).toBeNull();
      expect(() => clearDraft(key)).not.toThrow();
    });

    it("a failing write returns false and leaves the form usable", () => {
      installStorage(fakeStorage({
        setItem: () => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        },
      }));
      expect(saveDraft(draftKey("tok", "fp"), { answers: { q_name: "Mia" }, pageIndex: 0, questions: qs })).toBe(false);
    });

    it("a failing read returns null", () => {
      installStorage(fakeStorage({
        getItem: () => {
          throw new Error("nope");
        },
      }));
      expect(loadDraft(draftKey("tok", "fp"))).toBeNull();
    });

    it("prefill still works when a draft cannot be read", () => {
      installStorage(throwingStorage());
      expect(loadDraft(draftKey("tok", "fp"))).toBeNull();
      expect(prefillFromSearch("?q_name=Mia", [{ id: "q_name", type: "short_text" }])).toEqual({ q_name: "Mia" });
    });
  });
});
