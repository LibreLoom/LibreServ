import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Agentation } from "agentation";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { ThemeProvider } from"@libreloom/ui/context/ThemeContext.jsx";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { FileOpsProvider, useFileOpsState } from "./context/FileOpsContext.jsx";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import { ShortcutsProvider, useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";
import { OPEN_FILE_SEARCH_EVENT } from "./lib/fileSearch.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Navbar from "./components/ui/Navbar";
import LoadingBar from "@libreloom/ui/components/common/LoadingBar.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import useRecentItemsTracker from "./hooks/useRecentItemsTracker";
import useFaviconColor from "./hooks/useFaviconColor.js";
import { perfEndAfterPaint, perfStart } from "./lib/perf.js";
import lazyWithPreload from "./lib/lazyWithPreload.js";
import { FilePage } from "./lib/filePageLazy.js";
import { afterPageReady } from "./lib/afterPageReady.js";
import { RefreshCw } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

// One chunk per page: the first paint downloads only the page being opened.
// usePreloadPages fetches the rest once the app is idle, and a preloaded page
// then renders without a blank wait (see lazyWithPreload).
const FilesPage = lazyWithPreload(() => import("./pages/FilesPage"));
const PhotosPage = lazyWithPreload(() => import("./pages/PhotosPage"));
const SharedPage = lazyWithPreload(() => import("./pages/SharedPage"));
const HomePage = lazyWithPreload(() => import("./pages/HomePage"));
const LoginPage = lazyWithPreload(() => import("./pages/LoginPage"));
const SetupPage = lazyWithPreload(() => import("./pages/SetupPage"));
const NotFoundPage = lazyWithPreload(() => import("./pages/NotFoundPage"));
const SettingsPage = lazyWithPreload(() => import("./pages/SettingsPage"));
// The file task card and its animation library stay out of the first download:
// most page loads never start a file operation.
const FileOpsDock = lazyWithPreload(() => import("./components/files/fileOps/FileOpsDock.jsx"));
const FileSearch = lazyWithPreload(() => import("./components/files/FileSearch.jsx"));
const PublicSharePage = lazyWithPreload(() => import("./pages/PublicSharePage"));
const InvitePage = lazyWithPreload(() => import("./pages/InvitePage"));
const RecoveryWizardPage = lazyWithPreload(() => import("./pages/RecoveryWizardPage"));
// Easter eggs, kept out of the first download like the rest of the rare pages.
const LorePage = lazyWithPreload(() => import("./pages/LorePage"));
const PigeonPage = lazyWithPreload(() => import("./pages/PigeonPage"));
// Dev only: opens flows that have no button of their own, for the state gallery.
const FormatFlowHarness = import.meta.env.DEV ? lazy(() => import("./dev/flows/FormatFlowHarness.jsx")) : null;

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false },
  },
});

const NAV_PAGES = {
  "/": HomePage,
  "/photos": PhotosPage,
  "/files": FilesPage,
  "/shared": SharedPage,
  "/settings": SettingsPage,
};

const INITIAL_ROUTE_PAGES = {
  ...NAV_PAGES,
  "/login": LoginPage,
  "/setup": SetupPage,
  "/recover": RecoveryWizardPage,
  "/gallery": PhotosPage,
  "/lore": LorePage,
  "/pigeon": PigeonPage,
};

function savesData() {
  return typeof navigator !== "undefined" && Boolean(/** @type {any} */ (navigator).connection?.saveData);
}

/** @param {string} pathname */
function normalizePath(pathname) {
  return pathname.replace(/\/+$/, "") || "/";
}

/** @param {string} to */
function preloadNav(to) {
  if (!savesData()) NAV_PAGES[to.split("#")[0]]?.preload().catch(() => {});
}

/**
 * Start the current route's code before React renders, so its download runs
 * alongside the entry bundle and the sign-in check (W1/W2/W15).
 */
function preloadCurrentRoute() {
  if (typeof window === "undefined") return;
  const path = normalizePath(window.location.pathname);
  let page = INITIAL_ROUTE_PAGES[path];
  if (!page) {
    if (path.startsWith("/files/")) page = FilePage;
    else if (path.startsWith("/s/")) page = PublicSharePage;
    else if (path.startsWith("/invite/")) page = InvitePage;
    else page = NotFoundPage;
  }
  page?.preload().catch(() => {});
}

// main.jsx calls preloadRoute before createRoot so the first route's chunk
// downloads alongside the entry bundle instead of waiting for React to render.
const AppWithRoutePreload = Object.assign(App, { preloadRoute: preloadCurrentRoute });
export default AppWithRoutePreload;

function RouteFallback() {
  return (
    <div className="grid min-h-[50dvh] place-items-center">
      <Spinner label="Loading Luna" />
    </div>
  );
}

const CHUNK_RELOAD_KEY = "luna:chunk-reload-at";

/**
 * A page chunk that fails to load (Luna updated mid-visit, a tunnel blip)
 * used to throw past every boundary and leave a blank page until a manual
 * reload. Reload once for that failure; a second failure in 30 seconds
 * shows the reload choice instead of looping.
 */
class RouteErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    const message = String(error?.message || error || "");
    if (!/dynamically imported module|module script failed|importing a module script/i.test(message)) return;
    try {
      const last = Number(window.sessionStorage.getItem(CHUNK_RELOAD_KEY) || 0);
      if (Date.now() - last < 30_000) return;
      window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
    } catch { /* reload anyway */ }
    window.location.reload();
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="grid min-h-dvh place-items-center surface-primary px-4">
        <div className="surface-secondary rounded-large-element px-10 py-10 text-center max-w-md">
          <h1 className="font-mono text-2xl font-normal text-primary mb-8">Luna could not finish loading.</h1>
          <Button variant="primary" onClick={() => window.location.reload()} className="px-9 py-4 font-mono">
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Reload Luna
          </Button>
        </div>
      </div>
    );
  }
}

function RequireAuth({ children }) {
  const { user, setup, hasAdmin, loading } = useAuth();
  if (loading) {
    return (
      <div className="grid min-h-dvh place-items-center surface-primary">
        <Spinner label="Loading Luna" />
      </div>
    );
  }
  if (setup?.setup_completed === false || (!user && hasAdmin === false)) {
    return <Navigate to="/setup" replace />;
  }
  // Sign-in shows up in place, keeping the URL on the page you were on. When a
  // session dies mid-use (password changed, signed out elsewhere) every open
  // tab lands on the sign-in form together, and each returns to its own page
  // after signing in — instead of every tab being dragged to /login.
  if (!user) return <LoginPage />;
  return children;
}

/** Feeds the Home "Recents" card from wherever the user browses. */
function RecentItemsTracker() {
  useRecentItemsTracker();
  return null;
}

/** Keeps the tab icon in the current theme's text color. */
function FaviconColor() {
  useFaviconColor();
  return null;
}

/**
 * The routed page. Keying by pathname gives every navigation a smooth
 * entrance. It alone reads the location, so the navbar and search around it
 * don't re-render on every folder click (which only changes the query string).
 */
function PageOutlet() {
  const location = useLocation();
  // First paint is still: the first route never fades in. Every route after
  // it fades through, so a page change reads as a change.
  const [animateRoutes, setAnimateRoutes] = useState(false);
  const [committedPath, setCommittedPath] = useState(/** @type {string | null} */ (null));
  const markRouteCommitted = useCallback((/** @type {string} */ path) => {
    setCommittedPath(path);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- enable after the first paint
    setAnimateRoutes(true);
  }, []);
  // W16 (luna/perf): a route change starts the timer; PageRendered ends it.
  const firstPath = useRef(location.pathname);
  useLayoutEffect(() => {
    if (location.pathname === firstPath.current) return;
    firstPath.current = null;
    perfStart("W16", { fromInput: true, keep: true });
  }, [location.pathname]);
  const routeReady = committedPath === location.pathname && normalizePath(location.pathname) !== "/gallery";
  return (
    <>
      <PreloadPages ready={routeReady} activePath={location.pathname} />
      <div key={location.pathname} className={animateRoutes ? "m-page-enter grow w-full" : "grow w-full"}>
        <Suspense fallback={<div className="grid min-h-[50dvh] place-items-center"><Spinner /></div>}>
          <Outlet />
          <PageRendered path={location.pathname} onCommit={markRouteCommitted} />
        </Suspense>
      </div>
    </>
  );
}

/**
 * Mounts in the same Suspense boundary as the page, so its effect runs once
 * the (lazy) page has committed: the end of W16, and the gate before
 * background route preloading may begin.
 * @param {{ path: string, onCommit?: (path: string) => void }} props
 */
function PageRendered({ path, onCommit }) {
  useEffect(() => {
    perfEndAfterPaint("W16");
    onCommit?.(path);
  }, [path, onCommit]);
  return null;
}

/**
 * Once the active page has committed, painted, and finished its queries, fetch
 * the other pages' code while the browser is idle so a tap in the navbar opens
 * them without a blank wait. Pauses whenever navigation suspends on an
 * un-preloaded route, and skips Data Saver.
 * @param {{ ready: boolean, activePath: string }} props
 */
function PreloadPages({ ready, activePath }) {
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const preloadedRef = useRef(/** @type {Set<string>} */ (new Set()));
  useEffect(() => {
    if (!ready || savesData()) return undefined;
    const active = normalizePath(activePathRef.current);
    if (active in NAV_PAGES) preloadedRef.current.add(active);
    const remaining = Object.entries(NAV_PAGES).filter(([path]) => !preloadedRef.current.has(path));
    if (remaining.length === 0) return undefined;
    let index = 0;
    let stopped = false;
    let cancel = () => {};
    const next = () => {
      if (stopped || savesData()) return;
      const currentPath = normalizePath(activePathRef.current);
      if (currentPath in NAV_PAGES) preloadedRef.current.add(currentPath);
      while (index < remaining.length && preloadedRef.current.has(remaining[index][0])) {
        index += 1;
      }
      if (index >= remaining.length) return;
      const [path, page] = remaining[index++];
      page.preload()
        .then(() => {
          preloadedRef.current.add(path);
        })
        .catch(() => {})
        .then(() => {
          if (!stopped && index < remaining.length) cancel = afterPageReady(queryClient, next);
        });
    };
    cancel = afterPageReady(queryClient, next);
    return () => {
      stopped = true;
      cancel();
    };
  }, [ready]);
  return null;
}

