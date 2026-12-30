/**
 * Live-preview decorations for the Markdown editor — the "type source, see
 * it rendered" mode. A ViewPlugin walks the syntax tree over the visible
 * ranges and:
 *
 *   - hides syntax marks (`**`, `#`, `>`, backticks, `[…](…)` furniture)
 *     whenever the cursor is NOT on that line/range — move the cursor in
 *     and the raw markdown reappears so the file stays honest
 *   - styles the content (headings scale, bold is bold, links underline,
 *     inline code gets a pill, blockquotes get a bar, fenced code a layer)
 *   - swaps `- ` list marks for `•`, task markers for real checkboxes,
 *     `---` rules for a hairline, and `![alt](src)` for an inline image
 *
 * All classes are themed in editorTheme.js (previewTheme).
 */

import { syntaxTree } from "@codemirror/language";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
} from "@codemirror/view";
import { RangeSet, StateField } from "@codemirror/state";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { TableWidget, tableControllers } from "./markdownTables.js";
import MermaidDiagram from "./MermaidDiagram.jsx";
import { loadMermaid } from "./mermaidSvg.js";

const hide = Decoration.replace({});
/** Decorations are immutable and reusable; build one per class, not per span. */
const lineDecos = new Map();
const markDecos = new Map();
const lineDeco = (cls) => {
  let deco = lineDecos.get(cls);
  if (!deco) {
    deco = Decoration.line({ attributes: { class: cls } });
    lineDecos.set(cls, deco);
  }
  return deco;
};
const markDeco = (cls) => {
  let deco = markDecos.get(cls);
  if (!deco) {
    deco = Decoration.mark({ class: cls });
    markDecos.set(cls, deco);
  }
  return deco;
};

/** Task-list checkbox — a real input so clicking toggles `[ ]` <-> `[x]`. */
class CheckboxWidget extends WidgetType {
  /** @param {boolean} checked @param {number} pos TaskMarker.from */
  constructor(checked, pos) {
    super();
    this.checked = checked;
    this.pos = pos;
  }
  eq(other) {
    return other.checked === this.checked && other.pos === this.pos;
  }
  toDOM(view) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-lp-task";
    input.checked = this.checked;
    input.setAttribute("aria-label", this.checked ? "Done. Click to mark as not done." : "Not done. Click to mark as done.");
    input.addEventListener("mousedown", (event) => {
      event.preventDefault();
      // `[x]` — the state char sits one byte into the marker.
      view.dispatch({
        changes: { from: this.pos + 1, to: this.pos + 2, insert: this.checked ? " " : "x" },
        userEvent: "input.taskToggle",
      });
    });
    return input;
  }
  ignoreEvent() {
    return false;
  }
}

/** Inline image preview for `![alt](src)` — resolved via a callback so the
 * editor can map relative paths against the file's folder on the drive. */
