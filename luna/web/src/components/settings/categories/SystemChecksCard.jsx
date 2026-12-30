import { useLayoutEffect, useRef } from "react";
import { Activity, TriangleAlert } from "lucide-react";
import { cn } from "@libreloom/ui/lib/utils.js";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import { useAnimatedHeight } from "@libreloom/ui/hooks/useAnimatedHeight.jsx";
import { useSystemHealthCheck } from "../../../hooks/useSystemHealthCheck.jsx";
import CheckMore from "../../common/CheckMore.jsx";
import CheckStatusIcon from "../../common/CheckStatusIcon.jsx";
import CheckStatusTag from "../../common/CheckStatusTag.jsx";
import StorageBreakdown from "./StorageBreakdown.jsx";
import { SYSTEM_DISK_CHECKS, SYSTEM_DISK_HINT } from "../../../lib/needsYouChecks.js";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { displayLabel, statusRank } from "../../../lib/healthChecks.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

export default function SystemChecksCard({ index = 1 }) {
  const { data, isLoading, error } = useSystemHealthCheck();
  // The dashboard already caches the health check, so opening Settings often
  // mounts this card with its results instead of the skeleton. Start that
  // body closed and let the measured height glide open instead of snapping.
  const mountedWithData = useRef(!isLoading && Boolean(data)).current;
  const { outerRef, innerRef } = useAnimatedHeight();
  useLayoutEffect(() => {
    if (mountedWithData && outerRef.current) {
      outerRef.current.style.height = "0px";
    }
  }, [mountedWithData, outerRef]);

  let body;

  if (isLoading && !data) {
    body = (
      <div className="px-5 py-4 space-y-3 m-skeleton">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="flex items-center gap-3">
            <div className="w-4 h-4 rounded-full bg-primary/20" />
            <div className="h-3 rounded-pill bg-primary/10 flex-1" />
          </div>
        ))}
      </div>
    );
  } else if (!data && error) {
    body = (
      <p className="m-late flex items-start gap-2 px-5 py-4 text-sm" role="alert">
        <TriangleAlert size={ICON_SIZE.md} className="mt-0.5 shrink-0 text-error" aria-hidden="true" />
        <span>Luna couldn&apos;t run system checks right now. Try again in a moment.</span>
      </p>
    );
  } else {
    const checks = data?.checks ? Object.entries(data.checks) : [];
    const count = (status) => checks.filter(([, c]) => c.status === status).length;
    const warnings = data?.summary?.warnings ?? count("warning");
    const failed = data?.summary?.failed ?? count("failed");
    const total = checks.length;

    const ordered = [...checks].sort(
      (a, b) =>
        statusRank(a[1].status) - statusRank(b[1].status) ||
        displayLabel(a[0], a[1]).localeCompare(displayLabel(b[0], b[1])),
    );

    const warningText = `${warnings} ${warnings === 1 ? "warning" : "warnings"}`;
    let summaryText = "No checks recorded yet.";
    if (total > 0 && failed > 0) {
      summaryText = `${failed} of ${total} checks failed${warnings > 0 ? `, plus ${warningText}` : ""}.`;
    } else if (total > 0 && warnings > 0) {
      summaryText = `${warnings} of ${total} checks ${warnings === 1 ? "has a warning" : "have warnings"}.`;
    } else if (total > 0) {
      summaryText = `All ${total} checks passed.`;
    }
    const badge =
      failed > 0
        ? { text: "Issues found", tone: "bg-error/20 border-error/30" }
        : warnings > 0
          ? { text: "Warnings", tone: "bg-warning/20 border-warning/30" }
          : { text: "Healthy", tone: "bg-success/20 border-success/30" };

    body = (
      <div className="m-late px-5 py-4">
        <div className="flex items-center justify-between gap-3 mb-4">
          <p className="text-sm">{summaryText}</p>
          {total > 0 && (
            <span
              className={cn(
                "text-xs px-3 py-1 rounded-chip font-medium shrink-0 border-2 text-primary m-state",
                badge.tone,
              )}
            >
              {badge.text}
            </span>
          )}
        </div>

        <ul className="space-y-1">
          {ordered.map(([name, check]) => {
            return (
              <li
                key={name}
                className="flex items-start gap-2.5 py-2 border-b border-primary/10 last:border-0"
              >
                <CheckStatusIcon status={check.status} size="sm" className="mt-0.5" />
                <div className="flex-1 min-w-0">
                  <div className="flex items-start justify-between gap-3">
                    <div className="text-sm text-primary min-w-0">
                      {displayLabel(name, check)}
                      {SYSTEM_DISK_CHECKS.has(name) && (
                        <>
                          {" "}
                          <InfoHint content={SYSTEM_DISK_HINT} />
                        </>
                      )}
                    </div>
                    <CheckStatusTag status={check.status} />
                  </div>
                  {check.message && (
                    <div className="text-xs text-primary break-words">{check.message}</div>
                  )}
                  {name === "disk_space" && <StorageBreakdown />}
                  {check.more && <CheckMore text={check.more} />}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <SettingsCard icon={Activity} title="System checks" padding={false} index={index} noHeightAnim={false} keywords={["health", "diagnostics", "status", "warnings", "issues", "disk space", "storage", "checks"]}>
      <div ref={outerRef} data-slot="system-checks-body" className="overflow-hidden">
        <div ref={innerRef}>{body}</div>
      </div>
    </SettingsCard>
  );
}
