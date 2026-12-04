import { describe, expect, it } from "vitest";
import {
  needsPhotoPreview,
  isArchiveFile,
  isAudioFile,
  isComicFile,
  isCsvFile,
  isDiagramFile,
  isFormFile,
  isImageFile,
  isMailbakFile,
  isMarkdownFile,
  isOfficeFile,
  isPdfFile,
  isSqliteFile,
  isTextFile,
  isWhiteboardFile,
  isVideoFile,
  OFFICE_FORMATS,
  OFFICE_SAVE_EXT,
  openableKind,
  viewerNeedsSession,
} from "./fileKinds.js";

describe("fileKinds", () => {
  it("classifies images, video, and text", () => {
    expect(isImageFile("DCIM/a.JPG")).toBe(true);
    expect(isVideoFile("clip.mp4")).toBe(true);
    expect(isTextFile("notes.txt")).toBe(true);
    expect(isTextFile("README")).toBe(true);
    expect(openableKind("photo.png")).toBe("image");
    expect(openableKind("movie.webm")).toBe("video");
    expect(openableKind("todo.md")).toBe("markdown");
    expect(openableKind("Notes.MARKDOWN")).toBe("markdown");
  });

  it("classifies markdown as its own kind, not text", () => {
    expect(isMarkdownFile("notes.md")).toBe(true);
    expect(isMarkdownFile("a/b/c/file.markdown")).toBe(true);
    expect(isMarkdownFile("note.txt")).toBe(false);
    expect(isTextFile("notes.md")).toBe(false);
    expect(isTextFile("notes.txt")).toBe(true);
  });

  it("opens audio, archives, office, csv, and preview kinds", () => {
    expect(isPdfFile("report.PDF")).toBe(true);
    expect(isAudioFile("song.mp3")).toBe(true);
    expect(isArchiveFile("pack.zip")).toBe(true);
    expect(isArchiveFile("src.tar.gz")).toBe(true);
    expect(isOfficeFile("Brief.docx")).toBe(true);
    expect(isCsvFile("Budget.csv")).toBe(true);
    expect(isComicFile("issue.cbz")).toBe(true);
    expect(openableKind("song.flac")).toBe("audio");
    expect(openableKind("pack.zip")).toBe("archive");
    expect(openableKind("deck.pptx")).toBe("office");
    expect(openableKind("budget.csv")).toBe("csv");
    expect(openableKind("notes.ipynb")).toBe("notebook");
    expect(openableKind("meet.ics")).toBe("calendar");
    expect(openableKind("ada.vcf")).toBe("contact");
    expect(openableKind("font.woff2")).toBe("font");
    expect(openableKind("map.geojson")).toBe("geo");
    expect(openableKind("mystery.bin")).toBe(null);
  });

  it("opens SQLite databases in the database editor", () => {
    expect(isSqliteFile("luna-demo.sqlite")).toBe(true);
    expect(isSqliteFile("archive.SQLITE3")).toBe(true);
    expect(isSqliteFile("data.db")).toBe(true);
    expect(isSqliteFile("notes.sqlite.bak")).toBe(false);
    expect(openableKind("luna-demo.sqlite")).toBe("sqlite");
    expect(openableKind("luna-demo.db")).toBe("sqlite");
    // A form's answers sidecar is still a real SQLite database.
    expect(isSqliteFile(".rsvp.lunaform.responses.sqlite")).toBe(true);
    expect(openableKind(".rsvp.lunaform.responses.sqlite")).toBe("sqlite");
  });

  it("classifies .lunaform files as forms, never text", () => {
    expect(isFormFile("RSVP.lunaform")).toBe(true);
    expect(isFormFile("forms/family reunion.LunaForm")).toBe(true);
    expect(isFormFile("notes.txt")).toBe(false);
    expect(openableKind("rsvp.lunaform")).toBe("form");
    expect(isTextFile("rsvp.lunaform")).toBe(false);
    // The answers database is binary and opens in the database editor.
    expect(isTextFile("rsvp.lunaform.responses.sqlite")).toBe(false);
    expect(openableKind("rsvp.lunaform.responses.sqlite")).toBe("sqlite");
  });

  it("classifies .lunamailbak files as email backups, never SQLite or text", () => {
    expect(isMailbakFile("Fastmail.lunamailbak")).toBe(true);
    expect(isMailbakFile("backups/Family Mail.LunaMailBak")).toBe(true);
    expect(isMailbakFile("notes.txt")).toBe(false);
    expect(isMailbakFile("Fastmail.lunamailbak.bak")).toBe(false);
    expect(openableKind("Fastmail.lunamailbak")).toBe("mailbak");
    expect(openableKind("backups/Family Mail.LunaMailBak")).toBe("mailbak");
    expect(openableKind("Fastmail.lunamailbak.bak")).toBe(null);
    // A SQLite container under the hood, but never the database editor's.
    expect(openableKind("backup.sqlite")).toBe("sqlite");
    expect(isTextFile("Fastmail.lunamailbak")).toBe(false);
    // Mail routes resolve by drive and path, so no editor session: Trash and
    // guests can still open it.
    expect(viewerNeedsSession("Fastmail.lunamailbak")).toBe(false);
  });

  it("classifies drawio files — including the self-previewing variants — as diagrams", () => {
    expect(isDiagramFile("flow.drawio")).toBe(true);
    expect(isDiagramFile("net/Map.DRAWIO")).toBe(true);
    expect(isDiagramFile("arch.drawio.svg")).toBe(true);
    expect(isDiagramFile("arch.drawio.png")).toBe(true);
    expect(openableKind("flow.drawio")).toBe("diagram");
    // The embedded-image variants must win over the image/text kinds they
    // would otherwise land in — the diagram is the document.
    expect(openableKind("arch.drawio.svg")).toBe("diagram");
    expect(openableKind("arch.drawio.png")).toBe("diagram");
    // A plain .svg/.png is still just an image/source file.
    expect(isDiagramFile("icon.svg")).toBe(false);
    expect(isDiagramFile("photo.png")).toBe(false);
    expect(openableKind("icon.svg")).toBe("text");
    expect(openableKind("photo.png")).toBe("image");
  });

  it("classifies .excalidraw files as whiteboards, never text", () => {
    expect(isWhiteboardFile("sketch.excalidraw")).toBe(true);
    expect(isWhiteboardFile("boards/Plan.EXCALIDRAW")).toBe(true);
    expect(isWhiteboardFile("notes.txt")).toBe(false);
    expect(openableKind("sketch.excalidraw")).toBe("whiteboard");
    // It is JSON under the hood — the whiteboard kind must win over text.
    expect(isTextFile("sketch.excalidraw")).toBe(false);
    // Embedded-scene variants keep their plain-file kinds — this npm build
    // can't write them back. .svg is a text/source file here, .png an image.
    expect(isWhiteboardFile("sketch.excalidraw.svg")).toBe(false);
    expect(openableKind("sketch.excalidraw.svg")).toBe("text");
    expect(openableKind("sketch.excalidraw.png")).toBe("image");
  });

  it("routes exactly the verified EuroOffice formats to the office editor", () => {
    // The table is the spec — every ext in it must classify as office, and
    // the real conversion check lives in office/x2tFormats.test.js.
    for (const ext of Object.keys(OFFICE_FORMATS)) {
      expect(openableKind(`a.${ext}`), `.${ext}`).toBe("office");
      expect(isOfficeFile(`a.${ext}`)).toBe(true);
    }
  });

  it("opens common 3D model formats in the 3D viewer", () => {
    for (const ext of ["stl", "obj", "glb", "gltf", "3mf", "ply", "fbx", "dae"]) {
      expect(openableKind(`part.${ext}`), ext).toBe("model");
    }
    expect(openableKind("PART.STL")).toBe("model");
  });

  it("rejects formats Luna has no implemented support for", () => {
    // 3D/CAD formats with no browser loader.
    for (const name of ["a.step", "a.stp", "a.iges", "a.blend", "a.dwg"]) {
      expect(openableKind(name), name).toBe(null);
    }
    // Office formats the bundled x2t can't read: doc, the cloud pointers,
    // iWork/WPS/HWP/StarOffice, diagrams, fixed-layout, mht/epub/fb2 as
    // office docs (epub still opens via the ebook kind).
    const notOffice = [
      "a.doc", "a.gdoc", "a.gsheet", "a.gslides", "a.pages", "a.numbers",
      "a.key", "a.wps", "a.et", "a.dps", "a.hwp", "a.sxw", "a.sxc", "a.sxi",
      "a.hml", "a.mht", "a.mhtml", "a.fb2", "a.vsdx", "a.vssm", "a.djvu",
      "a.xps", "a.oxps", "a.dot", "a.pot",
    ];
    for (const name of notOffice) {
      expect(isOfficeFile(name), name).toBe(false);
      expect(openableKind(name), name).toBe(null);
    }
    // excalidraw is not office — it has its own editor.
    expect(openableKind("board.excalidraw")).toBe("whiteboard");
    // pdf/epub are not office — they have their own viewers.
    expect(openableKind("report.pdf")).toBe("pdf");
    expect(openableKind("book.epub")).toBe("ebook");
    // csv/tsv preview via the table viewer, not the office converter.
    expect(openableKind("table.tsv")).toBe("csv");
    // No browser plays these; he'd see a broken <video>/<img> instead.
    expect(openableKind("movie.mkv")).toBe(null);
    expect(openableKind("pic.heic")).toBe(null);
  });

  it("sends only photos a browser can't show to the server for a preview", () => {
    for (const name of ["a.heic", "a.HEIF", "scan.tiff", "scan.tif", "IMG_1.NEF", "x.cr3", "x.dng", "x.raf"]) {
      expect(needsPhotoPreview(name), name).toBe(true);
      // The file viewer loads raw bytes, so it must not claim them either.
      expect(openableKind(name), name).toBe(null);
    }
    for (const name of ["a.jpg", "a.jfif", "a.webp", "a.avif", "a.bmp", "a.png", "a.gif"]) {
      expect(needsPhotoPreview(name), name).toBe(false);
      expect(openableKind(name), name).toBe("image");
    }
  });

  it("keeps save capability to formats that round-trip without silent loss", () => {
    // Every saveable ext must itself be an office ext.
    for (const ext of OFFICE_SAVE_EXT) {
      expect(OFFICE_FORMATS[ext], `.${ext} in OFFICE_FORMATS`).toBeTruthy();
    }
    // View-only: macros would be stripped; flat ODF and legacy have no writer.
    for (const ext of ["docm", "dotm", "xlsm", "xltm", "pptm", "potm",
      "fodt", "fods", "fodp", "xls", "xlt", "ppt", "pps"]) {
      expect(OFFICE_SAVE_EXT.has(ext), `.${ext}`).toBe(false);
    }
  });

  it("keeps plaintext formats on the text and markdown editors", () => {
    expect(openableKind("notes.txt")).toBe("text");
    expect(openableKind("page.html")).toBe("text");
    expect(openableKind("page.htm")).toBe("text");
    expect(openableKind("data.xml")).toBe("text");
    expect(openableKind("readme.md")).toBe("markdown");
    expect(isOfficeFile("notes.txt")).toBe(false);
    expect(isOfficeFile("readme.md")).toBe(false);
    expect(isOfficeFile("page.html")).toBe(false);
  });
});
