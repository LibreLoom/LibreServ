import { Link } from "react-router-dom";
import { HardDrive, Plus } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { formatBytes } from "../../lib/formatBytes.js";
import { isEncryptedDrive } from "../../lib/drives.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * What the dashboard says about drives Luna found but hasn't added yet. It sits below the
 * added drives and sends the Admin to the Files page, where each one can be previewed and
 * added. A password-protected drive is sent to Locked drives instead.
 *
 * @param {{ drives: Array<{ name: string, model?: string, size_bytes?: number, encrypted?: boolean, fs_type?: string | null }> }} props
 */
export default function NewDriveCard({ drives }) {
  if (drives.length === 0) return null;
  const single = drives.length === 1;
  const first = drives[0];
  const size = first.size_bytes ? formatBytes(first.size_bytes) : null;
  // Detected LUKS drives sit under Locked drives on the Files page, whether or
  // not Luna has added them. Only an Admin sees this card and that section.
  const target = drives.every(isEncryptedDrive) ? "/files#locked-drives" : "/files#unrecognized-drives";
  return (
    <Card icon={HardDrive} title="New drive detected">
      <div className="space-y-3">
        <p className="text-primary text-sm">
          {single ? (
            <>
              {first.model ? <InlinePill>{first.model}</InlinePill> : "A new drive"}
              {size ? ` (${size})` : ""} isn&apos;t added yet. Nothing on it changes until you add it.
            </>
          ) : (
            `${drives.length} drives aren't added yet. Nothing on them changes until you add them.`
          )}
        </p>
        <Button size="sm" variant="primary" asChild>
          <Link to={target} state={single ? { openAddDrive: true } : undefined}><Plus size={ICON_SIZE.sm} aria-hidden="true" /> {single ? "Add drive" : "Add drives"}</Link>
        </Button>
      </div>
    </Card>
  );
}
