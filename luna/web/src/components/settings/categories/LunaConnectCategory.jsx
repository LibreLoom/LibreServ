import RemoteCategory from "./RemoteCategory.jsx";
import CloudBackupCategory from "./CloudBackupCategory.jsx";

/**
 * Luna Connect and cloud backup are one thing to the person using them: the
 * pairing, the address and what is stored in the cloud. They share one settings
 * entry rather than making people guess which card to open. Pairing steps live
 * only in RemoteCategory below, so they are not repeated under Cloud backup.
 */
export default function LunaConnectCategory() {
  return (
    <div className="space-y-4" data-slot="luna-connect-category">
      <RemoteCategory />
      <CloudBackupCategory />
    </div>
  );
}
