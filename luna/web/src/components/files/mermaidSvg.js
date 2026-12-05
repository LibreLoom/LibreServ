/**
 * Mermaid rendering for Markdown surfaces — the shared engine behind the
 * Read-mode component (MermaidDiagram.jsx) and the live-preview widget
 * (markdownLivePreview.js).
 *
 * Mermaid is large, so it loads on first use — but callers call `loadMermaid`
 * when a Markdown surface mounts, so the download overlaps with the user
 * reading instead of starting when a diagram scrolls into view. Rendered SVGs
 * are cached per chart and theme: flipping Write <-> Read or reopening the
 * file paints an already-drawn diagram immediately.
 */

/** @type {Promise<any>|null} */
let mermaidPromise = null;
let renderSeq = 0;
/** Mermaid's configuration is global; remember which theme it was set for. */
let configuredTheme = null;

/**
 * Render calls share Mermaid's global configuration, so run them one at a
 * time: two diagrams initializing and rendering at once would race.
 * @type {Promise<unknown>}
 */
let renderQueue = Promise.resolve();

/**
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function queueRender(task) {
  const run = renderQueue.then(task);
  renderQueue = run.catch(() => {});
  return run;
}

/** Load Mermaid once for the whole session. Safe to call before any diagram. */
export function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then(
      (mod) => mod.default,
      (err) => {
        mermaidPromise = null;
        throw err;
      },
    );
  }
  return mermaidPromise;
}

/**
 * The resolved colors the diagram is drawn on, plus a key that changes with
 * the theme. The dark flag covers the moment the class flips before the
 * inline color variables do.
 */
function currentTheme() {
  const style = getComputedStyle(document.documentElement);
  const read = (name) => style.getPropertyValue(name).trim();
  const surface = read("--secondary");
  const ink = read("--primary");
  const dark = document.documentElement.classList.contains("dark");
  return {
    surface,
    ink,
    accent: read("--accent"),
    key: `${dark ? "dark" : "light"}|${surface}|${ink}`,
  };
}

/**
 * `amount` of the way from color `a` to color `b` (0..1), or null when either
 * is not a plain hex or channel-function color (the browser resolves the
 * theme's registered custom properties to the channel-function form).
 * @param {string} a
 * @param {string} b
 * @param {number} amount
 * @returns {string|null}
 */
function mix(a, b, amount) {
  /** @param {string} color */
  const parse = (color) => {
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
    if (hex) {
      const full =
        hex[1].length === 3
          ? hex[1].split("").map((c) => c + c).join("")
          : hex[1];
      return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
    }
    const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(color);
    return rgb ? [rgb[1], rgb[2], rgb[3]].map(Number) : null;
  };
  const from = parse(a);
  const to = parse(b);
  if (!from || !to) return null;
  return `#${from
    .map((value, i) => Math.round(value + (to[i] - value) * amount))
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("")}`;
}

/**
 * Simplex Mono tokens for Mermaid's base theme. Everything sits on the card
 * surface, so nodes, clusters and actors are the card color and every line,
 * border and label is the ink color that reads on it. Accent only marks grid
 * lines; Mermaid keeps its status reds for critical tasks.
 * @param {{ surface: string, ink: string, accent: string }} theme
 */