const hasVisibleOps = (/** @type {import("./lib/fileOps/store.js").FileOpsState} */ state) => state.ops.some((op) => op.shown);

/** Keep the first search action available while leaving its UI out of startup. */
function FileSearchSlot() {
  const [request, setRequest] = useState(/** @type {{ focus: HTMLElement | null, initialQuery?: string } | null} */ (null));
  const open = useCallback((/** @type {string} */ initialQuery = undefined) => {
    setRequest({
      focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      ...(initialQuery === undefined ? {} : { initialQuery }),
    });
    haptic("medium");
  }, []);
  useShortcut(["/", "Alt+/"], () => open(), { label: "Search all your files", group: "Search", enabled: !request });
  useEffect(() => {
    if (request) return undefined;
    function onOpen(event) {
      const initialQuery =
        event instanceof CustomEvent && typeof event.detail?.initialQuery === "string"
          ? event.detail.initialQuery
          : undefined;
      open(initialQuery);
    }
    window.addEventListener(OPEN_FILE_SEARCH_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_FILE_SEARCH_EVENT, onOpen);
  }, [request, open]);

  if (!request) return null;
  return (
    <Suspense fallback={<div className="pointer-events-none fixed inset-0 z-50 grid place-items-center"><Spinner label="Opening search" /></div>}>
      <FileSearch initialRequest={request} />
    </Suspense>
  );
}

/**
 * Mounts the file task card the first time there is something to show, then
 * keeps it mounted: the card animates its own exit, which needs it to stay.
 */
function FileOpsDockSlot() {
  const visible = useFileOpsState(hasVisibleOps);
  const [wanted, setWanted] = useState(false);
  if (visible && !wanted) setWanted(true);
  if (!wanted) return null;
  return (
    <Suspense fallback={null}>
      <FileOpsDock />
    </Suspense>
  );
}

/** Authenticated chrome: page content + fixed bottom navbar. */
function AppShell() {
  return (
    <RequireAuth>
      {/* Match full-viewport pages (h-[100dvh]): min-h-screen (100vh) exceeds
          100dvh when mobile browser chrome is visible, leaving an empty strip
          below the page that clips cards at the bottom when window.scrollY > 0. */}
      <div data-slot="app-shell" className="relative flex min-h-dvh flex-col surface-primary">
        <RecentItemsTracker />
        <LoadingBar />
        <a href="#main-content" className="skip-link">Skip to main content</a>
        <PageOutlet />
        <FileOpsDockSlot />
        <Navbar onNavigationIntent={preloadNav} />
        <FileSearchSlot />
      </div>
    </RequireAuth>
  );
}

/**
 * /login fetches Home's code while the user types (W3). Only that
 * page: the rest would be decoding on a slow box right as sign-in finishes.
 */
function LoginRoute() {
  useEffect(() => {
    preloadNav("/");
  }, []);
  return <LoginPage />;
}

function GalleryToPhotosRedirect() {
  const { hash } = useLocation();
  return <Navigate to={{ pathname: "/photos", hash }} replace />;
}

function App() {
  return (
    <ThemeProvider>
      <FaviconColor />
      {/* Dev-only annotation toolbar; tree-shaken out of production builds. */}
      {import.meta.env.DEV && <Agentation />}
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <ToastProvider>
            <FileOpsProvider>
            <ShortcutsProvider>
            <AuthProvider queryClient={queryClient}>
            <RouteErrorBoundary>
            <Suspense fallback={<RouteFallback />}>
            <Routes>
              <Route path="/login" element={<LoginRoute />} />
              <Route path="/recover" element={<RecoveryWizardPage />} />
              <Route path="/setup" element={<SetupPage />} />
              <Route path="/s/:token" element={<PublicSharePage />} />
              <Route path="/invite/:token" element={<InvitePage />} />
              <Route element={<AppShell />}>
                <Route path="/" element={<HomePage />} />
                <Route path="/files" element={<FilesPage />} />
                <Route path="/files/:id" element={<FilePage />} />
                <Route path="/photos" element={<PhotosPage />} />
                <Route path="/shared" element={<SharedPage />} />
                <Route path="/gallery" element={<GalleryToPhotosRedirect />} />
                <Route path="/lore" element={<LorePage />} />
                <Route path="/pigeon" element={<PigeonPage />} />
                <Route path="/settings" element={<SettingsPage />} />
                {FormatFlowHarness && <Route path="/__flow/format" element={<FormatFlowHarness />} />}
              </Route>
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
            </Suspense>
            </RouteErrorBoundary>
            <Toaster />
            </AuthProvider>
            </ShortcutsProvider>
            </FileOpsProvider>
          </ToastProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
