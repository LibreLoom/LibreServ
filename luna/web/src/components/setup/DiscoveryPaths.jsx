import PropTypes from "prop-types";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import useAccessAddresses from "../../hooks/useAccessAddresses.js";

const addressLinkClass =
  "font-mono text-xs text-secondary break-all underline hover:no-underline m-state";

/**
 * Where to find Luna after install — remote (when configured) + local network.
 * Both lists arrive together from lunad so local addresses never appear first
 * and then get swapped for the Connect address.
 *
 * Layout:
 *   Access <name> here:
 *     whatever.luna.servers.libreloom.org <- only when remote access is configured
 *   On your local network:
 *     luna.local
 *     192.168.1.118
 */
export default function DiscoveryPaths({ name = "" }) {
  const label = (name && String(name).trim()) || "Luna";
  const { data: addresses } = useAccessAddresses();
  if (!addresses) return null;
  const remote = addresses.remote;
  const local = addresses.local || [];

  return (
    <Card surface="primary" className="mt-8 w-full text-left space-y-4 m-late">
      <h3 className="font-mono text-sm text-secondary tracking-tight">
        Access {label} here:
      </h3>
      {remote ? (
        <div>
          <a
            href={remote.url}
            target="_blank"
            rel="noreferrer"
            className={addressLinkClass}
          >
            {remote.host}
          </a>
        </div>
      ) : null}
      {local.length > 0 ? (
        <div>
          <p className="text-xs text-secondary mb-2">On your local network:</p>
          <ul className="space-y-1.5 text-xs font-mono text-secondary">
            {local.map((address) => (
              <li key={address.url}>
                <a
                  href={address.url}
                  target="_blank"
                  rel="noreferrer"
                  className={addressLinkClass}
                >
                  {address.host}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!remote && local.length === 0 ? (
        <p className="text-xs text-secondary">
          No way to open Luna is ready right now. Wait a moment and try again.
        </p>
      ) : null}
    </Card>
  );
}

DiscoveryPaths.propTypes = {
  name: PropTypes.string,
};
