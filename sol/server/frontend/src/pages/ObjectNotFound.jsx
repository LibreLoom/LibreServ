import { useEffect, useMemo, useId } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeft, Home, SearchX } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

import { objectnotfound as quips } from "../assets/greetings";
import { useLoreEnabled } from "@libreloom/ui/hooks/useLorePreference.js";

import Card from "@libreloom/ui/components/cards/Card.jsx";
import HeaderCard from "@libreloom/ui/components/cards/HeaderCard.jsx";
import Page from "@libreloom/ui/components/ui/Page.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";

/* ======================================================================
   Helpers
   ====================================================================== */

function hashString(value) {
  // djb2-ish hash: small, fast, deterministic.
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 33) ^ value.charCodeAt(index);
  }
  return hash >>> 0;
}

function toTitleCase(value) {
  const label = String(value ?? "").trim();
  if (!label) return "Item";
  return label[0].toUpperCase() + label.slice(1);
}

/* ======================================================================
   Quips
   ====================================================================== */

const fallbackQuips = [
  "This record is missing. The pigeon left a note.",
  "We checked twice. The item is still not here.",
  "Not found. The pigeon swears it looked everywhere.",
];

// Resolve once; avoids modulo-by-zero and avoids hook dependency noise.
const SAFE_QUIPS =
  Array.isArray(quips) && quips.length > 0 ? quips : fallbackQuips;

/* ======================================================================
   Component
   ====================================================================== */

export default function ObjectNotFound({
  objectLabel = "item",
  objectName = "",
  backTo = "/",
  backLabel = "Home",
  backIcon: BackIcon = null,
  includeMain = true,
}) {
  const navigate = useNavigate();
  const loreEnabled = useLoreEnabled();
  const regionTitleId = useId();
  const detailsId = useId();

  const nameValue = String(objectName ?? "").trim();
  const titleLabel = toTitleCase(objectLabel);
  const attemptedLabel = nameValue || "unknown";

  const quip = useMemo(() => {
    // Stable quip for a given missing object name.
    const hashTarget = `${titleLabel}:${attemptedLabel}`;
    const index = hashString(hashTarget) % SAFE_QUIPS.length;
    return SAFE_QUIPS[index];
  }, [titleLabel, attemptedLabel]);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = `404 - ${titleLabel} Not Found | Sol`;
    return () => {
      document.title = previousTitle;
    };
  }, [titleLabel]);

  // Focus the main region when landing on the missing-object page.
  useEffect(() => {
    const main = document.getElementById("main-content");
    if (main && typeof main.focus === "function") main.focus();
  }, [nameValue]);

  function handleGoBack() {
    // If there's history, go back. Otherwise, go to the provided fallback.
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      navigate(backTo, { replace: true });
    }
  }

  const pageContent = (
    <>
      <span id={regionTitleId} className="sr-only">
        {titleLabel} Not Found
      </span>

      <div className="mx-auto w-full max-w-5xl">
        <div className="grid gap-8 items-start lg:grid-cols-2">
          <div className="space-y-4">
            <HeaderCard
              title={`${titleLabel} Not Found`}
              dynamicRounding={false}
              className="p-8 ring-2 ring-accent text-center motion-reduce:animate-none"
              leftContent={
                <div className="h-16 w-16 rounded-pill surface-primary flex items-center justify-center shrink-0">
                  <SearchX size={30} aria-hidden="true" />
                </div>
              }
            />
            <Card className="p-8 ring-2 ring-accent text-left motion-reduce:animate-none">
              <div className="flex flex-col gap-6">
                <div>
                  <p className="font-mono text-sm font-normal text-primary">
                    Error 404
                  </p>
                  {loreEnabled && (
                    <p id={detailsId} className="mt-3 text-primary max-w-prose">
                      {quip}
                    </p>
                  )}
                </div>

                <div>
                  <p className="text-sm text-primary">
                    We couldn&apos;t find this {objectLabel}
                  </p>
                  <code className="mt-2 block w-full overflow-x-auto rounded-large-element bg-primary/10 p-4 font-mono text-sm text-primary">
                    {attemptedLabel}
                  </code>
                </div>
              </div>
            </Card>
          </div>

           <Card className="p-8 ring-2 ring-accent text-left motion-reduce:animate-none">
            <h2 className="text-xl font-mono font-normal block text-center">Quick ways out</h2>
            <p className="mt-2 text-primary max-w-prose block text-center">
              Try a safe page or jump back to the list. The pigeon will not
              judge.
            </p>

            <div className="mt-6 flex flex-wrap gap-3 justify-center">
              <Button type="button" variant="primary" onClick={handleGoBack}>
                <ArrowLeft size={ICON_SIZE.lg} aria-hidden="true" />
                Go back
              </Button>

              <Button asChild variant="primary">
                <Link to={backTo}>
                  {BackIcon ? <BackIcon size={ICON_SIZE.lg} aria-hidden="true" /> : null}
                  {backLabel}
                </Link>
              </Button>

              <Button asChild variant="outline" surface="secondary">
                <Link to="/">
                  <Home size={ICON_SIZE.lg} aria-hidden="true" />
                  Home
                </Link>
              </Button>
            </div>

            <div className="mt-8 rounded-large-element bg-primary/10 p-6">
              {/* surface-scan: ignore-next-line -- heading, mono is the heading face */}
              <h3 className="font-mono font-normal">
                If This Seems Wrong (and You're Probably Right)
              </h3>
              <ul className="mt-3 list-disc pl-5 text-primary space-y-2">
                <li>Double-check the ID or slug.</li>
                <li>Return to the list and open the item again.</li>
                <li>If you followed a link, it might be outdated.</li>
              </ul>
            </div>
          </Card>
        </div>
      </div>
    </>
  );

  // Embedded mode (includeMain=false): the caller provides the page shell, so
  // render a plain section and keep the region labelling on it.
  if (!includeMain) {
    return (
      <section
        className="surface-primary px-8 pt-10 pb-32 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 no-focus-outline"
        data-slot="object-not-found"
        aria-labelledby={regionTitleId}
        aria-describedby={detailsId}
        id="main-content"
        tabIndex={-1}
      >
        {pageContent}
      </section>
    );
  }

  return (
    <Page className="pt-10" data-slot="object-not-found">
      {pageContent}
    </Page>
  );
}
