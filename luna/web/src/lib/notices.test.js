import { describe, expect, it } from "vitest";
import { noticeCopy } from "./notices.js";

/** @param {Record<string, any>} [over] */
function notice(over = {}) {
  return {
    id: "n1",
    kind: "drive_repair",
    drive_label: "Photos",
    data: { outcome: "checked" },
    ...over,
  };
}

describe("noticeCopy", () => {
  it("names the drive in a pill and says the check found nothing", () => {
    const copy = noticeCopy(notice({ data: { outcome: "checked" } }));
    expect(copy.tone).toBe("info");
    expect(copy.title).toStrictEqual([{ name: "Photos" }, " wasn't shut down properly"]);
    expect(copy.detail).toContain("found no problems");
  });

  it("says what Luna fixed", () => {
    const copy = noticeCopy(notice({ data: { outcome: "repaired" } }));
    expect(copy.tone).toBe("info");
    expect(copy.detail).toContain("fixed what it found");
  });

  it("makes an unfixed drive a problem that says to copy files off", () => {
    const copy = noticeCopy(notice({ data: { outcome: "unrepaired" } }));
    expect(copy.tone).toBe("problem");
    expect(copy.title).toStrictEqual([{ name: "Photos" }, " opened read-only"]);
    expect(copy.detail).toContain("Copy your files off it");
  });

  it("reads right when an older Luna sends no outcome", () => {
    const copy = noticeCopy(notice({ data: undefined }));
    expect(copy.tone).toBe("info");
    expect(copy.title).toStrictEqual([{ name: "Photos" }, " was checked"]);
  });

  it("has no words for a kind this build does not know", () => {
    expect(noticeCopy(notice({ kind: "something_new" }))).toBeNull();
  });
});
