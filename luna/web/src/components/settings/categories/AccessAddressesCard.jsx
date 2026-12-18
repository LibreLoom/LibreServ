import { MapPin } from "lucide-react";
import CopyableValue from "@libreloom/ui/components/ui/CopyableValue.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import useAccessAddresses from "../../../hooks/useAccessAddresses.js";

/** Addresses that actually open this Luna right now. */
export default function AccessAddressesCard({ index = 2 }) {
  const { data: addresses } = useAccessAddresses();
  const publicUrl = addresses?.remote?.url || "";
  const local = addresses?.local || [];
  const lanBlocked = Boolean(addresses?.lan_blocked);
  const noneReady = Boolean(addresses) && !publicUrl && local.length === 0;

  return (
    <SettingsCard icon={MapPin} title="Where to open Luna" padding={false} index={index} noHeightAnim={false}>
      <div className="px-5 py-4 space-y-5">
        {publicUrl ? (
          <section className="m-late space-y-2" aria-labelledby="access-everywhere-heading">
            <h3 id="access-everywhere-heading" className="font-mono text-sm text-primary">Everywhere</h3>
            <CopyableValue
              value={publicUrl}
              copyLabel="Copy"
              ariaLabel="Public Luna address"
            />
          </section>
        ) : null}

        {local.length > 0 ? (
          <section className="space-y-2" aria-labelledby="access-local-heading">
            <h3 id="access-local-heading" className="font-mono text-sm text-primary">On your local network</h3>
            {local.map((address) => (
              <CopyableValue
                key={address.url}
                value={address.url}
                copyLabel="Copy"
                ariaLabel={address.host === "luna.local" ? "luna.local address" : `Network address ${address.host}`}
              />
            ))}
          </section>
        ) : null}
        {lanBlocked ? (
          <p className="m-late text-sm text-primary">
            Local access is turned off while Luna Connect is connected.
          </p>
        ) : null}
        {noneReady ? (
          <p className="m-late text-sm text-primary">
            No way to open Luna is ready right now. Wait a moment and try again.
          </p>
        ) : null}
      </div>
    </SettingsCard>
  );
}
