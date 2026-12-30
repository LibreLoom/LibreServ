import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Globe2, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Callout from "@libreloom/ui/components/common/Callout.jsx";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import PathText from "@libreloom/ui/components/common/PathText.jsx";
import CopyableValue from "@libreloom/ui/components/ui/CopyableValue.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { InfoHint, TermHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import { getJson } from "../../../lib/api";
import { connectState, isConnectBound } from "../../../lib/connectState.js";
import { DEVICE_TOKEN_HREF, DEVICE_TOKEN_STATE } from "../../../lib/deviceTokenLink.js";
import useAccessAddresses from "../../../hooks/useAccessAddresses.js";
import { useOptionalAuth } from "../../../context/AuthContext";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const LUNA_CONNECT_URL = "https://connect.luna.libreloom.org";

const STATUS = {
  loading: { label: "Loading", variant: "muted" },
  unbound: { label: "Not paired", variant: "muted" },
  pairing: { label: "Pairing", variant: "info" },
  bound: { label: "Connected", variant: "success" },
  revoked: { label: "Reconnect required", variant: "error" },
};

/**
 * The state of this Luna's link to Luna Connect, and the one thing to do about
 * it: pair, wait, reconnect, or manage the address.
 */
export default function RemoteCategory() {
  const status = useQuery({
    queryKey: ["connect-status"],
    queryFn: () => getJson("/api/v1/connect/status", { cache: "no-store" }),
    retry: false,
  });
  const addressesQuery = useAccessAddresses();

  const s = status.data || {};
  const state = connectState(status.data);
  const connected = isConnectBound(s);
  // The bare hostname is the address everywhere, same as on the Luna Connect website.
  const address = addressesQuery.data?.remote?.host || "";
  const pending = status.isPending || addressesQuery.isPending;
  const failed = status.isError || addressesQuery.isError;
  const connectError = s.connect_error || "";
  const unreachable = s.connect_unreachable || "";
  // A revoked Luna always carries the credential-rejected error, but only the website can fix it.
  const revoked = state === "revoked";
  const hardError = revoked
    ? "Luna Connect revoked this Luna. Reconnect it on the Luna Connect website."
    : connectError || unreachable || "";
  const tunnelWarn = connected && !hardError ? (s.tunnel_error || "") : "";
  // A saved "bound" state with no working credential is not a connection: never a green pill.
  const shownState = state === "bound" && !connected ? "unbound" : state;
  const pill = failed
    ? { label: "Couldn't check", variant: "muted" }
    : STATUS[shownState];
  const isAdmin = useOptionalAuth()?.user?.role === "admin";
  const tokenSet = Boolean(s.device_token_set);

  return (
    <SettingsCard
      icon={Globe2}
      title="Pairing and address"
      padding={false}
      noHeightAnim={false}
      keywords={["pair", "pairing", "connect", "luna connect", "address", "public address", "remote access", "link", "domain", "url", "network"]}
      headerActions={<Pill variant={pill.variant}>{pill.label}</Pill>}
    >
      <div className="px-5 py-4">
        {pending ? (
          <p className="text-primary text-sm leading-relaxed" role="status">
            Checking this Luna&apos;s pairing with Luna Connect.
          </p>
        ) : failed ? (
          <Callout tone="error">
            <div className="space-y-3">
              <p>Luna couldn&apos;t load the pairing state.</p>
              <Button
                variant="outline"
                surface="secondary"
                size="sm"
                onClick={() => {
                  status.refetch();
                  addressesQuery.refetch();
                }}
              >
                <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                Try again
              </Button>
            </div>
          </Callout>
        ) : (
          <div className="m-late space-y-4">
            <section
              className="space-y-2"
              aria-labelledby="luna-connect-public-address-label"
            >
              <div className="flex items-center gap-1">
                <h3
                  id="luna-connect-public-address-label"
                  className="font-mono text-sm text-primary"
                >
                  Public address
                </h3>
                <InfoHint
                  label="What a Luna address is"
                  content="A Luna address is the web address you open to access this Luna. This one works everywhere, including at home, and is the address the phone and computer apps use."
                />
              </div>

              {hardError ? (
                <Callout tone="error">
                  <div className="space-y-3">
                    <p>
                      {revoked ? (
                        <>
                          Reconnect this Luna on the{" "}
                          <a
                            className="underline"
                            href={LUNA_CONNECT_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            Luna Connect website
                          </a>
                          .
                        </>
                      ) : (
                        <PathText text={hardError} />
                      )}
                    </p>
                    {isAdmin && tokenSet && connectError && !revoked ? (
                      <Button variant="outline" surface="secondary" asChild>
                        <Link to={DEVICE_TOKEN_HREF} state={DEVICE_TOKEN_STATE}>
                          <span>Change device token</span>
                          <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
                        </Link>
                      </Button>
                    ) : null}
                  </div>
                </Callout>
              ) : address ? (
                <CopyableValue
                  value={address}
                  copyLabel="Copy address"
                  ariaLabel="Luna Connect address"
                />
              ) : (
                <div className="rounded-large-element surface-primary px-4 py-3 space-y-1">
                  <p className="font-mono text-lg leading-snug text-secondary">
                    No public address yet
                  </p>
                  <p className="font-mono text-sm text-secondary break-all">
                    <TermHint
                      content="The short name you pick on Luna Connect becomes the first part of this address, for example kitchen in kitchen.luna.servers.libreloom.org."
                      surface="primary"
                    >
                      yourname
                    </TermHint>
                    .luna.servers.libreloom.org
                  </p>
                </div>
              )}

              {tunnelWarn ? <Callout tone="warning">{tunnelWarn}</Callout> : null}
            </section>

            <div className="space-y-3 border-t border-primary/10 pt-4">
              {!connected && !hardError ? (
                <p className="text-primary text-sm leading-relaxed">
                  {state === "pairing" ? (
                    "Luna Connect is waiting for Luna to finish pairing."
                  ) : isAdmin ? (
                    tokenSet ? (
                      <>
                        Pair this Luna in Luna Connect with its device token, set in{" "}
                        <PathTrail
                          steps={["Settings", "About", "Advanced", "Device token"]}
                        />
                        . If your account still lists this Luna, disconnect it there first.
                      </>
                    ) : (
                      <>
                        Set the device token in{" "}
                        <PathTrail
                          steps={["Settings", "About", "Advanced", "Device token"]}
                        />{" "}
                        first.
                      </>
                    )
                  ) : (
                    "An Admin can pair this Luna from Luna Connect."
                  )}
                </p>
              ) : null}

              {connected ? (
                <>
                  {address ? (
                    <p className="text-primary text-sm leading-relaxed">
                      To change this Luna&apos;s address, find this Luna (<InlinePill>{address}</InlinePill>) on Luna Connect, then open{" "}
                      <PathTrail steps={["Luna Connect", "Lunas", "Change address"]} />.
                    </p>
                  ) : (
                    <p className="text-primary text-sm leading-relaxed">
                      Pick a name on Luna Connect. The address shows here when it is ready.
                    </p>
                  )}
                  <div>
                    <Button variant="outline" asChild>
                      <a href={LUNA_CONNECT_URL} target="_blank" rel="noopener noreferrer">
                        <span>Manage on Luna Connect</span>
                        <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
                      </a>
                    </Button>
                  </div>
                </>
              ) : isAdmin && !tokenSet && !revoked ? (
                <div>
                  <Button variant="primary" asChild>
                    <Link to={DEVICE_TOKEN_HREF} state={DEVICE_TOKEN_STATE}>
                      <span>Open Device token</span>
                      <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
                    </Link>
                  </Button>
                </div>
              ) : (
                <div>
                  <Button variant="primary" asChild>
                    <a href={LUNA_CONNECT_URL} target="_blank" rel="noopener noreferrer">
                      <span>Open Luna Connect</span>
                      <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
                    </a>
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </SettingsCard>
  );
}
