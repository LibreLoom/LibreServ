import { describe, expect, it } from "vitest";
import { formattedBlocks } from "./formattedText.js";

describe("formattedBlocks", () => {
  it("splits paragraphs on blank lines and groups dash lines into one list", () => {
    expect(formattedBlocks("First line\nstill first\n\nSecond\n- one\n- two\nAfter")).toEqual([
      { kind: "p", text: "First line\nstill first" },
      { kind: "p", text: "Second" },
      { kind: "ul", items: ["one", "two"] },
      { kind: "p", text: "After" },
    ]);
  });

  it("leaves markup as plain text and returns nothing for empty text", () => {
    expect(formattedBlocks("<b>hi</b>")).toEqual([{ kind: "p", text: "<b>hi</b>" }]);
    expect(formattedBlocks("")).toEqual([]);
    expect(formattedBlocks("\n\n")).toEqual([]);
  });
});
