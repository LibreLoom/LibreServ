import "@testing-library/jest-dom/vitest";

// Node 22+ exposes experimental global storage objects, and vitest leaves the
// jsdom ones alone when the name already exists on the global. localStorage is
// undefined without --localstorage-file, and sessionStorage is Node's own
// in-memory one, while the app reads window.sessionStorage. Put jsdom's back.
function restoreStorage(name) {
  const real = globalThis.jsdom?.window?.[name];
  if (!real || globalThis[name] === real) return;
  Object.defineProperty(globalThis, name, { configurable: true, value: real });
}

restoreStorage("localStorage");
restoreStorage("sessionStorage");
