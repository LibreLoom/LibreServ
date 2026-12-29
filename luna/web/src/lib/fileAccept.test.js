import { describe, expect, it } from "vitest";
import { PICTURE_ACCEPT, fileAcceptMatches, mimeForName } from "./fileAccept.js";

describe("fileAcceptMatches", () => {
  it("accepts everything when no format list is given", () => {
    expect(fileAcceptMatches("", { name: "anything.bin" })).toBe(true);
    expect(fileAcceptMatches(undefined, { name: "anything.bin" })).toBe(true);
  });

  it("matches MIME wildcards from the file name when the browser gave no type", () => {
    expect(fileAcceptMatches("image/*", { name: "Holiday.PNG" })).toBe(true);
    expect(fileAcceptMatches("image/*", { name: "notes.txt" })).toBe(false);
  });

  it("uses a declared picture list for both names and Files", () => {
    expect(fileAcceptMatches(PICTURE_ACCEPT, { name: "family.jpg" })).toBe(true);
    expect(fileAcceptMatches(PICTURE_ACCEPT, { name: "diagram.svg" })).toBe(false);
    expect(fileAcceptMatches(PICTURE_ACCEPT, { name: "photo", type: "image/webp" })).toBe(true);
  });

  it("trusts the File's own MIME type over its extension", () => {
    expect(fileAcceptMatches("image/png", { name: "photo.png", type: "image/jpeg" })).toBe(false);
    expect(fileAcceptMatches("image/png", { name: "photo", type: "image/png" })).toBe(true);
  });

  it("maps known extensions to MIME types", () => {
    expect(mimeForName("Docs/holiday.JPEG")).toBe("image/jpeg");
    expect(mimeForName("no-extension")).toBe("");
  });
});
