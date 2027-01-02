import { memo, useCallback, useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import Page from "@libreloom/ui/components/ui/Page.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import SettingsSidebar from "@libreloom/ui/components/settings/SettingsSidebar.jsx";
import { SettingsSearchField, SettingsSearchResults } from "@libreloom/ui/components/settings/SettingsSearch.jsx";
import { useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { findSettingsTarget } from "@libreloom/ui/lib/settingsSearch.js";
import SettingsContent from "../components/settings/SettingsContent";
import useSettingsSearch from "../components/settings/useSettingsSearch.jsx";
import { visibleCategories } from "../components/settings/settingsCategories";
import { preloadCategoryComponents } from "../components/settings/categoryComponents";
import { afterPageReady } from "../lib/afterPageReady.js";
import { useAuth } from "../context/AuthContext";
import { useDeviceTokenSet } from "../hooks/useConnectActive";
import useNavigationIntent from "../hooks/useNavigationIntent.js";
import usePageTitle from "../hooks/usePageTitle.js";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const SearchResults = memo(SettingsSearchResults);

/** Hash without `#`. In-app Links use history.push, so we read the router location. */
function categoryFromHash(hash, allowedCategoryIds) {
  const raw = String(hash || "").replace(/^#/, "");
  // Offsite backup is part of Luna Connect now; old links still land there.
  const id = raw === "offsite_backup" ? "luna_connect" : raw;
  return allowedCategoryIds.includes(id) ? id : null;
}

function useIsDesktop() {
  // jsdom has no layout CSS, so we pick one chrome with matchMedia. If
  // matchMedia is missing (tests), treat the window as desktop.
  const read = () => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    return window.matchMedia("(min-width: 768px)").matches;
  };
  const [desktop, setDesktop] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => setDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return desktop;
}

export default function SettingsPage() {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isDesktop = useIsDesktop();
  const isAdmin = user?.role === "admin";
  const deviceTokenSet = useDeviceTokenSet();
  const categories = useMemo(
    () => visibleCategories(isAdmin, deviceTokenSet),
    [isAdmin, deviceTokenSet],
  );
  const allowedCategoryIds = useMemo(() => categories.map((c) => c.id), [categories]);
  const defaultCategory = "appearance";
  // `#home` is the phone category list, not a category: it names the
  // selector the way a category id names its page.
  const rawHash = location.hash.replace(/^#/, "");
  const isHomeHash = rawHash === "home";
  const hashCategory = categoryFromHash(location.hash, allowedCategoryIds);

  const [selectedCategory, setSelectedCategory] = useState(
    () => categoryFromHash(location.hash, allowedCategoryIds) || defaultCategory,
  );
  const activeCategory = allowedCategoryIds.includes(selectedCategory)
    ? selectedCategory
    : defaultCategory;
  const [showMobileContent, setShowMobileContent] = useState(() => Boolean(hashCategory));
  const [pendingHit, setPendingHit] = useState(
    /** @type {import("@libreloom/ui/lib/settingsSearch.js").SettingsHit | null} */ (null),
  );
  // Warnings and failed checks on Home ask to open straight to the
  // System checks card, not the top of About.
  const { pending: openSystemChecks, consume: consumeOpenSystemChecks } = useNavigationIntent("openSystemChecks");
  const checksIntentKey = useRef("");
  if (openSystemChecks && checksIntentKey.current !== location.key) {
    checksIntentKey.current = location.key;
    consumeOpenSystemChecks();
    setPendingHit({
      kind: "card",
      categoryId: "about",
      categoryLabel: "About",
      title: "System checks",
      cardTitle: "",
      text: "",
    });
  }
  const [locationSelection, setLocationSelection] = useState({ key: location.key, category: hashCategory });
  if (locationSelection.key !== location.key || locationSelection.category !== hashCategory) {
    setLocationSelection({ key: location.key, category: hashCategory });
    if (isHomeHash) {
      // Back to the phone list: hide the category, keep the last one
      // selected behind the list instead of snapping to the default.
      setShowMobileContent(false);
    } else {
      setSelectedCategory(hashCategory || defaultCategory);
      setShowMobileContent(Boolean(hashCategory));
    }
    if (pendingHit?.categoryId !== hashCategory) setPendingHit(null);
  }
  const activeLabel = categories.find((c) => c.id === activeCategory)?.label;
  usePageTitle(activeLabel ? `${activeLabel} settings` : "Settings");

  const [committedCategory, setCommittedCategory] = useState(/** @type {string | null} */ (null));
  const handleCategoryCommit = useCallback((/** @type {string} */ category) => {
    setCommittedCategory(category);
  }, []);

  // Warm the other category chunks after the active category has committed,
  // painted, and settled its queries (or on the mobile Settings menu where no
  // category panel is mounted yet), so the first tap on Devices, Users,
  // Security, or About does not suspend behind a spinner.
  useEffect(() => {
    const categoryReady = (!isDesktop && !showMobileContent) || committedCategory === activeCategory;
    if (
      !categoryReady
      || (typeof navigator !== "undefined" && /** @type {any} */ (navigator).connection?.saveData)
    ) {
      return undefined;
    }
    return afterPageReady(
      queryClient,
      () => preloadCategoryComponents(allowedCategoryIds, activeCategory),
      { quietMs: 800, timeout: 2500 },
    );
  }, [allowedCategoryIds, activeCategory, committedCategory, isDesktop, showMobileContent, queryClient]);

  const selectCategory = useCallback((category) => {
    setPendingHit(null);
    setSelectedCategory(category);
    setShowMobileContent(true);
    if (location.hash.replace(/^#/, "") === category) return;
    navigate(
      { pathname: location.pathname, search: location.search, hash: category },
      { replace: true },
    );
  }, [location.hash, location.pathname, location.search, navigate]);

  // The phone list's own URL. Back (and `/` from a category, which returns
  // to the list to search) goes here instead of leaving the category hash.
  const goMobileHome = useCallback(() => {
    setPendingHit(null);
    setShowMobileContent(false);
    if (location.hash.replace(/^#/, "") === "home") return;
    navigate(
      { pathname: location.pathname, search: location.search, hash: "home" },
      { replace: true },
    );
  }, [location.hash, location.pathname, location.search, navigate]);

  // On a phone a bare URL already means the list, so name it `#home`
  // rather than leaving the hash blank. Desktop keeps its bare URL, and a
  // non-empty hash is left alone: the category list is still settling
  // while auth loads, so an unknown id may yet turn out to be a category.
  useEffect(() => {
    if (isDesktop || rawHash !== "") return;
    navigate(
      { pathname: location.pathname, search: location.search, hash: "home" },
      { replace: true },
    );
  }, [isDesktop, rawHash, location.pathname, location.search, navigate]);

  // Search: typing replaces the page with matches; picking one opens its
  // category and flashes the setting.
  const [query, setQuery] = useState("");
  const searching = query.trim().length > 0;
  const { results, resultQuery, firstResult, prepare } = useSettingsSearch(categories, query);
  const searchInputRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const categoryRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  // A deep link opens straight into a category. That first paint is still; a
  // category opened by a tap slides in.
  const firstMobilePaint = useRef(true);
  useEffect(() => {
    firstMobilePaint.current = false;
  }, []);
  const scrollRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  // The phone category list is its own scroller now, so it can stay mounted
  // behind a category (see the phone branch below).
  const listRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const focusSearchNextRef = useRef(false);
  const clearHighlight = useRef(() => {});
  useEffect(() => () => clearHighlight.current(), []);
  useLayoutEffect(() => {
    const scroller = scrollRef.current || listRef.current;
    if (scroller) scroller.scrollTop = 0;
  }, [activeCategory, isDesktop, showMobileContent, searching]);

  // On a phone the box only exists on the category list, so `/` goes back to it first.
  useEffect(() => {
    if (!focusSearchNextRef.current || !searchInputRef.current) return;
    focusSearchNextRef.current = false;
    searchInputRef.current.focus({ preventScroll: true });
    searchInputRef.current.select();
  });
  useShortcut("/", () => {
    if (searchInputRef.current) {
      searchInputRef.current.focus({ preventScroll: true });
      searchInputRef.current.select();
    } else {
      focusSearchNextRef.current = true;
      goMobileHome();
    }
  }, { label: "Search settings", group: "Search", priority: 1 });

  const pickHit = useCallback((hit) => {
    setQuery("");
    selectCategory(hit.categoryId);
    setPendingHit(hit.kind === "category" ? null : hit);
  }, [selectCategory]);

  // A lazy category or a query-backed card can mount after the search closes.
  // Look only within the current category and only when its content changes.
  useEffect(() => {
    const root = categoryRef.current;
    if (!root || !pendingHit || searching || activeCategory !== pendingHit.categoryId) return undefined;
    let frame = 0;
    const timeout = window.setTimeout(() => setPendingHit(null), 3000);
    const observer = typeof MutationObserver === "function"
      ? new MutationObserver(schedule)
      : null;
    observer?.observe(root, { childList: true, subtree: true, characterData: true });
    function schedule() {
      if (!frame) frame = window.requestAnimationFrame(look);
    }
    const look = () => {
      frame = 0;
      const target = findSettingsTarget(root, pendingHit);
      if (target) {
        observer?.disconnect();
        clearHighlight.current();
        target.scrollIntoView?.({ block: "center", behavior: motionIsInstant() ? "auto" : "smooth" });
        target.classList.add("ring-2", "ring-accent");
        const removeRing = () => target.classList.remove("ring-2", "ring-accent");
        const highlightTimer = window.setTimeout(removeRing, 1800);
        clearHighlight.current = () => {
          window.clearTimeout(highlightTimer);
          removeRing();
        };
        setPendingHit(null);
      }
    };
    schedule();
    return () => {
      observer?.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
    };
  }, [pendingHit, searching, activeCategory, isDesktop, showMobileContent]);

  const searchField = (
    <SettingsSearchField
      value={query}
      onChange={setQuery}
      onSubmit={() => {
        const hit = firstResult();
        if (hit) pickHit(hit);
      }}
      inputRef={searchInputRef}
    />
  );
  // The first focus starts building the index so results are ready by the first key.
  const searchBox = <div onFocusCapture={prepare}>{searchField}</div>;
  const searchResults = searching
    ? <SearchResults query={resultQuery} results={resultQuery.trim() ? results : null} onPick={pickHit} />
    : null;
  // Typing changes this page's state; the rail does not depend on the query, so
  // keep one element for it and let React skip that subtree on every keystroke.
  // Keep the mobile back button's identity stable so SettingsContent's memo
  // still holds while the page re-renders (for example on every search key).
  const mobileBackButton = useMemo(() => (
    <Button
      variant="ghost"
      surface="primary"
      size="icon"
      onClick={goMobileHome}
      className="-ml-2"
      tooltip="Back"
    >
      <ArrowLeft size={ICON_SIZE.xxl} />
    </Button>
  ), [goMobileHome]);

  const sidebar = useMemo(() => (
    <SettingsSidebar
      user={user}
      categories={categories}
      memberHint="You're signed in as a Member. Some settings are only for an Admin."
      userHref="/settings#security"
      deviceName="this Luna"
      activeCategory={activeCategory}
      onCategoryChange={selectCategory}
    />
  ), [user, categories, activeCategory, selectCategory]);

  return (
    <Page
      padded={false}
      className="h-[100dvh] flex flex-col overflow-hidden pt-0 pb-0"
    >
      {isDesktop ? (
        <div className="flex flex-1 gap-6 px-8 pt-5 overflow-hidden min-h-0">
          <div className="w-[28%] min-w-[260px] max-w-[360px] flex-shrink-0 overflow-y-auto settings-scroll-clearance">
            <div className="mb-3">{searchBox}</div>
            {sidebar}
          </div>
          <div ref={scrollRef} className="flex-1 overflow-y-auto min-h-0 pl-10 pr-4 settings-scroll-clearance">
            <div ref={categoryRef} hidden={searching}>
              <SettingsContent category={activeCategory} onCategoryCommit={handleCategoryCommit} />
            </div>
            {searchResults}
          </div>
        </div>
      ) : (
        // The phone rail stays mounted under an opened category. It is the
        // page, and a tap has to paint its own chevron (`m-indicator`) before
        // the category covers it; unmounting it in the same commit left that
        // transition with nothing to draw on. Back then returns to the list
        // where the person left it, instead of rebuilding it.
        <div className="relative flex-1 min-h-0">
          <div
            ref={listRef}
            inert={showMobileContent && !searching ? true : undefined}
            className="absolute inset-0 overflow-y-auto settings-scroll-clearance"
          >
            <div className="px-4 pt-6">
              <h1 className="text-xl font-mono font-normal text-secondary mb-4">Settings</h1>
              <div className="mb-3">{searchBox}</div>
              {searching ? (
                searchResults
              ) : (
                sidebar
              )}
            </div>
          </div>
          {showMobileContent && !searching ? (
            <div
              ref={scrollRef}
              className={
                firstMobilePaint.current
                  ? "absolute inset-0 overflow-y-auto surface-primary px-4 settings-scroll-clearance"
                  : "m-page-enter absolute inset-0 overflow-y-auto surface-primary px-4 settings-scroll-clearance"
              }
            >
              {/* Top padding lives in the content, not the scroller: padding on
                  the scroller pins the sticky title 24px down and leaves a gap
                  where cards scroll into view above it. */}
              <div ref={categoryRef} className="pt-6">
                <SettingsContent
                  category={activeCategory}
                  leading={mobileBackButton}
                  onCategoryCommit={handleCategoryCommit}
                />
              </div>
            </div>
          ) : null}
        </div>
      )}
    </Page>
  );
}
