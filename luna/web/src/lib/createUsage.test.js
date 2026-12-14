import { beforeEach, describe, expect, it } from "vitest";
import {
  clearCreateUses,
  createUseCounts,
  orderCreateKinds,
  recordCreateUse,
} from "./createUsage.js";

const DAY = 24 * 60 * 60 * 1000;

describe("createUsage", () => {
  beforeEach(() => clearCreateUses());

  it("counts only the last seven days", () => {
    const now = Date.now();
    recordCreateUse("text", now - 8 * DAY);
    recordCreateUse("text", now - 2 * DAY);
    recordCreateUse("text", now);
    recordCreateUse("document", now - 6 * DAY);

    expect(createUseCounts(now)).toEqual({ text: 2, document: 1 });
  });

  it("forgets a kind once its uses fall out of the week", () => {
    const now = Date.now();
    recordCreateUse("text", now - 8 * DAY);
    expect(createUseCounts(now)).toEqual({});
  });

  it("orders by use, then alphabetically", () => {
    const kinds = [
      { id: "zebra", label: "Zebra" },
      { id: "apple", label: "Apple" },
      { id: "mango", label: "Mango" },
    ];
    expect(orderCreateKinds(kinds, { zebra: 2, mango: 2 }).map((kind) => kind.label)).toEqual([
      "Mango",
      "Zebra",
      "Apple",
    ]);
    expect(orderCreateKinds(kinds).map((kind) => kind.label)).toEqual([
      "Apple",
      "Mango",
      "Zebra",
    ]);
  });

  it("reads a damaged record as empty and keeps working", () => {
    window.localStorage.setItem("luna.files.createUsage", "not json");
    expect(createUseCounts()).toEqual({});
    recordCreateUse("folder");
    expect(createUseCounts().folder).toBe(1);
  });
});
