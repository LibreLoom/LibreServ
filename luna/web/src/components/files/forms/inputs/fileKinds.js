/**
 * Which files a file or multi_file question takes. The builder stores
 * `config.allowedFiles` as "images", "pdf" or "both" (the default); lunad reads
 * it the same way. A list of extensions is still understood, for older callers.
 */
const IMAGE_EXTS = ["jpg", "jpeg", "png", "gif", "webp"];
const IMAGE_MIME = ["image/jpeg", "image/png", "image/gif", "image/webp"];

/**
 * @param {unknown} allowed
 * @returns {{ exts: string[], accept: string, label: string }}
 */
export function allowedFileKinds(allowed) {
  const key = typeof allowed === "string" ? allowed.trim().toLowerCase() : "";
  if (key === "images") {
    return {
      exts: IMAGE_EXTS,
      accept: [...IMAGE_MIME, ...IMAGE_EXTS.map((e) => `.${e}`)].join(","),
      label: "a photo (JPG, PNG, GIF, or WebP)",
    };
  }
  if (key === "pdf") return { exts: ["pdf"], accept: "application/pdf,.pdf", label: "a PDF" };
  const list = Array.isArray(allowed) ? allowed : key && key !== "both" ? key.split(/[\s,]+/) : [];
  const exts = list.map((x) => String(x).trim().toLowerCase().replace(/^\./, "")).filter(Boolean);
  if (exts.length) return { exts, accept: exts.map((e) => `.${e}`).join(","), label: `a ${exts.join(", ")} file` };
  return {
    exts: [...IMAGE_EXTS, "pdf"],
    accept: [...IMAGE_MIME, "application/pdf", ...IMAGE_EXTS.map((e) => `.${e}`), ".pdf"].join(","),
    label: "a photo (JPG, PNG, GIF, or WebP) or a PDF",
  };
}