function themeVariables({ surface, ink, accent }) {
  const variables = {
    fontFamily: '"Noto Sans", "Helvetica Neue", sans-serif',
    fontSize: "14px",
  };
  if (!surface || !ink) return variables;

  // Pie slices need distinct fills; Mermaid derives them from one color and
  // collapses on a monochrome palette. Two alternating bands toward the ink
  // keep neighbouring slices apart, and the labels wear the surface color so
  // they stay readable on every slice.
  /** @type {Record<string, string>} */
  const pie = {};
  for (let i = 0; i < 12; i += 1) {
    const band = i % 2 === 0 ? 0.55 : 0.8;
    const color = mix(surface, ink, band + (Math.floor(i / 2) / 5) * 0.1);
    if (color) pie[`pie${i + 1}`] = color;
  }

  return {
    ...variables,
    background: surface,
    mainBkg: surface,
    primaryColor: surface,
    secondaryColor: surface,
    tertiaryColor: surface,
    primaryTextColor: ink,
    secondaryTextColor: ink,
    tertiaryTextColor: ink,
    textColor: ink,
    titleColor: ink,
    nodeTextColor: ink,
    primaryBorderColor: ink,
    secondaryBorderColor: ink,
    tertiaryBorderColor: ink,
    nodeBorder: ink,
    clusterBkg: surface,
    clusterBorder: ink,
    lineColor: ink,
    defaultLinkColor: ink,
    arrowheadColor: ink,
    edgeLabelBackground: surface,
    actorBkg: surface,
    actorBorder: ink,
    actorTextColor: ink,
    actorLineColor: ink,
    signalColor: ink,
    signalTextColor: ink,
    labelBoxBkgColor: surface,
    labelBoxBorderColor: ink,
    labelTextColor: ink,
    loopTextColor: ink,
    noteBkgColor: surface,
    noteBorderColor: ink,
    noteTextColor: ink,
    activationBkgColor: surface,
    activationBorderColor: ink,
    sequenceNumberColor: ink,
    taskBkgColor: surface,
    taskBorderColor: ink,
    taskTextColor: ink,
    taskTextOutsideColor: ink,
    taskTextLightColor: ink,
    taskTextDarkColor: ink,
    activeTaskBkgColor: surface,
    activeTaskBorderColor: ink,
    gridColor: accent || ink,
    sectionBkgColor: surface,
    altSectionBkgColor: surface,
    sectionBkgColor2: surface,
    excludeBkgColor: surface,
    doneTaskBkgColor: surface,
    doneTaskBorderColor: ink,
    pieSectionTextColor: surface,
    pieLegendTextColor: ink,
    pieTitleTextColor: ink,
    pieStrokeColor: surface,
    pieOuterStrokeColor: ink,
    pieOpacity: "1",
    branchLabelColor: ink,
    commitLabelColor: ink,
    commitLabelBackground: surface,
    tagLabelColor: ink,
    tagLabelBackground: surface,
    tagLabelBorder: ink,
    ...pie,
  };
}

/** Rendered SVGs by theme + chart. */
const svgCache = new Map();
/** In-flight renders, so the same chart renders once. */
const pendingRenders = new Map();
/** The one-time warm-up render. */
let warmPromise = null;
const CACHE_LIMIT = 200;

function cacheKey(theme, chart) {
  return `${theme.key}\n${chart}`;
}

/** Point Mermaid at the current theme; cheap when it has not changed. */
function configureTheme(mermaid) {
  const variables = themeVariables(currentTheme());
  const stamp = JSON.stringify(variables);
  if (stamp !== configuredTheme) {
    mermaid.initialize({
      startOnLoad: false,
      // Labels stay text: no raw HTML, no click handlers, no script.
      securityLevel: "strict",
      theme: "base",
      themeVariables: variables,
    });
    configuredTheme = stamp;
  }
  return variables;
}

/**
 * Load the engine and pay its first-layout cost now, with a throwaway
 * one-node diagram. Call this when a Markdown file opens: the file's own
 * load hides the download, and the user's first real diagram renders in
 * milliseconds instead of compiling the layout engine in front of them.
 */
export function warmMermaid() {
  if (!warmPromise) {
    warmPromise = queueRender(async () => {
      const mermaid = await loadMermaid();
      configureTheme(mermaid);
      await mermaid.render("luna-mermaid-warmup", "flowchart LR\nA");
      return true;
    }).catch(() => false);
  }
  return warmPromise;
}

/**
 * The already-drawn SVG for `chart` in the current theme, or "".
 * @param {string} chart
 */
export function cachedMermaidSvg(chart) {
  return svgCache.get(cacheKey(currentTheme(), chart)) || "";
}

/** @param {string} key @param {string} svg */
function rememberSvg(key, svg) {
  svgCache.set(key, svg);
  if (svgCache.size > CACHE_LIMIT) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
}

/**
 * Render `chart` to an SVG string for the current theme, reusing the cache
 * and any render already in flight.
 * @param {string} chart
 * @returns {Promise<string>}
 */
export function renderMermaidSvg(chart) {
  const theme = currentTheme();
  const key = cacheKey(theme, chart);
  const cached = svgCache.get(key);
  if (cached) return Promise.resolve(cached);

  let flight = pendingRenders.get(key);
  if (!flight) {
    flight = queueRender(async () => {
      const mermaid = await loadMermaid();
      configureTheme(mermaid);
      const id = `luna-mermaid-${(renderSeq += 1)}`;
      const { svg } = await mermaid.render(id, chart);
      rememberSvg(key, svg);
      return svg;
    }).finally(() => pendingRenders.delete(key));
    pendingRenders.set(key, flight);
  }
  return flight;
}
