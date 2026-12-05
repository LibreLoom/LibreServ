/**
 * Split text into paragraphs (blank line between them) and bullet lists
 * (lines that start with "- "). Plain text only: nothing the owner types is
 * ever read as HTML.
 * @param {string} text
 * @returns {Array<{ kind: "p", text: string } | { kind: "ul", items: string[] }>}
 */
export function formattedBlocks(text) {
  /** @type {Array<{ kind: "p", text: string } | { kind: "ul", items: string[] }>} */
  const blocks = [];
  for (const line of String(text || "").split("\n")) {
    const bullet = /^\s*-\s+(.*)$/.exec(line);
    const last = blocks[blocks.length - 1];
    if (bullet) {
      if (last?.kind === "ul") last.items.push(bullet[1]);
      else blocks.push({ kind: "ul", items: [bullet[1]] });
    } else if (line.trim() === "") {
      blocks.push({ kind: "p", text: "" });
    } else if (last?.kind === "p" && last.text !== "") {
      last.text += `\n${line}`;
    } else {
      blocks.push({ kind: "p", text: line });
    }
  }
  return blocks.filter((b) => b.kind === "ul" || b.text !== "");
}
