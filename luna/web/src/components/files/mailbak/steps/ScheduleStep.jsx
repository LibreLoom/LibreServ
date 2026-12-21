// Schedule step: how often Luna checks the account. In Settings it also
// pauses syncing and starts a check by hand.
import { useEffect, useRef } from "react";
import PropTypes from "prop-types";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import { useSyncNow } from "../queries.js";
import InsetRow from "../InsetRow.jsx";
import { RefreshCw } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

// The pill's shell says "Every", so each label finishes that sentence.
const SCHEDULE_OPTIONS = [
  { value: "15m", label: "15 minutes" },
  { value: "1h", label: "1 hour" },
  { value: "6h", label: "6 hours" },
  { value: "1d", label: "1 day" },
];

/**
 * @param {{
 *   value: { schedule?: string, paused?: boolean },
 *   onChange: (patch: any) => void,
 *   ctx: {
 *     file: { driveId: string, path: string },
 *     canWrite: boolean,
 *     mode: "wizard" | "settings",
 *     needsSignIn?: boolean,
 *     onValid?: (ok: boolean) => void,
 *   },
 * }} props
 */
export default function ScheduleStep({ value, onChange, ctx }) {
  const schedule = value.schedule || "1h";
  const sync = useSyncNow(ctx.file);
  const { onValid } = ctx;
  const reportedValid = useRef(false);

  // The wizard's draft needs a value to send even if nobody touches the control.
  useEffect(() => {
    if (ctx.mode !== "wizard" || value.schedule) return;
    onChange({ schedule: "1h" });
  }, [ctx.mode, onChange, value.schedule]);

  useEffect(() => {
    if (reportedValid.current) return;
    reportedValid.current = true;
    onValid?.(true);
  }, [onValid]);

  // One layered pill: the outer shell reads "Every", and the picker is inset
  // inside it, so the four options read as the end of that sentence. The shell
  // inverts against whatever it sits on, the way LayeredPill does, and the
  // picker takes the shell as its backdrop.
  const onSettings = ctx.mode === "settings";
  const shellSurface = onSettings ? "secondary" : "primary";
  const control = (
    <div
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-pill p-1",
        onSettings ? "surface-secondary" : "surface-primary",
      )}
    >
      <span className="pl-3 pr-1 text-xs">Every</span>
      <SegmentedControl
        className="min-w-0"
        aria-label="How often Luna checks"
        options={SCHEDULE_OPTIONS.map((option) => ({ ...option, disabled: !ctx.canWrite }))}
        value={schedule}
        onChange={(next) => {
          if (!ctx.canWrite) return;
          onChange({ schedule: next });
        }}
        surface={shellSurface}
      />
    </div>
  );

  return (
    <div className="space-y-3">
      {ctx.mode === "settings" ? (
        <Card surface="primary" padding={false}>
          <div className="px-4 py-3">{control}</div>
        </Card>
      ) : (
        control
      )}

      {ctx.mode === "wizard" && (
        <Card surface="primary" padding={false}>
          <p className="px-4 py-3 text-sm">
            The first backup of a large mailbox can take hours. You can close this window while it
            runs.
          </p>
        </Card>
      )}

      {ctx.mode === "settings" && (
        <>
          <Card surface="primary" padding={false}>
            <div className="px-4 py-3 border-b border-secondary/10">
              <Toggle
                surface="primary"
                checked={Boolean(value.paused)}
                onChange={(paused) => onChange({ paused })}
                disabled={!ctx.canWrite}
                label="Pause syncing"
              />
            </div>
            <InsetRow label="Check now" hideDivider>
              {ctx.canWrite && (
                <Button
                  variant="outline"
                  size="sm"
                  surface="primary"
                  loading={sync.isPending}
                  disabled={Boolean(ctx.needsSignIn)}
                  tooltip={ctx.needsSignIn ? "Sign in again to sync" : undefined}
                  onClick={() => sync.mutate()}
                >
                  <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                  Sync
                </Button>
              )}
            </InsetRow>
          </Card>
          {sync.isError && (
            <InlineError surface="secondary">
              {apiErrorMessage(sync.error, "Could not start a sync.")}
            </InlineError>
          )}
        </>
      )}
    </div>
  );
}

ScheduleStep.propTypes = {
  value: PropTypes.shape({
    schedule: PropTypes.string,
    paused: PropTypes.bool,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
  ctx: PropTypes.shape({
    file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
    canWrite: PropTypes.bool,
    mode: PropTypes.oneOf(["wizard", "settings"]),
    needsSignIn: PropTypes.bool,
    onValid: PropTypes.func,
  }).isRequired,
};
