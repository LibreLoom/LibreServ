import { MapPin } from "lucide-react";
import CopyableValue from "@libreloom/ui/components/ui/CopyableValue.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import useAccessAddresses from "../../../hooks/useAccessAddresses.js";

/** Addresses that actually open this Luna right now. */
export default function AccessAddressesCard({ index = 2 }) {
  const { data: addresses } = useAccessAddresses();
  const publicUrl = addresses?.remote?.url || "";
  const local = addresses?.local || [];
  const lanBlocked = Boolean(addresses?.lan_blocked);
  const noneReady = Boolean(addresses) && !publicUrl && local.length === 0;

  return (
    <SettingsCard
      icon={MapPin}
      title="Where to open Luna"
      keywords={["address", "addresses", "url", "link", "local network", "network", "lan", "ip", "hostname", "open luna", "access"]}
      headerActions={
        <InfoHint
          label="What a Luna address is"
          content="A Luna address is the web address you open to access this Luna. It works everywhere through Luna Connect, or only on your home network."
        />
      }
      padding={false}
      index={index}
      noHeightAnim={false}
    >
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
          <section className="m-late space-y-2" aria-labelledby="access-local-heading">
            <h3 id="access-local-heading" className="font-mono text-sm text-primary">
              On your local network
            </h3>
            <p className="text-sm text-primary">
              Local access is off while Luna Connect is linked. Luna opens through its Luna Connect address, including while you are at home.
            </p>
          </section>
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
