// Group 30: document viewers.
//
// Surfaces:
//   - the EPUB reader (EpubReader.jsx): its loading overlay, the contents
//     drawer and the paginated page turn foliate-js runs as a JS animation;
//   - the reader's progress bar, redrawn on every relocate (m-progress-scale);
//   - the markdown table editor's own CSS (markdownTables.css), which the
//     motion scan only sees as a CSS file, not as a recipe.
//
// The fake serves no real book: `Viewers/novel.epub` is 4096 zero bytes, so
// opening it from the list reaches the reader's error state (a real state,
// measured by `viewers/epub-damaged`). For the page turn the case installs a
// fetch shim for that one path that answers with a real 3-chapter EPUB built
// in this file (stored in Node, deflated, injected before the reader mounts).
// The paginator, the iframe and the animation are the app's own; only the
// bytes are a fixture. Nothing else about the reader is patched.

import { crc32, deflateRawSync } from "node:zlib";

const WIDE = { width: 1280, height: 800 };
const VIEWERS = { id: "files/view-epub", url: "/files/d1?path=Viewers" };
const MARKDOWN = { id: "files/view-markdown", url: "/files/d1?path=Viewers&file=readme.md" };
const ROW = 'li[data-file-path="Viewers/novel.epub"]';

/** A stored/deflated zip with no directory entries: enough for an EPUB. */
function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n & 0xffff); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
  for (const [name, raw] of entries) {
    const data = deflateRawSync(raw);
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(raw);
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0), u16(8), u16(0), u16(0),
      u32(crc), u32(data.length), u32(raw.length), u16(nameBuf.length), u16(0), nameBuf,
    ]);
    parts.push(local, data);
    central.push(Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(8), u16(0), u16(0),
      u32(crc), u32(data.length), u32(raw.length), u16(nameBuf.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), nameBuf,
    ]));
    offset += local.length + data.length;
  }
  const directory = Buffer.concat(central);
  return Buffer.concat([
    ...parts,
    directory,
    Buffer.concat([
      u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
      u32(directory.length), u32(offset), u16(0),
    ]),
  ]);
}

const PARAGRAPH =
  "The kitchen window was open and the evening air came in over the sink, carrying the smell of cut grass and the last of the day's warmth. Somewhere down the lane a dog answered another dog, and the kettle began its slow climb toward a whistle. ";

/** One chapter long enough to be several paginated screens. */
function chapter(n) {
  const paragraphs = Array.from(
    { length: 40 },
    (_, i) => `<p>${i + 1}. ${PARAGRAPH}${PARAGRAPH}</p>`,
  ).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Chapter ${n}</title></head>
<body><h1>Chapter ${n}</h1>${paragraphs}</body></html>`;
}

const BOOK = zip([
  ["mimetype", Buffer.from("application/epub+zip")],
  ["META-INF/container.xml", Buffer.from(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`)],
  ["OEBPS/content.opf", Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">urn:uuid:luna-motion-fixture</dc:identifier>
<dc:title>Fixture book</dc:title><dc:creator>Luna</dc:creator><dc:language>en</dc:language>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
<item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
<item id="c3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
</manifest>
<spine><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/></spine>
</package>`)],
  ["OEBPS/nav.xhtml", Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Contents</title></head><body><nav epub:type="toc" id="toc"><h1>Contents</h1><ol>
<li><a href="ch1.xhtml">One</a></li><li><a href="ch2.xhtml">Two</a></li><li><a href="ch3.xhtml">Three</a></li>
</ol></nav></body></html>`)],
  ["OEBPS/ch1.xhtml", Buffer.from(chapter(1))],
  ["OEBPS/ch2.xhtml", Buffer.from(chapter(2))],
  ["OEBPS/ch3.xhtml", Buffer.from(chapter(3))],
]);

/**
 * Answer the reader's byte fetch for novel.epub with the fixture book, after a
 * short delay so the reader's loading state is a state and not one frame.
 */
async function serveBook(page) {
  await page.evaluate((base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const original = window.fetch;
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input?.url || String(input);
      if (url.includes("/files/content") && url.includes("novel.epub")) {
        return new Promise((resolve) => {
          setTimeout(
            () => resolve(
              new Response(bytes, {
                status: 200,
                headers: { "content-type": "application/epub+zip" },
              }),
            ),
            250,
          );
        });
      }
      return original(input, init);
    };
  }, BOOK.toString("base64"));
}

async function wide(page) {
  await page.setViewportSize(WIDE);
}

/** Open the book from the folder listing and wait for the paginator. */
async function openBook(page) {
  await wide(page);
  await serveBook(page);
  await page.locator(ROW).first().dispatchEvent("click");
  await page.waitForFunction(
    () => document.querySelectorAll('button[aria-label="Next page"]').length === 2,
    null,
    { timeout: 30_000 },
  );
  // The paginator's own first layout and the reader's relayout settle.
  await page.waitForTimeout(600);
}

