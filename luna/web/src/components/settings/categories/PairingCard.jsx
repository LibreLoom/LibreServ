import { useQuery } from "@tanstack/react-query";
import { ChevronRight, KeyRound } from "lucide-react";
import PropTypes from "prop-types";
import { Link } from "react-router-dom";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import { getJson } from "../../../lib/api";
import { connectState, isConnectBound } from "../../../lib/connectState.js";
import { useOptionalAuth } from "../../../context/AuthContext";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const LUNA_CONNECT_URL = "https://connect.luna.libreloom.org";

const STATE_LABELS = {
  loading: "Loading",
  unbound: "Not paired",
  pairing: "Pairing",
  bound: "Paired",
  revoked: "Reconnect required",
};

const STATE_VARIANTS = {
  loading: "muted",
  unbound: "muted",
  pairing: "info",
  bound: "success",
  revoked: "error",
};

/** Pairing state for Luna Connect and how to pair. The device token itself lives in Settings -> About -> Advanced. */
export default function PairingCard({ index = 0 }) {
  const isAdmin = useOptionalAuth()?.user?.role === "admin";

  const status = useQuery({
    queryKey: ["connect-status"],
    queryFn: () => getJson("/api/v1/connect/status", { cache: "no-store" }),
    retry: false,
  });

  const s = status.data || {};
  const state = connectState(status.data);
  const tokenSet = Boolean(s.device_token_set);
  // A saved "bound" state with no working credential is not a pairing: the account has the
  // Luna, but it cannot use the link.
  const shownState = state === "bound" && !isConnectBound(s) ? "unbound" : state;
  const detailError = s.connect_error && state !== "revoked" ? s.connect_error : "";

  return (
    <SettingsCard
      icon={KeyRound}
      title="Pairing"
      index={index}
      headerActions={<Pill variant={STATE_VARIANTS[shownState]}>{STATE_LABELS[shownState]}</Pill>}
      padding={false}
    >
      <div className="px-4 py-2">
        {status.isError ? (
          <PageNotice variant="error" className="mb-3">
            Luna couldn&apos;t load the pairing state. Try again.
          </PageNotice>
        ) : null}

        {detailError ? (
          <PageNotice variant="error" className="mb-3">{detailError}</PageNotice>
        ) : null}
        {state === "revoked" ? (
          <PageNotice variant="error" className="mb-3">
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
          </PageNotice>
        ) : null}

        {state === "unbound" ? (
          <SettingsRow
            label="Pair this Luna"
            description={!isAdmin
              ? "An Admin can pair this Luna from Luna Connect."
              : tokenSet
                ? "If your Luna Connect account still lists this Luna, disconnect it there first. Then enter the device token."
                : <>Set the device token in <PathTrail steps={["Settings", "About", "Advanced"]} /> first.</>}
            hideDivider
          >
            {isAdmin ? (
              tokenSet ? (
                <Button variant="outline" asChild>
                  <a href={LUNA_CONNECT_URL} target="_blank" rel="noopener noreferrer">
                    Open Luna Connect
                    <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
                  </a>
                </Button>
              ) : (
                <Button variant="outline" asChild>
                  <Link to="/settings#about">
                    Open Device token
                    <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
                  </Link>
                </Button>
              )
            ) : null}
          </SettingsRow>
        ) : null}

        {isAdmin && state === "revoked" ? (
          <SettingsRow
            label="Device token"
            description="Check or replace the device token this Luna uses."
            hideDivider
          >
            <Button variant="outline" asChild>
              <Link to="/settings#about">
                Open Device token
                <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
              </Link>
            </Button>
          </SettingsRow>
        ) : null}
      </div>
    </SettingsCard>
  );
}

PairingCard.propTypes = { index: PropTypes.number };