class ImageWidget extends WidgetType {
  /** @param {string} alt @param {string | null} src */
  constructor(alt, src) {
    super();
    this.alt = alt;
    this.src = src;
  }
  eq(other) {
    return other.alt === this.alt && other.src === this.src;
  }
  toDOM() {
    if (!this.src) {
      const chip = document.createElement("span");
      chip.className = "cm-lp-image-broken";
      chip.textContent = this.alt ? `Image: ${this.alt}` : "Image";
      return chip;
    }
    const wrap = document.createElement("span");
    wrap.className = "cm-lp-image";
    const img = document.createElement("img");
    img.src = this.src;
    img.alt = this.alt || "";
    img.loading = "lazy";
    img.addEventListener("error", () => {
      wrap.className = "cm-lp-image-broken";
      wrap.textContent = this.alt ? `Image: ${this.alt}` : "Image";
    });
    wrap.appendChild(img);
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

/** `•` in place of the raw `-`/`*`/`+` list mark. */
class BulletWidget extends WidgetType {
  eq(other) {
    return other instanceof BulletWidget;
  }
  toDOM() {
    const span = document.createElement("span");
    span.textContent = "•";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
  ignoreEvent() {
    return true;
  }
}

/**
 * Last measured height per chart. A widget re-inserted after its source was
 * shown starts at the height it had last time, so the document does not
 * resize twice (estimate, then the real SVG).
 * @type {Map<string, number>}
 */
const widgetHeights = new Map();

/**
 * A rendered diagram standing in for a ```mermaid fence the cursor is not
 * inside. Move the cursor in and the source reappears, like every other
 * live-preview format. Rendered by the same component Read mode uses, so the
 * loading state, theme and SVG cache are shared.
 */
class MermaidWidget extends WidgetType {
  /**
   * @param {string} chart
   * @param {number} from Start of the fence, so a click can reveal it.
   */
  constructor(chart, from) {
    super();
    this.chart = chart;
    this.from = from;
    this.placedHeight = widgetHeights.get(chart) ?? 160;
  }
  eq(other) {
    return (
      other instanceof MermaidWidget &&
      other.chart === this.chart &&
      other.from === this.from
    );
  }
  get estimatedHeight() {
    return this.placedHeight;
  }
  /** @param {EditorView} view */
  toDOM(view) {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-mermaid";
    // Clicking the picture is how you get back to its source.
    wrap.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      view.dispatch({ selection: { anchor: this.from } });
      view.focus();
    });
    const root = createRoot(wrap);
    queueMicrotask(() => root.render(createElement(MermaidDiagram, { chart: this.chart })));
    // The spinner and then the SVG arrive after mount. Tell CodeMirror to
    // measure, and if the picture grew while the caret sits below it, move
    // the scroll by the same distance so the caret's line stays put.
    const measure = new MutationObserver(() => {
      view.requestMeasure();
      setTimeout(() => {
        if (!wrap.isConnected) return;
        const height = wrap.offsetHeight;
        if (height <= 0) return;
        widgetHeights.set(this.chart, height);
        const head = view.state.selection.main.head;
        if (height !== this.placedHeight && head > this.from) {
          view.scrollDOM.scrollTop += height - this.placedHeight;
        }
        this.placedHeight = height;
      }, 0);
    });
    measure.observe(wrap, { childList: true, subtree: true });
    Object.assign(wrap, { _mermaidRoot: root, _mermaidMeasure: measure });
    return wrap;
  }
  /** @param {HTMLElement} dom */
  destroy(dom) {
    const { _mermaidRoot: root, _mermaidMeasure: measure } = /** @type {any} */ (dom);
    measure?.disconnect();
    // React refuses a synchronous unmount during a CM view update — defer.
    if (root) queueMicrotask(() => root.unmount());
  }
}

/**
 * The chart text when `node` is a ```mermaid fence, else null.
 * @param {import("@lezer/common").SyntaxNodeRef} node
 * @param {import("@codemirror/state").EditorState} state
 */
function mermaidChartOf(node, state) {
  const info = node.node.getChild("CodeInfo");
  if (!info) return null;
  const lang = state.sliceDoc(info.from, info.to).trim().split(/\s+/)[0];
  if (lang !== "mermaid") return null;
  const text = node.node.getChild("CodeText");
  const chart = text ? state.sliceDoc(text.from, text.to) : "";
  return chart.trim() ? chart : null;
}

const MARK_NODES = new Set([
  "HeaderMark",
  "EmphasisMark",
  "CodeMark",
  "LinkMark",
  "QuoteMark",
  "LinkTitle",
  "URL",
]);

const HEADING_CLASSES = {
  ATXHeading1: "cm-lp-h1",
  ATXHeading2: "cm-lp-h2",
  ATXHeading3: "cm-lp-h3",
  ATXHeading4: "cm-lp-h4",
  ATXHeading5: "cm-lp-h5",
  ATXHeading6: "cm-lp-h6",
  SetextHeading1: "cm-lp-h1",
  SetextHeading2: "cm-lp-h2",
};

const INLINE_STYLES = {
  Emphasis: "cm-lp-italic",
  StrongEmphasis: "cm-lp-bold",
  Strikethrough: "cm-lp-strike",
  InlineCode: "cm-lp-code",
  Link: "cm-lp-link",
};

/**
 * Does any selection range touch [from, to)? For block marks we check the
 * whole line instead so a cursor anywhere on the line reveals the syntax.
 * @param {import("@codemirror/state").EditorState} state
 */
function rangeActive(state, from, to) {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

/** @param {import("@codemirror/state").EditorState} state */
function lineActive(state, pos) {
  const line = state.doc.lineAt(pos);
  return rangeActive(state, line.from, line.to);
}

/**
 * Does any selection range's line touch [from, to)? Inline formatting keeps
 * its raw marks visible while the cursor sits anywhere on that line, so
 * nested or 3+ asterisk runs never hide part of the line being edited.
 * @param {import("@codemirror/state").EditorState} state
 */
function lineRangeActive(state, from, to) {
  for (const range of state.selection.ranges) {
    for (const pos of [range.from, range.to]) {
      const line = state.doc.lineAt(pos);
      if (line.from <= to && line.to >= from) return true;
    }
  }
  return false;
}

function buildDecorations(view, resolveImage) {
  // Collected unsorted — a node can emit decorations for several lines plus
  // marks between them, so RangeSet.of sorts the final set instead of
  // requiring emission in document order.
  /** @type {{ from: number, to: number, value: Decoration }[]} */
  const decos = [];
  const quoteLines = new Set();
  const { state } = view;

  /** @param {number} from @param {number} to @param {Decoration} deco */
  const add = (from, to, deco) => decos.push({ from, to, value: deco });

  /** Push a line decoration on the line containing `pos`. */
  const decorateLine = (pos, cls) => {
    const line = state.doc.lineAt(pos);
    add(line.from, line.from, lineDeco(cls));
  };

  /**
   * Hide child marks of a node. With `perLine` a mark stays hidden unless
   * the cursor is on the mark's own line (block furniture: `>`, `#`, list
   * marks); otherwise the marks hide unless the cursor is on a line the node
   * touches (inline furniture: `**`, backticks, link brackets).
   * @param {import("@lezer/common").SyntaxNodeRef} node
   */
  const hideMarks = (node, markNames, perLine = false) => {
    if (!perLine && lineRangeActive(state, node.from, node.to)) return;
    for (const childName of markNames) {
      for (const mark of node.node.getChildren(childName)) {
        if (perLine && lineActive(state, mark.from)) continue;
        add(mark.from, mark.to, hide);
      }
    }
  };

  const tree = syntaxTree(state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const { name, from: nFrom, to: nTo } = node;

        // The markdownTables widget owns the whole Table range — don't
        // descend into it decorating marks nobody can see.
        if (name === "Table") return false;

        if (HEADING_CLASSES[name]) {
          decorateLine(nFrom, HEADING_CLASSES[name]);
          if (name.startsWith("ATXHeading")) {
            let hiddenTo = -1;
            for (const mark of node.node.getChildren("HeaderMark")) {
              if (lineActive(state, mark.from)) continue;
              const line = state.doc.lineAt(mark.from);
              let from = mark.from;
              let to = mark.to;
              if (mark.from === nFrom) {
                if (/^[ \t]*$/.test(state.sliceDoc(line.from, from))) from = line.from;
              } else {
                from -= /[ \t]*$/.exec(state.sliceDoc(nFrom, from))[0].length;
              }
              to += /^[ \t]*/.exec(state.sliceDoc(to, line.to))[0].length;
              from = Math.max(from, hiddenTo);
              if (to > from) add(from, to, hide);
              hiddenTo = to;
            }
          } else {
            hideMarks(node, ["HeaderMark"], true);
          }
          return;
        }

        if (name in INLINE_STYLES) {
          const cls = INLINE_STYLES[name];
          if (name === "Link") {
            // Content is the label text; hide all link furniture.
            hideMarks(node, ["LinkMark", "URL", "LinkTitle"]);
          } else if (name === "InlineCode") {
            hideMarks(node, ["CodeMark"]);
          } else {
            hideMarks(node, ["EmphasisMark", "StrikethroughMark"]);
          }
          add(nFrom, nTo, markDeco(cls));
          return;
        }

        if (name === "Image") {
          if (rangeActive(state, nFrom, nTo)) return;
          const urlNode = node.node.getChild("URL");
          const text = state.sliceDoc(nFrom, nTo);
          const alt = /!\[([^\]]*)\]/.exec(text)?.[1] ?? "";
          const rawSrc = urlNode ? state.sliceDoc(urlNode.from, urlNode.to) : "";
          const src = resolveImage ? resolveImage(rawSrc) : null;
          add(
            nFrom,
            nTo,
            Decoration.replace({ widget: new ImageWidget(alt, src) }),
          );
          return false;
        }

        if (name === "Blockquote") {
          // Every line in the quote gets the bar; the `>` marks hide on
          // lines away from the cursor. Nested quotes reuse the outer line,
          // so only decorate each line once.
          const startLine = state.doc.lineAt(nFrom);
          const endLine = state.doc.lineAt(nTo);
          for (let l = startLine.number; l <= endLine.number; l += 1) {
            const lineFrom = state.doc.line(l).from;
            if (quoteLines.has(lineFrom)) continue;
            quoteLines.add(lineFrom);
            decorateLine(lineFrom, "cm-lp-quote");
          }
          return;
        }

        if (name === "QuoteMark") {
          // Continuation lines put their `>` marks under the paragraph, not
          // the Blockquote, so hide marks wherever they appear in the tree.
          if (!lineActive(state, nFrom)) add(nFrom, nTo, hide);
          return false;
        }

        if (name === "FencedCode") {
          // A mermaid fence the cursor is away from is the field's block
          // widget below — don't also style and hide its raw marks.
          if (mermaidChartOf(node, state) && !rangeActive(state, nFrom, nTo)) {
            return false;
          }
          const startLine = state.doc.lineAt(nFrom);
          const endLine = state.doc.lineAt(nTo);
          for (let l = startLine.number; l <= endLine.number; l += 1) {
            decorateLine(state.doc.line(l).from, "cm-lp-codeblock");
          }
          hideMarks(node, ["CodeMark", "CodeInfo"], true);
          return;
        }

        if (name === "HorizontalRule") {
          if (!lineActive(state, nFrom)) {
            add(nFrom, nTo, hide);
            decorateLine(nFrom, "cm-lp-hr-line");
          }
          return;
        }

        if (name === "TaskMarker") {
          if (!rangeActive(state, nFrom, nTo)) {
            const checked = /[xX]/.test(state.sliceDoc(nFrom, nTo));
            add(
              nFrom,
              nTo,
              Decoration.replace({ widget: new CheckboxWidget(checked, nFrom) }),
            );
          }
          return;
        }

        if (name === "ListMark") {
          if (!lineActive(state, nFrom)) {
            const text = state.sliceDoc(nFrom, nTo);
            if (!/^\d/.test(text)) {
              add(nFrom, nTo, Decoration.replace({ widget: new BulletWidget() }));
            }
          }
          return;
        }

        if (MARK_NODES.has(name)) return false;
        return undefined;
      },
    });
  }
  return RangeSet.of(decos, true);
}

