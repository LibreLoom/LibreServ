import PropTypes from "prop-types";
import { Trash2, TriangleAlert, Users } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const EMPTY_LIST = [];

/*** @param {unknown} drive */
function driveName(drive) {
  if (typeof drive === "string") return drive;
  if (drive && typeof drive === "object") {
    const record = /** @type {{ name?: string, label?: string, path?: string }} */ (drive);
    return record.name || record.label || record.path || "";
  }
  return "";
}

/**
 * Admin-only People in photos settings: the feature switch, the low-memory
 * explanation, and delete face data. Settings search indexes the card and rows
 * automatically through SettingsCard and SettingsRow.
 *
 * @param {{
 *   settings?: {
 *     enabled?: boolean,
 *     memory_ok?: boolean,
 *     has_data?: boolean,
 *     scan?: { left?: number, paused?: string|null },
 *   },
 *   pendingDrives?: Array<string|object>,
 *   busy?: boolean,
 *   error?: string,
 *   onToggle?: (enabled: boolean) => void,
 *   onDelete?: () => void,
 * }} props
 */
export default function PeopleSettingsCard({
  settings = {},
  pendingDrives = EMPTY_LIST,
  busy = false,
  error = "",
  onToggle,
  onDelete,
}) {
  const data = settings || {};
  const enabled = data.enabled !== false;
  const memoryOk = data.memory_ok !== false;
  const hasData = Boolean(data.has_data);
  const pending = Array.isArray(pendingDrives) ? pendingDrives : EMPTY_LIST;
  const pendingNames = pending.map(driveName).filter(Boolean);

  return (
    <SettingsCard
      icon={Users}
      title="People in photos"
      padding={false}
      keywords={[
        "people",
        "faces",
        "photos",
        "names",
        "scan",
        "privacy",
        "security",
      ]}
    >
      {error ? (
        <p
          className="m-late flex items-start gap-2 border-b border-primary/10 px-4 py-3 text-sm"
          role="alert"
        >
          <TriangleAlert
            size={ICON_SIZE.md}
            className="mt-0.5 shrink-0 text-error"
            aria-hidden="true"
          />
          <span>{error}</span>
        </p>
      ) : null}

      <SettingsRow
        label="Find people in photos"
        description="Luna groups faces in photos so you can name them in Photos."
        keywords={[
          "people",
          "faces",
          "find people",
          "scan",
          "tags",
          "photos",
          "privacy",
          "on",
          "off",
        ]}
      >
        <Toggle
          checked={enabled}
          onChange={(next) => onToggle?.(next)}
          ariaLabel="Find people in photos"
          surface="secondary"
          disabled={busy}
        />
      </SettingsRow>

      {!memoryOk ? (
        <p
          className="border-b border-primary/10 px-4 py-3 text-sm"
          data-slot="people-memory-note"
        >
          Luna needs at least 1 GB of memory to find people in photos, so scanning is off on this Luna.
        </p>
      ) : null}

      {memoryOk && enabled && data.scan?.paused ? (
        <p
          className="border-b border-primary/10 px-4 py-3 text-sm"
          data-slot="people-paused-note"
        >
          {data.scan.paused}
        </p>
      ) : null}

      <SettingsRow
        label="Delete face data"
        description="Removes every face and name from this Luna. Photos stay as they are."
        hideDivider={pendingNames.length === 0}
        stack
        keywords={[
          "delete",
          "erase",
          "remove",
          "wipe",
          "face data",
          "faces",
          "people",
          "names",
          "privacy",
        ]}
      >
        <div className="flex justify-end">
          <Button
            variant="accent"
            disabled={busy || (!hasData && pending.length === 0)}
            onClick={() => onDelete?.()}
          >
            <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
            Delete face data
          </Button>
        </div>
      </SettingsRow>

      {pendingNames.length > 0 ? (
        <p
          className="m-late px-4 py-3 text-sm"
          data-slot="people-pending-drives"
        >
          Face data will be removed from{" "}
          {pendingNames.map((name, index) => (
            <span key={`${name}-${index}`}>
              {index > 0 ? (index === pendingNames.length - 1 ? " and " : ", ") : null}
              <InlinePill>{name}</InlinePill>
            </span>
          ))}{" "}
          when next connected and unlocked.
        </p>
      ) : null}
    </SettingsCard>
  );
}

PeopleSettingsCard.propTypes = {
  settings: PropTypes.shape({
    enabled: PropTypes.bool,
    memory_ok: PropTypes.bool,
    has_data: PropTypes.bool,
    scan: PropTypes.shape({
      left: PropTypes.number,
      paused: PropTypes.string,
    }),
  }),
  pendingDrives: PropTypes.arrayOf(PropTypes.oneOfType([PropTypes.string, PropTypes.object])),
  busy: PropTypes.bool,
  error: PropTypes.string,
  onToggle: PropTypes.func,
  onDelete: PropTypes.func,
};
