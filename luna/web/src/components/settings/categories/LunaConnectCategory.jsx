import RemoteCategory from "./RemoteCategory.jsx";
import OffsiteBackupCategory from "./OffsiteBackupCategory.jsx";

/**
 * Luna Connect and offsite backup are one thing to the person using them: the
 * pairing, the address and what is stored offsite. They share one settings
 * entry rather than making people guess which card to open. Pairing steps live
 * only in RemoteCategory below, so they are not repeated under Offsite backup.
 */
export default function LunaConnectCategory() {
  return (
    <div className="space-y-4" data-slot="luna-connect-category">
      <RemoteCategory />
      <OffsiteBackupCategory />
    </div>
  );
}