/**
 * Tables. Block-level widget decorations can't be provided by a
 * ViewPlugin, so tables get their own provider: a StateField feeding
 * `EditorView.decorations`. It iterates the whole document (tables are rare
 * — cheaper than tracking the viewport) and rebuilds when the doc, the
 * editable facet, or the parsed tree changes — the last case also fires
 * when the background parser first reaches a table. The table stays a
 * table while the document cursor moves around it — the editor's Source
 * mode shows the raw pipes.
 * @param {import("@codemirror/state").EditorState} state
 */
function buildTableDecorations(state) {
  /** @type {{ from: number, to: number, value: Decoration }[]} */
  const decos = [];
  const editable = state.facet(EditorView.editable);
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "Table") return undefined;
      // Only top-level tables become grids — nested ones (e.g. inside a
      // quote) would overlap the quote's hidden marks.
      if (node.node.parent?.name !== "Document") return false;
      decos.push({
        from: node.from,
        to: node.to,
        value: Decoration.replace({
          widget: new TableWidget(
            state.sliceDoc(node.from, node.to),
            node.from,
            node.to,
            editable,
          ),
          block: true,
        }),
      });
      return false;
    },
  });
  return RangeSet.of(decos, true);
}

const tableGridField = StateField.define({
  /** @param {import("@codemirror/state").EditorState} state */
  create: (state) => buildTableDecorations(state),
  /** @param {RangeSet<Decoration>} value @param {import("@codemirror/state").Transaction} tr */
  update: (value, tr) => {
    const treeChanged = syntaxTree(tr.startState) !== syntaxTree(tr.state);
    const editableChanged =
      tr.startState.facet(EditorView.editable) !==
      tr.state.facet(EditorView.editable);
    if (!tr.docChanged && !treeChanged && !editableChanged) return value;
    return buildTableDecorations(tr.state);
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    // The table owns the range: arrow-key motion and block selection step
    // over it, and the keymap below is the deliberate way in.
    EditorView.atomicRanges.of((view) => view.state.field(f)),
  ],
});

