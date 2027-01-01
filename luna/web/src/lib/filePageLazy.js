import lazyWithPreload from "./lazyWithPreload.js";

// Shared lazy instance so App's route table and FilesPage's predictive
// preloader warm the exact same module cache.
export const FilePage = lazyWithPreload(() => import("../pages/FilePage"));

export function preloadFilePage() {
  return FilePage.preload().catch(() => {});
}
