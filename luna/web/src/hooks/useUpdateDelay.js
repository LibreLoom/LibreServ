import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { postJson, apiErrorMessage } from "../lib/api";

/**
 * Move the scheduled update one quiet window later. The server returns the
 * whole update state, so every surface showing the same query changes at once.
 */
export function useUpdateDelay() {
  const queryClient = useQueryClient();
  const { addToast } = useToast();

  return useMutation({
    mutationFn: () => postJson("/api/v1/system/updates/delay", {}),
    onSuccess: (data) => {
      const before = /** @type {any} */ (queryClient.getQueryData(["system-updates"]));
      const moved = Boolean(
        data?.schedule?.scheduled_for
        && before?.schedule?.scheduled_for
        && data.schedule.scheduled_for !== before.schedule.scheduled_for,
      );
      queryClient.setQueryData(["system-updates"], (/** @type {any} */ old) => (old ? { ...old, ...data } : data));
      queryClient.invalidateQueries({ queryKey: ["system-updates"] });
      addToast({
        type: moved ? "success" : "info",
        message: moved
          ? `Update moved to ${data.schedule.scheduled_label}.`
          : "The update is still planned for the next quiet window.",
      });
    },
    onError: (err) => {
      addToast({
        type: "error",
        message: "Luna couldn't delay the update.",
        description: apiErrorMessage(err, "Try again."),
      });
    },
  });
}