/**
 * Every ```mermaid fence in the document. Scanned only when the doc or its
 * parse tree changes; selection moves reuse the list, so moving the cursor
 * costs one walk over the (rare) diagram fences.
 * @param {import("@codemirror/state").EditorState} state
 * @returns {{ from: number, to: number, chart: string }[]}
 */
function scanMermaidBlocks(state) {
  /** @type {{ from: number, to: number, chart: string }[]} */
  const blocks = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "FencedCode") return;
      const chart = mermaidChartOf(node, state);
      if (!chart) return;
      // The document actually has a diagram: start the engine download now
      // instead of on every Markdown file, most of which have none.
      loadMermaid().catch(() => {});
      blocks.push({ from: node.from, to: node.to, chart });
      return false;
    },
  });
  return blocks;
}

/**
 * @param {import("@codemirror/state").EditorState} state
 * @param {{ from: number, to: number, chart: string }[]} blocks
 */
function buildMermaidDecorations(state, blocks) {
  /** @type {{ from: number, to: number, value: Decoration }[]} */
  const decos = [];
  for (const block of blocks) {
    // The fence under the cursor stays raw so it can be edited.
    if (rangeActive(state, block.from, block.to)) continue;
    decos.push({
      from: block.from,
      to: block.to,
      value: Decoration.replace({
        widget: new MermaidWidget(block.chart, block.from),
        block: true,
      }),
    });
  }
  return RangeSet.of(decos, true);
}

