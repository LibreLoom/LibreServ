import { memo, Suspense, useEffect, useState } from "react";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { CATEGORY_COMPONENTS } from "./categoryComponents.js";

const CATEGORY_TITLES = {
  appearance: "Appearance",
  offsite_backup: "Luna Connect",
  luna_connect: "Luna Connect",
  users: "Users",
  devices: "Devices",
  security: "Security",
  about: "About",
};

/**
 * Mounts inside the category's Suspense boundary so its effect runs only after
 * the lazy category chunk has committed.
 * @param {{ category: string, onCommit?: (category: string) => void }} props
 */
function CategoryRendered({ category, onCommit }) {
  useEffect(() => {
    onCommit?.(category);
  }, [category, onCommit]);
  return null;
}

/** @param {{ category: string, leading?: import("react").ReactNode, onCategoryCommit?: (category: string) => void }} props */
function SettingsContent({ category, leading, onCategoryCommit }) {
  const CategoryComponent = CATEGORY_COMPONENTS[category] || CATEGORY_COMPONENTS.appearance;
  const title = CATEGORY_TITLES[category] || "Settings";
  // A category picked from the rail is a content change, not a page slide:
  // the rail is a list, not a segmented control. The first category is part of
  // the page and stays still; a later one fades through.
  const [shown, setShown] = useState(category);
  const [switched, setSwitched] = useState(false);
  if (category !== shown) {
    setShown(category);
    setSwitched(true);
  }
  const enter = switched ? "m-page-enter" : "";
  return (
    <div data-slot="settings-content" className="space-y-4">
      <div className="sticky top-0 z-10 surface-primary pt-1 flex items-center justify-between">
        <div className="flex items-center gap-2">
          {leading}
          <h1 className="text-2xl font-mono font-normal text-secondary">
            {title}
          </h1>
        </div>
      </div>
      <Suspense key={category} fallback={<div className="grid min-h-28 place-items-center"><Spinner /></div>}>
        <div className={`${enter} pb-16 md:pb-20`}>
          <CategoryComponent />
        </div>
        <CategoryRendered category={category} onCommit={onCategoryCommit} />
      </Suspense>
    </div>
  );
}

export default memo(SettingsContent);
