import { chromium } from "../../web/node_modules/playwright/index.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const output = process.argv[2] || path.join(here, "slide3-matrix.png");

const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1600, height: 800 },
  deviceScaleFactor: 2,
});
await page.goto(pathToFileURL(path.join(here, "slide3.html")).href);
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(150);

const report = await page.evaluate(() => {
  const wrap = [];
  for (const note of document.querySelectorAll(".note, .label, .product-name, .product-sub, .section-note, .kicker, .finish, .legend-items, .legend-item")) {
    const style = getComputedStyle(note);
    const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
    const lines = Math.round(note.getBoundingClientRect().height / lineHeight);
    if (note.classList.contains("note") && lines > 1) wrap.push(note.textContent);
  }
  const overflow = [...document.querySelectorAll(".note, .label, .cell, .feature, .product, .head-label, .legend-items")]
    .filter((el) => el.scrollWidth > el.clientWidth + 1)
    .map((el) => el.textContent.trim());
  const footer = document.querySelector("footer").getBoundingClientRect();
  const matrix = document.querySelector(".matrix").getBoundingClientRect();
  const poster = document.querySelector(".poster").getBoundingClientRect();
  return {
    wrappedNotes: wrap,
    overflow,
    matrixTop: Math.round(matrix.top),
    matrixBottom: Math.round(matrix.bottom),
    footerTop: Math.round(footer.top),
    footerBottom: Math.round(footer.bottom),
    posterBottom: Math.round(poster.bottom),
    fineprintHeight: Math.round(document.querySelector(".fineprint").getBoundingClientRect().height),
    rowHeight: Math.round(document.querySelector(".row").getBoundingClientRect().height * 10) / 10,
  };
});

console.log(JSON.stringify(report, null, 2));
await page.screenshot({ path: output, type: "png" });
await browser.close();
console.log(`wrote ${output}`);
