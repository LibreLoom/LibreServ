/** Classify drive files for in-app open/edit. Matches lunad `inline_safe` for view. */

// heic/heif/hif, tiff and camera RAW are left out on purpose: lunad makes a
// JPEG for photos grids and the lightbox, but the file viewer loads raw bytes
// and no browser we target can display them natively.
const IMAGE_EXT = new Set([
  "jpg", "jpeg", "jpe", "jfif", "png", "apng", "gif", "webp", "bmp", "ico", "avif",
]);

// mkv, wmv etc. are not here: browsers can't play them in <video>, so a
// "video" kind would only surface the player's own error notice.
const VIDEO_EXT = new Set([
  "mp4", "webm", "ogv", "mov", "m4v",
]);

// HEIC/HEIF stills — no browser we target decodes them; lunad serves a
// transcoded JPEG preview/thumb instead.
const HEIC_EXT = new Set(["heic", "heif", "hif"]);

// Everything else Photos accepts that a browser cannot show as is: TIFF and
// camera RAW. Keep in step with `photos/formats.rs` (browser_native = false).
const PREVIEW_ONLY_EXT = new Set([
  "tif", "tiff",
  "dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "orf", "rw2", "raf", "pef", "srw",
]);

/** Plaintext we let people edit in Luna (saved via upload). */
const TEXT_EXT = new Set([
  "txt", "text", "json", "jsonc", "jsonl",
  "xml", "yaml", "yml", "toml", "ini", "cfg", "conf", "log",
  "css", "scss", "less", "html", "htm", "svg",
  "js", "jsx", "mjs", "cjs", "ts", "tsx",
  "py", "rs", "go", "java", "c", "h", "cpp", "hpp", "cs",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "env", "gitignore", "dockerfile", "makefile", "r", "rb", "php",
  "sql", "graphql", "vue", "svelte",
]);

/** Markdown — editable text with a rendered preview (MarkdownEditor). */
const MARKDOWN_EXT = new Set(["md", "markdown"]);

const PDF_EXT = new Set(["pdf"]);

const AUDIO_EXT = new Set([
  "mp3", "m4a", "aac", "ogg", "oga", "flac", "wav", "opus",
]);

const ARCHIVE_EXT = new Set([
  "zip", "tar", "tgz", "gz", "bz2", "xz", "7z", "rar",
]);

const EBOOK_EXT = new Set(["epub"]);

const COMIC_EXT = new Set(["cbz", "cbr"]);

const FONT_EXT = new Set(["ttf", "otf", "woff", "woff2"]);

const NOTEBOOK_EXT = new Set(["ipynb"]);

const GEO_EXT = new Set(["geojson", "gpx", "kml"]);

const CALENDAR_EXT = new Set(["ics"]);

const CONTACT_EXT = new Set(["vcf"]);

/**
 * Formats the bundled EuroOffice pack can actually open, mapped to their
 * DocsAPI documentType. The api.js "supported types" regex declares ~100
 * exts, but most of those converters aren't in the shipped x2t.wasm — every
 * ext here is verified by a real conversion in
 * src/components/files/office/x2tFormats.test.js. Add nothing the test
 * doesn't cover. Deliberately absent: doc (reader absent in this build),
 * csv/tsv (see the "csv" kind below), pdf/djvu/xps/oxps, epub/fb2,
 * mht/mhtml (the converter hangs on them), the vsdx family, iWork/WPS/HWP/
 * StarOffice formats, and gdoc/gsheet/gslides (offsite pointer files, not
 * documents). Mirrors document_type_for in lunad's api/office.rs.
 */
export const OFFICE_FORMATS = {
  // word
  docx: "word", docm: "word", dotx: "word", dotm: "word",
  docxf: "word", oform: "word",
  odt: "word", fodt: "word", ott: "word",
  rtf: "word",
  // cell
  xlsx: "cell", xlsm: "cell", xltx: "cell", xltm: "cell", xlsb: "cell",
  ods: "cell", fods: "cell", ots: "cell",
  xls: "cell", xlt: "cell",
  // slide
  pptx: "slide", pptm: "slide", ppsx: "slide", ppsm: "slide",
  potx: "slide", potm: "slide",
  odp: "slide", fodp: "slide", otp: "slide",
  ppt: "slide", pps: "slide",
};

/**
 * Formats x2t can write back without silent loss — the editor only enables
 * saving for these. Macro-enabled OOXML is view-only: x2t writes the file
 * but strips the embedded VBA project. Flat ODF (fodt/fods/fodp) and legacy
 * xls/ppt have no writer at all in this build.
 */
