/**
 * Stands in for `agentation` in the animation-pass build.
 *
 * App.jsx renders the Agentation dev toolbar whenever `import.meta.env.DEV` is
 * true, and the perf build sets DEV so the fake lunad survives (`vite build`
 * otherwise strips it). The toolbar runs its own route timers — measured at
 * 88-164ms per navigation — which land inside exactly the page-enter frames the
 * pass is trying to measure. It is a development tool, not part of the product,
 * so the perf build aliases it to this empty component.
 */
export function Agentation() {
  return null;
}

export default Agentation;