/**
 * Diagrams. Like tables, a block widget can't come from a ViewPlugin, so a
 * StateField provides it. Unlike tables, the decoration depends on the
 * selection (raw while editing), so it rebuilds when the selection moves.
 */
const mermaidDiagramField = StateField.define({
  create: (state) => {
    const blocks = scanMermaidBlocks(state);
    return { blocks, decorations: buildMermaidDecorations(state, blocks) };
  },
  update: (value, tr) => {
    const treeChanged = syntaxTree(tr.startState) !== syntaxTree(tr.state);
    if (tr.docChanged || treeChanged) {
      const blocks = scanMermaidBlocks(tr.state);
      return { blocks, decorations: buildMermaidDecorations(tr.state, blocks) };
    }
    if (!tr.startState.selection.eq(tr.state.selection)) {
      return {
        blocks: value.blocks,
        decorations: buildMermaidDecorations(tr.state, value.blocks),
      };
    }
    return value;
  },
  provide: (f) => [
    EditorView.decorations.from(f, (value) => value.decorations),
    // The drawn diagram owns its range: motion steps over it, and the keymap
    // below plus a click are the deliberate ways in.
    EditorView.atomicRanges.of((view) => view.state.field(f).decorations),
  ],
});

/**
 * Enter an adjacent drawn diagram from document focus: the caret lands on the
 * fence so its source appears.
 * @param {EditorView} view @param {1|-1} dir
 */
