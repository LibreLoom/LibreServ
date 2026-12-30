import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, Shield, X } from "lucide-react";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { apiErrorMessage, deleteJson, getJson } from "../../../lib/api";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

function expiryText(expiresAt) {
  const hours = Math.ceil((Number(expiresAt || 0) - Math.floor(Date.now() / 1000)) / 3600);
  if (hours <= 0) return "Expired";
  return `Expires in ${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/** Pending single-use invitation links, readable and cancelable by an Admin. */
export default function PendingInvitesCard() {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const invites = useQuery({
    queryKey: ["users-invites"],
    queryFn: () => getJson("/api/v1/users/invites"),
    refetchInterval: 60_000,
    retry: false,
  });

  const cancel = useMutation({
    mutationFn: (/** @type {string} */ id) => deleteJson(`/api/v1/users/invites/${encodeURIComponent(id)}`),
    onSuccess: () => {
      addToast({ type: "success", message: "Invitation cancelled." });
      queryClient.invalidateQueries({ queryKey: ["users-invites"] });
      queryClient.invalidateQueries({ queryKey: ["users"] });
    },
    onError: (err) => {
      // The row may be gone already (redeemed or expired); refresh so it does not linger.
      queryClient.invalidateQueries({ queryKey: ["users-invites"] });
      // The error toast owns the outcome haptic.
      addToast({
        type: "error",
        message: "Couldn't cancel that invitation.",
        description: apiErrorMessage(err, "Try again."),
      });
    },
  });

  if (invites.isError) {
    return (
      <PageNotice variant="error" className="mb-4" surface="secondary">
        {apiErrorMessage(invites.error, "Couldn't load pending invitations. Try again.")}
      </PageNotice>
    );
  }

  // While loading, show nothing rather than flashing an empty state.
  const rows = invites.data?.invites || [];
  if (invites.isLoading || rows.length === 0) return null;

  return (
    <SettingsCard
      icon={Link2}
      title="Pending invitations"
      late
      className="mb-4"
      keywords={["invite", "invitation", "invitations", "pending", "links", "users", "admin", "member"]}
    >
      <ul className="space-y-2" aria-label="Pending invitations">
        {rows.map((invite) => {
          const admin = invite.role === "admin";
          const roleLabel = admin ? "Admin" : "Member";
          return (
            <li
              key={invite.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-large-element surface-primary p-3"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Pill variant={admin ? "accent" : "default"}>
                    <Shield size={12} aria-hidden="true" />
                    {roleLabel}
                  </Pill>
                  <InfoHint
                    surface="primary"
                    label={admin ? "What Admin means" : "What Member means"}
                    content={admin
                      ? "An Admin can add users, change settings, manage drives, and open everything on this Luna except other people's private items."
                      : "A Member can use what is shared with them, plus their own albums and private folders. They cannot manage users, drives, or Luna settings."}
                  />
                  <span className="text-sm text-secondary">{expiryText(invite.expires_at)}</span>
                </div>
                {invite.inviter_name && (
                  <p className="text-xs text-secondary">
                    Invited by <InlinePill>{invite.inviter_name}</InlinePill>
                  </p>
                )}
              </div>
              <Button
                variant="ghost"
                size="iconSm"
                surface="primary"
                tooltip="Cancel invitation"
                aria-label={`Cancel ${roleLabel} invitation`}
                disabled={cancel.isPending}
                loading={cancel.isPending && cancel.variables === invite.id}
                onClick={() => cancel.mutate(invite.id)}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
              </Button>
            </li>
          );
        })}
      </ul>
    </SettingsCard>
  );
}
