import { describe, expect, it } from "vitest";

import { allowedFileKinds } from "./fileKinds.js";

describe("allowedFileKinds", () => {
  it("maps the builder enum to real extensions and MIME types", () => {
    expect(allowedFileKinds("images").exts).toEqual(["jpg", "jpeg", "png", "gif", "webp"]);
    expect(allowedFileKinds("images").accept).toContain("image/png");
    expect(allowedFileKinds("images").accept).not.toContain("pdf");
    expect(allowedFileKinds("pdf")).toMatchObject({ exts: ["pdf"], accept: "application/pdf,.pdf" });
    expect(allowedFileKinds("both").exts).toContain("pdf");
    expect(allowedFileKinds("both").exts).toContain("png");
  });

  it("defaults to photos and PDFs and still reads extension lists", () => {
    expect(allowedFileKinds(undefined).exts).toContain("pdf");
    expect(allowedFileKinds(["PNG", ".gif"]).exts).toEqual(["png", "gif"]);
    expect(allowedFileKinds("png, jpg").accept).toBe(".png,.jpg");
  });
});
