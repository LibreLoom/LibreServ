/**
 * Mermaid diagrams inside rendered Markdown (the editor's Read mode and the
 * file viewer). The live preview mounts this same component from a CodeMirror
 * widget (markdownLivePreview.js), so the loading state, theme handling and
 * SVG cache are shared.
 *
 * The container is a `surface-secondary` block, matching a code block: the
 * theme reads the resolved card and ink tokens from the document so the
 * diagram follows light and dark mode, and re-renders when the theme flips
 * (the SVG carries its own colors, it cannot inherit them).
 */

import { useEffect, useState } from "react";
import PropTypes from "prop-types";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { cachedMermaidSvg, renderMermaidSvg } from "./mermaidSvg.js";

/** Diagram kinds, for the accessible name. */
const DIAGRAM_KINDS = {
  flowchart: "Flowchart",
  graph: "Flowchart",
  sequenceDiagram: "Sequence diagram",
  classDiagram: "Class diagram",
  stateDiagram: "State diagram",
  erDiagram: "Entity relationship diagram",
  journey: "User journey",
  gantt: "Gantt chart",
  pie: "Pie chart",
  quadrantChart: "Quadrant chart",
  requirementDiagram: "Requirements diagram",
  gitGraph: "Git graph",
  mindmap: "Mind map",
  timeline: "Timeline",
  sankey: "Sankey diagram",
  xychart: "Chart",
  block: "Block diagram",
  packet: "Packet diagram",
  architecture: "Architecture diagram",
  kanban: "Kanban board",
  radar: "Radar chart",
  treemap: "Treemap",
  C4Context: "Context diagram",
  C4Container: "Container diagram",
  C4Component: "Component diagram",
  C4Dynamic: "Dynamic diagram",
  C4Deployment: "Deployment diagram",
};

/**
 * One class MutationObserver shared by every diagram on the page, instead of
 * one observer per diagram all firing on the same theme flip.
 * @type {Set<() => void>}
 */
const themeListeners = new Set();
/** @type {MutationObserver | null} */
let themeObserver = null;

/** @param {() => void} listener */
function subscribeTheme(listener) {
  themeListeners.add(listener);
  if (!themeObserver && typeof MutationObserver !== "undefined") {
    themeObserver = new MutationObserver(() => {
      for (const notify of themeListeners) notify();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0 && themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
  };
}

/** @param {string} chart */
function diagramLabel(chart) {
  const first = chart.trim().split(/\s+/)[0].replace(/-(?:v\d+|beta)$/, "");
  return DIAGRAM_KINDS[first] || "Diagram";
}

/**
 * @param {{ chart: string }} props
 */
export default function MermaidDiagram({ chart }) {
  const [themeVersion, setThemeVersion] = useState(0);
  const [rendered, setRendered] = useState({
    chart: "",
    themeVersion: -1,
    svg: "",
    failed: false,
  });

  // The app flips themes with a `dark` class on <html>; the rendered SVG holds
  // its own colors, so a flip needs a fresh render.
  useEffect(() => subscribeTheme(() => setThemeVersion((v) => v + 1)), []);

  useEffect(() => {
    if (!chart.trim()) return undefined;
    // A cached SVG needs no render — the value below already paints it.
    if (cachedMermaidSvg(chart)) return undefined;

    let cancelled = false;
    renderMermaidSvg(chart)
      .then((svg) => {
        if (!cancelled) setRendered({ chart, themeVersion, svg, failed: false });
      })
      .catch(() => {
        if (!cancelled) setRendered({ chart, themeVersion, svg: "", failed: true });
      });

    return () => {
      cancelled = true;
    };
  }, [chart, themeVersion]);

  const empty = !chart.trim();
  const fresh = rendered.chart === chart && rendered.themeVersion === themeVersion;
  const svg = empty ? "" : fresh ? rendered.svg : cachedMermaidSvg(chart);
  const failed = fresh && rendered.failed;

  return (
    <div
      className="mb-3 overflow-x-auto rounded-large-element surface-secondary p-4 last:mb-0"
      data-slot="mermaid-diagram"
    >
      {svg ? (
        // Mermaid generated this SVG from the author's diagram text under
        // securityLevel "strict", which encodes HTML labels and disables
        // click handlers; it is the renderer's own output, not raw Markdown.
        <div
          role="img"
          aria-label={diagramLabel(chart)}
          className="[&_svg]:mx-auto [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : failed ? (
        <>
          <p className="mb-2 text-sm">This diagram could not be shown.</p>
          <pre className="m-0 overflow-x-auto [&_code]:bg-transparent [&_code]:p-0">
            <code className="font-mono text-[0.85em]">{chart}</code>
          </pre>
        </>
      ) : empty ? (
        <pre className="m-0 overflow-x-auto [&_code]:bg-transparent [&_code]:p-0">
          <code className="font-mono text-[0.85em]">{chart}</code>
        </pre>
      ) : (
        <div
          role="status"
          className="flex min-h-[8rem] items-center justify-center gap-2 text-sm"
        >
          <Spinner size="sm" decorative />
          <span>Drawing diagram…</span>
        </div>
      )}
    </div>
  );
}

MermaidDiagram.propTypes = {
  chart: PropTypes.string.isRequired,
};
