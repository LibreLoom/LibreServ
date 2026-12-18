import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Eraser, TriangleAlert } from "lucide-react";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { apiErrorMessage, getJson, postJson } from "../../../lib/api.js";
import { formatBytes } from "../../../lib/formatBytes.js";

const STORAGE_QUERY_KEY = ["system-storage"];

/**
 * What is using Luna's own disk, biggest first, with the one fix that exists:
 * clearing the temporary files Luna keeps while a document is being edited.
 *
 * @param {{ enabled?: boolean }} props
 */
export default function StorageBreakdown({ enabled = true }) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();

  const storage = useQuery({
    queryKey: STORAGE_QUERY_KEY,
    queryFn: () => getJson("/api/v1/system/storage"),
    enabled,
    retry: false,
  });

  const cleanup = useMutation({
    mutationFn: () => postJson("/api/v1/system/storage/cleanup", {}),
    onSuccess: (data) => {
      const freed = Number(data?.freed_bytes) || 0;
      const skipped = Array.isArray(data?.skipped)
        ? data.skipped.filter(Boolean)
        : [];
      addToast({
        type: "success",
        message:
          freed > 0
            ? `Freed ${formatBytes(freed)}.`
            : "Nothing to clear right now.",
        description: skipped[0],
      });
      queryClient.invalidateQueries({ queryKey: STORAGE_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ["system-health-check"] });
    },
    onError: (err) => {
      addToast({
        type: "error",
        message: "Luna couldn't clear space.",
        description: apiErrorMessage(err),
      });
    },
  });

  if (storage.isLoading && !storage.data) {
    return (
      <div className="mt-3 space-y-2 m-skeleton" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-3 rounded-pill bg-primary/10" />
        ))}
      </div>
    );
  }

  if (!storage.data) {
    if (!storage.error) return null;
    return (
      <p className="m-late mt-3 flex items-start gap-2 text-xs" role="alert">
        <TriangleAlert
          size={ICON_SIZE.sm}
          className="mt-0.5 shrink-0 text-error"
          aria-hidden="true"
        />
        <span>
          Luna couldn&apos;t look at its own storage. Try again in a moment.
        </span>
      </p>
    );
  }

  const {
    items = [],
    free_bytes: free = 0,
    total_bytes: total = 0,
  } = storage.data;
  const removable = items.filter((item) => item.removable && item.bytes > 0);
  const canClear = removable.length > 0;

  return (
    <CollapsibleSection title="Storage details" size="xs" pill className="mt-1">
      <div
        className="m-late surface-primary rounded-large-element p-4 space-y-3"
        data-slot="storage-breakdown"
      >
        <p className="text-sm text-secondary">
          {formatBytes(free)} free of {formatBytes(total)} on Luna&apos;s own
          disk.{" "}
          <InfoHint
            surface="primary"
            content="Luna keeps its software, its settings, and the editors for documents and diagrams on this disk. Your files are on your drives."
          />
        </p>

        {items.length > 0 && (
          <ul className="space-y-1.5">
            {items.map((item) => (
              <li
                key={item.id}
                className="surface-secondary rounded-pill px-4 py-2 flex items-baseline justify-between gap-3 text-xs"
              >
                <span className="min-w-0 break-words">{item.label}</span>
                <span className="shrink-0 tabular-nums">
                  {formatBytes(item.bytes)}
                </span>
              </li>
            ))}
          </ul>
        )}

        {canClear && (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              surface="primary"
              size="sm"
              onClick={() => cleanup.mutate()}
              loading={cleanup.isPending}
            >
              <Eraser size={ICON_SIZE.sm} aria-hidden="true" />
              Free up space
            </Button>
            <p className="min-w-0 flex-1 text-xs text-secondary">
              Clears temporary copies of closed documents and old update
              downloads. Files on your drives do not change.
            </p>
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}
