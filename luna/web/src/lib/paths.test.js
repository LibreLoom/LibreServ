import { describe, expect, it } from "vitest";
import {
  fileHref,
  folderHref,
  parentPath,
  searchResultHref,
} from "./paths.js";

describe("searchResultHref", () => {
  it("opens a folder hit into that folder", () => {
    expect(
      searchResultHref({
        drive_id: "d1",
        path: "Documents/taxes-2024",
        parent: "Documents",
        kind: "dir",
      }),
    ).toBe("/files/d1?path=Documents%2Ftaxes-2024");
  });

  it("opens a root folder hit with a path query", () => {
    expect(
      searchResultHref({
        drive_id: "d1",
        path: "album",
        parent: "",
        kind: "dir",
      }),
    ).toBe("/files/d1?path=album");
  });

  it("opens a file hit in its parent and selects the file", () => {
    expect(
      searchResultHref({
        drive_id: "d1",
        path: "album/beach.jpg",
        parent: "album",
        kind: "file",
      }),
    ).toBe("/files/d1?path=album&select=album%2Fbeach.jpg");
  });

  it("selects a root-level file without a path query", () => {
    expect(
      searchResultHref({
        drive_id: "d1",
        path: "notes.txt",
        parent: "",
        kind: "file",
      }),
    ).toBe("/files/d1?select=notes.txt");
  });

  it("derives parent from path when parent is omitted", () => {
    expect(
      searchResultHref({
        drive_id: "d1",
        path: "Documents/taxes.pdf",
        kind: "file",
      }),
    ).toBe("/files/d1?path=Documents&select=Documents%2Ftaxes.pdf");
  });

  it("opens a mail message at that message in its backup viewer", () => {
    expect(
      searchResultHref({
        drive_id: "d1",
        path: "backups/Fastmail.lunamailbak/Inbox/981",
        parent: "backups/Fastmail.lunamailbak/Inbox",
        kind: "message",
        container: "backups/Fastmail.lunamailbak",
        message_id: 981,
      }),
    ).toBe("/files/d1?path=backups&file=Fastmail.lunamailbak&message=981");
  });
});

describe("folderHref / parentPath", () => {
  it("builds drive and folder hrefs", () => {
    expect(folderHref("d1", "")).toBe("/files/d1");
    expect(folderHref("d1", "album")).toBe("/files/d1?path=album");
  });

  it("returns parent folders", () => {
    expect(parentPath("")).toBe(null);
    expect(parentPath("album")).toBe("");
    expect(parentPath("album/beach.jpg")).toBe("album");
  });
});

describe("fileHref", () => {
  it("builds file href at drive root", () => {
    expect(fileHref("d1", "notes.txt")).toBe("/files/d1?file=notes.txt");
  });

  it("builds file href inside a subfolder", () => {
    expect(fileHref("d1", "Documents/taxes.pdf")).toBe("/files/d1?path=Documents&file=taxes.pdf");
  });

  it("builds file href inside nested subfolders", () => {
    expect(fileHref("d1", "Documents/2024/work/taxes.pdf")).toBe("/files/d1?path=Documents%2F2024%2Fwork&file=taxes.pdf");
  });
});
