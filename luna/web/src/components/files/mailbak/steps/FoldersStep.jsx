// Folders step: which folders this backup keeps. The wizard starts with
// Inbox and Sent on; Settings shows the same list for changing later.
import { useEffect, useMemo, useRef } from "react";
import PropTypes from "prop-types";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import { useFolders } from "../queries.js";

/** The folder roles the wizard keeps by default. */
const DEFAULT_ROLES = new Set(["inbox", "sent"]);

/**
 * @param {{
 *   value: { folders?: string[] },
 *   onChange: (patch: any) => void,
 *   ctx: {
 *     file: { driveId: string, path: string },
 *     canWrite: boolean,
 *     mode: "wizard" | "settings",
 *     onValid?: (ok: boolean) => void,
 *     folders?: { name: string, role?: string, count?: number }[],
 *   },
 * }} props
 */
export default function FoldersStep({ value, onChange, ctx }) {
  const provided = Array.isArray(ctx.folders) ? ctx.folders : null;
  const query = useFolders(ctx.file);
  const list = useMemo(() => provided || query.data || [], [provided, query.data]);
  const selected = useMemo(() => new Set(value.folders || []), [value.folders]);
  const seeded = useRef(false);

  // The wizard answers with Inbox and Sent already on; the person can still
  // turn either off. Seeded once so turning every folder off stays off.
  useEffect(() => {
    if (ctx.mode !== "wizard" || seeded.current || list.length === 0) return;
    seeded.current = true;
    if ((value.folders || []).length > 0) return;
    const defaults = list
      .filter((folder) => DEFAULT_ROLES.has(folder.role))
      .map((folder) => folder.name);
    if (defaults.length > 0) onChange({ folders: defaults });
  }, [ctx.mode, list, onChange, value.folders]);

  const valid = selected.size > 0;
  const { onValid } = ctx;
  const reportedValid = useRef(null);
  useEffect(() => {
    if (reportedValid.current === valid) return;
    reportedValid.current = valid;
    onValid?.(valid);
  }, [onValid, valid]);

  const toggle = (name) => {
    if (!ctx.canWrite) return;
    const next = selected.has(name)
      ? (value.folders || []).filter((entry) => entry !== name)
      : [...(value.folders || []), name];
    onChange({ folders: next });
  };

  if (!provided && query.isPending) {
    return (
      <Card surface="primary" padding={false}>
        <div className="flex justify-center px-4 py-6">
          <Spinner size="md" label="Loading your folders" />
        </div>
      </Card>
    );
  }

  if (!provided && query.isError) {
    return (
      <InlineError surface="secondary">
        {apiErrorMessage(query.error, "Could not load your folders.")}
      </InlineError>
    );
  }

  if (list.length === 0) {
    return <p className="text-sm">No folders found on this account.</p>;
  }

  return (
    <div className="space-y-3">
      <Card surface="primary" padding={false}>
        {list.map((folder, index) => {
          const count = Number(folder.count) || 0;
          return (
            <div
              key={folder.name}
              className={cn(
                "px-4 py-3",
                index < list.length - 1 && "border-b border-secondary/10",
              )}
            >
              <Toggle
                surface="primary"
                checked={selected.has(folder.name)}
                onChange={() => toggle(folder.name)}
                disabled={!ctx.canWrite}
                label={folder.name}
                description={`${count.toLocaleString()} ${count === 1 ? "message" : "messages"}`}
              />
            </div>
          );
        })}
      </Card>

      {ctx.mode === "wizard" && (
        <p className="text-sm">You can change this any time in Settings.</p>
      )}
    </div>
  );
}

FoldersStep.propTypes = {
  value: PropTypes.shape({ folders: PropTypes.arrayOf(PropTypes.string) }).isRequired,
  onChange: PropTypes.func.isRequired,
  ctx: PropTypes.shape({
    file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
    canWrite: PropTypes.bool,
    mode: PropTypes.oneOf(["wizard", "settings"]),
    onValid: PropTypes.func,
    folders: PropTypes.arrayOf(PropTypes.object),
  }).isRequired,
};
