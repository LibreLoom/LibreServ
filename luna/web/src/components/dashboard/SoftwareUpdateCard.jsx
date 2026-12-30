import { memo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Download } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { useSoftwareUpdates } from "../../hooks/useSoftwareUpdates.jsx";
import { useUpdateDelay } from "../../hooks/useUpdateDelay.js";
import useReloadWhenLunaIsBack from "../../hooks/useReloadWhenLunaIsBack.js";
import { postJson, apiErrorMessage } from "../../lib/api";

/**
 * The calm dashboard row for a scheduled automatic update. Failed installs
 * live in "Needs you" and Settings, not here.
 */
function SoftwareUpdateCard() {
  const updates = useSoftwareUpdates();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const delay = useUpdateDelay();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [phase, setPhase] = useState(/** @type {null | "installing" | "restarting"} */ (null));
  const installRequested = useRef(false);

  const data = updates.data;
  const schedule = data?.schedule;
  const serverInstalling = Boolean(data?.applying);
  const autoInstalling = schedule?.status === "installing";
  const updating = phase != null || serverInstalling || autoInstalling;
  useReloadWhenLunaIsBack(phase === "restarting" || serverInstalling || autoInstalling, {
    giveUp: phase === "restarting",
    targetVersion: serverInstalling || autoInstalling ? data?.latest_version || "" : "",
  });

  const apply = useMutation({
    mutationFn: () => postJson("/api/v1/system/updates/apply", {}),
    onMutate: () => {
      setConfirmOpen(false);
      setPhase("installing");
    },
    onSuccess: () => setPhase("restarting"),
    onError: (err) => {
      installRequested.current = false;
      setPhase(null);
      queryClient.invalidateQueries({ queryKey: ["system-updates"] });
      addToast({
        type: "error",
        message: "Luna couldn't install the update.",
        description: apiErrorMessage(err),
      });
    },
  });

  if (!data || data.automatic === false || !data.update_available || !schedule) return null;
  if (schedule.status === "failed" || schedule.status === "skipped") return null;

  const version = data.latest_version || "the update";
  const missed = schedule.missed_windows >= 3 && schedule.status === "scheduled";
  const waiting = schedule.status === "waiting";

  let headline;
  let detail;
  if (updating) {
    headline = "Installing the update.";
    detail = "Luna will restart in a moment.";
  } else if (waiting) {
    headline = `Luna is waiting for a quiet moment to install ${version}.`;
    detail = `It can still start before ${schedule.window_end_label || schedule.window_label}, Luna's local time.`;
  } else if (missed) {
    headline = `Luna hasn't found a quiet time to install ${version}.`;
    detail = "It will keep trying each quiet window, or you can install it now.";
  } else {
    headline = `Version ${version} will install on ${schedule.scheduled_label}.`;
    detail = `Times are Luna's local time. If someone is using Luna then, it waits for a quiet moment during ${schedule.window_label}.`;
  }

  return (
    <section aria-label="Software update">
      <Card padding={false} noHeightAnim={false}>
        <div className="p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3 min-w-0">
            <Download size={ICON_SIZE.lg} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <p className="text-base font-mono font-normal" role="status">{headline}</p>
              <p className="text-xs">{detail}</p>
            </div>
          </div>
          {!updating && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                size="sm"
                variant="outline"
                onClick={() => delay.mutate()}
                loading={delay.isPending}
                tooltip="Moves the update to the next quiet window."
              >
                <CalendarClock size={ICON_SIZE.sm} aria-hidden="true" />
                Delay one window
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setConfirmOpen(true);
                }}
              >
                <Download size={ICON_SIZE.sm} aria-hidden="true" />
                Install now
              </Button>
            </div>
          )}
        </div>
      </Card>
      <ConfirmModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => {
          if (installRequested.current || serverInstalling) return;
          installRequested.current = true;
          apply.mutate();
        }}
        icon={Download}
        title="Install update"
        message={`Luna will download version ${version}, install it, and restart. Your files stay put.`}
        variant="warning"
        confirmLabel="Update"
        confirmIcon={Download}
        loading={apply.isPending}
      />
    </section>
  );
}

export default memo(SoftwareUpdateCard);