export const OFFICE_SAVE_EXT = new Set([
  "docx", "dotx", "docxf", "oform", "rtf", "odt", "ott",
  "xlsx", "xltx", "xlsb", "ods", "ots",
  "pptx", "ppsx", "potx", "odp", "otp",
]);

// csv/tsv get their own lightweight table preview — the pack can't convert
// them at all (verified), so classifying them as office produced a raw
// converter error screen.
const CSV_EXT = new Set(["csv", "tsv"]);

// SQLite databases open in the in-browser editor. A form's answers sidecar
// is a SQLite database too; the editor routes its saves through the form's
// revisioned endpoint so live answers cannot be overwritten.
const SQLITE_EXT = new Set(["sqlite", "sqlite3", "db"]);

// Luna Forms documents — they open in the fullscreen builder, not a viewer.
const FORM_EXT = new Set(["lunaform"]);

// Luna Mail Backup files — a SQLite container, but the email backup editor
// owns it, never the database editor. Not in viewerNeedsSession: the mail
// routes resolve by drive and path, so they need no editor session.
const MAILBAK_EXT = new Set(["lunamailbak"]);

// diagrams.net documents — the Google Drawings replacement. Plain `.drawio`
// is XML; `.drawio.svg`/`.drawio.png` are self-describing previews that embed
// the diagram XML inside an image, so they edit in the same editor instead of
// landing in the image kind.
const DIAGRAM_EXT = new Set(["drawio"]);

// Excalidraw whiteboards — scene JSON. `.excalidraw.svg`/`.png` keep their
// plain-file kinds (.svg is text here, .png an image): this npm build can't
// write the embedded-scene variants back, so they never open the editor.
const WHITEBOARD_EXT = new Set(["excalidraw"]);

// 3D models the viewer can draw (three.js loaders). STEP/IGES/Blender/etc.
// have no browser loader and stay unopenable.
const MODEL_EXT = new Set(["stl", "obj", "glb", "gltf", "3mf", "ply", "fbx", "dae"]);