function enterAdjacentMermaid(view, dir) {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty) return false;
  const curLine = state.doc.lineAt(sel.head).number;
  for (const block of state.field(mermaidDiagramField).blocks) {
    const start = state.doc.lineAt(block.from).number;
    const end = state.doc.lineAt(block.to).number;
    if (dir > 0 && curLine === start - 1) {
      view.dispatch({ selection: { anchor: block.from } });
      return true;
    }
    if (dir < 0 && curLine === end + 1) {
      view.dispatch({ selection: { anchor: Math.max(block.from, block.to - 1) } });
      return true;
    }
  }
  return false;
}

const mermaidEntryKeymap = keymap.of([
  { key: "ArrowDown", run: (view) => enterAdjacentMermaid(view, 1) },
  { key: "ArrowUp", run: (view) => enterAdjacentMermaid(view, -1) },
]);

/** Is this block replaced by a diagram widget in `decorations`? */
function isDiagramDecorated(decorations, block) {
  let found = false;
  decorations.between(block.from, block.to, (from, to) => {
    if (from === block.from && to === block.to) found = true;
  });
  return found;
}

/**
 * Swapping a drawn diagram for its source (and back) resizes the block. When
 * the caret is outside it, that resize drags the line under the pointer away.
 * Remember where the pointer or caret was just before the change, then scroll
 * by the distance the caret moved once the new layout is measured.
 */
const mermaidScrollGuard = ViewPlugin.fromClass(
  class {
    /** @param {EditorView} view */
    constructor(view) {
      this.view = view;
      /** @type {number|null} */
      this.pointerY = null;
      /** @type {number|null} */
      this.caretY = null;
      /** @param {PointerEvent} event */
      this.onPointerDown = (event) => {
        this.pointerY = event.clientY;
        this.caretY = null;
      };
      /** @param {KeyboardEvent} event */
      this.onKeyDown = (event) => {
        if (!/^(Arrow|Page|Home|End)/.test(event.key)) return;
        this.pointerY = null;
        this.caretY = view.coordsAtPos(view.state.selection.main.head)?.top ?? null;
      };
      view.dom.addEventListener("pointerdown", this.onPointerDown, true);
      view.dom.addEventListener("keydown", this.onKeyDown, true);
    }
    destroy() {
      this.view.dom.removeEventListener("pointerdown", this.onPointerDown, true);
      this.view.dom.removeEventListener("keydown", this.onKeyDown, true);
    }
    /** @param {import("@codemirror/view").ViewUpdate} update */
    update(update) {
      if (update.docChanged) return;
      const before = update.startState.field(mermaidDiagramField, false);
      const after = update.state.field(mermaidDiagramField, false);
      if (!before || !after) return;
      const block = after.blocks.find(
        (b) =>
          isDiagramDecorated(before.decorations, b) !==
          isDiagramDecorated(after.decorations, b),
      );
      if (!block) return;
      // Entering the block keeps its top edge where it was, so the caret does
      // not move on screen. Only leaving it needs the correction below.
      if (rangeActive(update.state, block.from, block.to)) return;
      const expected = this.pointerY ?? this.caretY;
      this.pointerY = null;
      this.caretY = null;
      if (expected == null) return;
      update.view.requestMeasure({
        read: () =>
          update.view.coordsAtPos(update.state.selection.main.head)?.top ?? null,
        write: (nowTop) => {
          if (nowTop == null) return;
          const delta = nowTop - expected;
          if (Math.abs(delta) > 0.5) update.view.scrollDOM.scrollTop += delta;
        },
      });
    }
  },
);

/**
 * Enter an adjacent table from document focus. byLine covers
 * ArrowUp/Down (whole-line adjacency); Left/Right check positions. Returns
 * true when a table claimed the key.
 * @param {EditorView} view @param {1|-1} dir @param {boolean} byLine
 */