/** The reader's progress, as the chrome shows it. */
async function progress(page) {
  return page.evaluate(() =>
    Number(document.querySelector('[role="progressbar"][aria-label="Reading progress"]')
      ?.getAttribute("aria-valuenow") ?? -1),
  );
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // The reader's loading overlay ("Preparing pages") arrives late with
    // m-late and is replaced by the paginated book.
    id: "viewers/epub-open",
    group: "viewers",
    covers: ["m-late"],
    scenario: VIEWERS,
    ready: ROW,
    ms: 1600,
    async setup(page) {
      await wide(page);
      await serveBook(page);
    },
    async trigger(page) {
      await page.locator(ROW).first().dispatchEvent("click");
    },
  },
  {
    // A book the reader cannot open: its error text fades in over the chrome
    // instead of appearing on one frame.
    id: "viewers/epub-damaged",
    group: "viewers",
    covers: ["m-late"],
    scenario: VIEWERS,
    ready: ROW,
    ms: 900,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator(ROW).first().dispatchEvent("click");
    },
  },
  {
    // The page turn: foliate's paginator runs a 300ms requestAnimationFrame
    // loop that writes the container's scroll position while a paginated
    // iframe is on screen (js:epub-page-turn). The relocate at the end redraws
    // the progress bar, whose fill is a scaleX transition (m-progress-scale).
    id: "viewers/epub-page-turn",
    group: "viewers",
    covers: ["m-progress-scale", "js:epub-page-turn"],
    scenario: VIEWERS,
    ready: ROW,
    ms: 900,
    async setup(page) {
      await openBook(page);
    },
    async trigger(page) {
      const before = await progress(page);
      // A CSS selector, not getByRole: the ARIA engine would walk the whole
      // page (and the reader) inside the measured window.
      await page.locator('button[aria-label="Next page"]').last().dispatchEvent("click");
      await page.waitForTimeout(750);
      const after = await progress(page);
      if (after === before) throw new Error(`the page did not turn (progress ${before}%)`);
    },
  },
  {
    // The contents drawer: a 288px panel mounting over the live book iframe
    // with m-late.
    id: "viewers/epub-contents",
    group: "viewers",
    covers: ["m-late"],
    scenario: VIEWERS,
    ready: ROW,
    ms: 600,
    async setup(page) {
      await openBook(page);
    },
    async trigger(page) {
      await page.locator('button[aria-label="Table of contents"]').first().dispatchEvent("click");
      await page.waitForTimeout(450);
      const rows = await page.locator('[role="dialog"][aria-label="Table of contents"] li').count();
      if (rows === 0) throw new Error("the contents drawer did not open");
    },
  },
  {
    // The markdown table editor: hovering the table reveals its add-column and
    // add-row strips. The table sits inside the live preview of the open
    // markdown file, so this is the widget's own CSS (markdownTables.css).
    id: "viewers/markdown-table-reveal",
    group: "viewers",
    // The add strips appear with their first paint; nothing transitions, so
    // there is no motion to measure. Kept as a skip so it is on the record.
    covers: [],
    skip: "the table add strips are painted at opacity 1; no transition runs",
    scenario: MARKDOWN,
    ready: ".md-table-root",
    ms: 500,
    async setup(page) {
      await wide(page);
      await page.waitForSelector(".md-table-root", { timeout: 30_000 });
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      const box = await page.locator(".md-table-root").first().boundingBox();
      if (!box) throw new Error("the table is not laid out");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(320);
      const shown = await page.evaluate(() =>
        [...document.querySelectorAll(".md-table-add")].map(
          (el) => Number(getComputedStyle(el).opacity),
        ),
      );
      if (shown.length === 0 || shown.some((value) => value < 0.99)) {
        throw new Error(`the add strips did not appear (${shown.join(",")})`);
      }
    },
  },
  {
    // Office documents need a real lunad with the EuroOffice pack: the host
    // boots DocsAPI and x2t.wasm in an iframe over `/api/v1/office/session`,
    // which the fake does not answer. The files also have no motion of their
    // own (OfficeEditor/OfficeIssueCard animate nothing; the loading screen is
    // group 14's), so there is no animation here to pace on the fake.
    id: "viewers/office-open",
    group: "viewers",
    covers: [],
    skip: "office needs a real lunad with the EuroOffice pack (/api/v1/office/session, DocsAPI + x2t.wasm in an iframe); the fake answers neither, and these files animate nothing of their own",
    scenario: { id: "files/edit-office", url: "/files/d1?path=Viewers&file=report.docx" },
    ms: 1200,
  },
];