/** @param {string} name */
export function fileExtension(name) {
  const str = String(name || "");
  const slash = str.lastIndexOf("/");
  const base = slash >= 0 ? str.slice(slash + 1) : str;
  const lower = base.toLowerCase();
  // Compound archives
  if (lower.endsWith(".tar.gz")) return "tar.gz";
  if (lower.endsWith(".tar.bz2")) return "tar.bz2";
  if (lower.endsWith(".tar.xz")) return "tar.xz";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

/** @param {string} name */
export function isImageFile(name) {
  return IMAGE_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isVideoFile(name) {
  return VIDEO_EXT.has(fileExtension(name));
}

/**
 * Photos the browser can't show as is (HEIC, TIFF, camera RAW): lunad serves
 * a JPEG made from them to the lightbox.
 * @param {string} name
 */
export function needsPhotoPreview(name) {
  const ext = fileExtension(name);
  return HEIC_EXT.has(ext) || PREVIEW_ONLY_EXT.has(ext);
}

/** @param {string} name */
export function isTextFile(name) {
  const str = String(name || "");
  const slash = str.lastIndexOf("/");
  const base = slash >= 0 ? str.slice(slash + 1) : str;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (TEXT_EXT.has(ext)) return true;
  // No extension -> treat as plain text only for short common names.
  if (!ext) {
    return /^(readme|license|licence|changelog|todo|authors|copying)$/i.test(base);
  }
  return false;
}

/** @param {string} name */
export function isMarkdownFile(name) {
  return MARKDOWN_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isPdfFile(name) {
  return PDF_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isAudioFile(name) {
  return AUDIO_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isArchiveFile(name) {
  const ext = fileExtension(name);
  if (ARCHIVE_EXT.has(ext)) return true;
  return ext === "tar.gz" || ext === "tar.bz2" || ext === "tar.xz";
}

/** @param {string} name */
export function isEbookFile(name) {
  return EBOOK_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isComicFile(name) {
  return COMIC_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isFontFile(name) {
  return FONT_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isNotebookFile(name) {
  return NOTEBOOK_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isGeoFile(name) {
  return GEO_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isCalendarFile(name) {
  return CALENDAR_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isContactFile(name) {
  return CONTACT_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isModelFile(name) {
  return MODEL_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isOfficeFile(name) {
  return fileExtension(name) in OFFICE_FORMATS;
}

export function isCsvFile(name) {
  return CSV_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isFormFile(name) {
  return FORM_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isMailbakFile(name) {
  return MAILBAK_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isSqliteFile(name) {
  return SQLITE_EXT.has(fileExtension(name));
}

/** @param {string} name */
export function isDiagramFile(name) {
  const str = String(name || "");
  const slash = str.lastIndexOf("/");
  const base = (slash >= 0 ? str.slice(slash + 1) : str).toLowerCase();
  return (
    DIAGRAM_EXT.has(fileExtension(base)) ||
    base.endsWith(".drawio.svg") ||
    base.endsWith(".drawio.png")
  );
}

/** @param {string} name */
export function isWhiteboardFile(name) {
  return WHITEBOARD_EXT.has(fileExtension(name));
}

/**
 * Does opening this name need a server-side editor session (EuroOffice,
 * forms builder, diagrams)? Session endpoints only resolve writable file
 * paths, so these kinds can't open from read-only Trash.
 *
 * @param {string} name
 */
export function viewerNeedsSession(name) {
  const kind = openableKind(name);
  return (
    kind === "office" ||
    kind === "form" ||
    kind === "diagram" ||
    kind === "whiteboard"
  );
}

/**
 * @typedef {"image"|"video"|"text"|"markdown"|"pdf"|"audio"|"archive"|"ebook"|"comic"|"font"|"notebook"|"geo"|"calendar"|"contact"|"office"|"csv"|"form"|"diagram"|"whiteboard"|"sqlite"|"model"|"mailbak"} OpenableKind
 */

/**
 * @param {string} name
 * @returns {OpenableKind | null}
 */
export function openableKind(name) {
  const str = String(name || "");
  const slash = str.lastIndexOf("/");
  const base = slash >= 0 ? str.slice(slash + 1) : str;
  const lower = base.toLowerCase();
  let ext;
  if (lower.endsWith(".tar.gz")) ext = "tar.gz";
  else if (lower.endsWith(".tar.bz2")) ext = "tar.bz2";
  else if (lower.endsWith(".tar.xz")) ext = "tar.xz";
  else {
    const dot = base.lastIndexOf(".");
    ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  }
  // Form documents are JSON under the hood; classify them before anything
  // text-adjacent can claim them.
  if (FORM_EXT.has(ext)) return "form";
  // A SQLite container under the hood too; the backup editor reads it.
  if (MAILBAK_EXT.has(ext)) return "mailbak";
  // Before image: `x.drawio.svg`/`.png` are diagrams that happen to render —
  // the editor is the point, the embedded image is just its preview.
  if (
    DIAGRAM_EXT.has(ext) ||
    lower.endsWith(".drawio.svg") ||
    lower.endsWith(".drawio.png")
  ) {
    return "diagram";
  }
  // Before text: `.excalidraw` is JSON — the editor, not the text surface.
  if (WHITEBOARD_EXT.has(ext)) return "whiteboard";
  if (SQLITE_EXT.has(ext)) return "sqlite";
  if (IMAGE_EXT.has(ext)) return "image";
  if (VIDEO_EXT.has(ext)) return "video";
  if (Object.hasOwn(OFFICE_FORMATS, ext)) return "office";
  if (PDF_EXT.has(ext)) return "pdf";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (EBOOK_EXT.has(ext)) return "ebook";
  if (COMIC_EXT.has(ext)) return "comic";
  if (FONT_EXT.has(ext)) return "font";
  if (MODEL_EXT.has(ext)) return "model";
  if (NOTEBOOK_EXT.has(ext)) return "notebook";
  if (GEO_EXT.has(ext)) return "geo";
  if (CALENDAR_EXT.has(ext)) return "calendar";
  if (CONTACT_EXT.has(ext)) return "contact";
  if (ARCHIVE_EXT.has(ext) || ext === "tar.gz" || ext === "tar.bz2" || ext === "tar.xz") {
    return "archive";
  }
  if (CSV_EXT.has(ext)) return "csv";
  if (MARKDOWN_EXT.has(ext)) return "markdown";
  if (TEXT_EXT.has(ext)) return "text";
  if (!ext && /^(readme|license|licence|changelog|todo|authors|copying)$/i.test(base)) {
    return "text";
  }
  return null;
}

/**
 * True when a file opens in the full-screen photo/video lightbox.
 * @param {string} name
 */
export function isLightboxMedia(name) {
  const kind = openableKind(name);
  return kind === "image" || kind === "video";
}
