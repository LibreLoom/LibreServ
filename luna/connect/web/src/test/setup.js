import "@testing-library/jest-dom/vitest";
// @ts-expect-error -- this app has no @types/node; vitest runs setup files in Node, where this exists
import { webcrypto } from "node:crypto";

// jsdom has no crypto.subtle, and the cloud backup code does its AES-GCM, SHA-256 and HMAC through
// WebCrypto so browsers run them on hardware. Node's WebCrypto is the same API, so the tests below
// exercise the real path instead of a substitute.
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: webcrypto });
}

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