function enterAdjacentTable(view, dir, byLine) {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty) return false;
  const head = sel.head;
  const curLine = byLine ? state.doc.lineAt(head).number : 0;
  for (const ctrl of tableControllers(view)) {
    if (ctrl.disposed) continue;
    if (byLine) {
      if (
        dir > 0 &&
        (curLine === state.doc.lineAt(ctrl.from).number - 1 || (head >= ctrl.from && head < ctrl.to))
      ) {
        ctrl.focusDocPosition(ctrl.from);
        return true;
      }
      if (
        dir < 0 &&
        (curLine === state.doc.lineAt(ctrl.to).number + 1 || (head > ctrl.from && head <= ctrl.to))
      ) {
        ctrl.focusDocPosition(ctrl.to);
        return true;
      }
    } else {
      if (dir > 0 && head >= ctrl.from - 1 && head < ctrl.to) {
        ctrl.focusDocPosition(ctrl.from);
        return true;
      }
      if (dir < 0 && head > ctrl.from && head <= ctrl.to + 1) {
        ctrl.focusDocPosition(ctrl.to);
        return true;
      }
    }
  }
  return false;
}

/**
 * Keyboard entry into a table: arrows that would cross the widget boundary
 * put the caret in the edge cell instead of skipping over the atomic range.
 */
const tableEntryKeymap = keymap.of([
  { key: "ArrowRight", run: (view) => enterAdjacentTable(view, 1, false) },
  { key: "ArrowLeft", run: (view) => enterAdjacentTable(view, -1, false) },
  { key: "ArrowDown", run: (view) => enterAdjacentTable(view, 1, true) },
  { key: "ArrowUp", run: (view) => enterAdjacentTable(view, -1, true) },
]);

/**
 * Selection entry hook: a programmatic cursor that lands inside a table
 * range (search, select-all, API) focuses the matching table cell. Only
 * actual selection transactions trigger this — document edits (local or
 * remote) never refocus anything. Scheduled outside the view update, then
 * rechecked against the LATEST selection: if the user moved on (typed,
 * clicked into a grid textarea or a dialog) before the timer ran, nothing
 * happens.
 */
const tableEntryPlugin = ViewPlugin.fromClass(
  class {
    /** @type {ReturnType<typeof setTimeout> | null} */
    pending = null;

    /** @param {import("@codemirror/view").ViewUpdate} update */
    update(update) {
      if (!update.selectionSet) return;
      if (this.pending != null) {
        clearTimeout(this.pending);
        this.pending = null;
      }
      const sel = update.state.selection.main;
      if (!sel.empty) return;
      const view = update.view;
      const head = sel.head;
      let withinTable = false;
      update.state.field(tableGridField).between(head, head, (from, to) => {
        if (head > from && head < to) withinTable = true;
      });
      if (!withinTable) return;
      this.pending = setTimeout(() => {
        this.pending = null;
        if (!view.dom.isConnected) return;
        const latest = view.state.selection.main;
        if (!latest.empty || latest.head !== head) return;
        const active = document.activeElement;
        if (
          active instanceof Element &&
          active.closest(
            "textarea, input, [data-slot='dropdown-menu'], [data-slot='dialog-overlay']",
          )
        ) {
          return;
        }
        for (const ctrl of tableControllers(view)) {
          if (ctrl.disposed) continue;
          if (head > ctrl.from && head < ctrl.to) {
            ctrl.focusDocPosition(head);
            return;
          }
        }
      }, 0);
    }

    destroy() {
      if (this.pending != null) clearTimeout(this.pending);
    }
  },
);

/**
 * @param {{ resolveImage?: (src: string) => string | null }} [opts]
 */
export function markdownLivePreview(opts = {}) {
  const { resolveImage } = opts;
  const plugin = ViewPlugin.fromClass(
    class {
      /** @param {EditorView} view */
      constructor(view) {
        this.decorations = buildDecorations(view, resolveImage);
      }
      /** @param {import("@codemirror/view").ViewUpdate} update */
      update(update) {
        if (
          update.docChanged ||
          (update.selectionSet && !update.startState.selection.eq(update.state.selection)) ||
          update.viewportChanged ||
          syntaxTree(update.startState) !== syntaxTree(update.state)
        ) {
          this.decorations = buildDecorations(update.view, resolveImage);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [
    mermaidScrollGuard,
    mermaidEntryKeymap,
    plugin,
    mermaidDiagramField,
    tableGridField,
    tableEntryKeymap,
    tableEntryPlugin,
  ];
}
