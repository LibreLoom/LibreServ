import { useCallback } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { apiErrorMessage, postJson } from "../lib/api.js";

/**
 * Rescan one or more drives after an indexing failure. Shared by the Photos
 * toolbar and universal search status chips.
 */
export default function useIndexRescan() {
  const client = useQueryClient();
  const { addToast } = useToast();
  const { mutate, isPending } = useMutation({
    /** @param {string[]} ids */
    mutationFn: async (ids) => {
      for (const id of ids) {
        await postJson(`/api/v1/drives/${encodeURIComponent(id)}/rescan`, {});
      }
    },
    onSuccess: () => {
      for (const key of [
        "photos-status",
        "search",
        "drives",
        "photos",
        "photos-places",
        "photos-albums",
      ]) {
        client.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (err) => {
      haptic("error");
      addToast({
        type: "error",
        message: apiErrorMessage(err, "Luna couldn't rescan these drives. Try again."),
      });
    },
  });
  // `mutate` keeps one identity across renders; depending on the whole
  // useMutation result gave memoized consumers a fresh `rescan` every render.
  const rescan = useCallback((/** @type {string[]} */ ids) => mutate(ids), [mutate]);
  return { rescan, rescanning: isPending };
}
