// Shown when the saved credential is gone (a moved or restored file). The
// person signs in once more with the provider's own method; the mail in the
// file is already safe.
import { useEffect, useState } from "react";
import PropTypes from "prop-types";
import { useQueryClient } from "@tanstack/react-query";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { apiErrorMessage } from "../../../lib/api.js";
import { checkAddress, setCredentials } from "./api.js";
import { invalidateAll } from "./queries.js";
import SignInStep from "./steps/SignInStep.jsx";

/**
 * The credential body for PUT /setup/credentials. Microsoft's token was saved
 * by the device-code poll, so its body is empty; a generic server also sends
 * the fields the person may have edited.
 * @param {Record<string, any>} draft
 */
function credentialsBody(draft) {
  if (draft.signin === "microsoft") return {};
  if (draft.signin === "password") {
    return {
      password: draft.password,
      host: draft.host,
      port: draft.port === "" ? undefined : draft.port,
      security: draft.security,
      username: draft.username,
    };
  }
  return { password: draft.password };
}

/**
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite: boolean,
 *   status?: Record<string, any>,
 * }} props
 */
export default function ReconnectView({ file, canWrite, status }) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const [draft, setDraft] = useState(() => ({
    address: status?.address || "",
    provider: status?.provider || "",
    provider_name: status?.provider_name || "",
    signin: status?.signin || "app_password",
    password: "",
    host: "",
    port: "",
    security: "tls",
    username: status?.address || "",
  }));
  const [check, setCheck] = useState(null);
  const [valid, setValid] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const driveId = file?.driveId;
  const path = file?.path;

  // The app-password method needs the provider's help page and any warning;
  // the address check carries both. Microsoft needs none, and a generic server
  // must not be prefilled with Luna's guess over the person's own settings.
  const address = status?.address;
  const signin = status?.signin;
  useEffect(() => {
    if (!canWrite || !address || signin !== "app_password") return undefined;
    let cancelled = false;
    checkAddress({ driveId, path }, address)
      .then((answer) => {
        if (!cancelled) setCheck({ ...answer, address });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [address, canWrite, driveId, path, signin]);

  const change = (patch) => setDraft((current) => ({ ...current, ...patch }));

  const connect = async () => {
    setSaving(true);
    setError(null);
    try {
      await setCredentials(file, credentialsBody(draft));
      await invalidateAll(queryClient, file);
      addToast({ type: "success", message: "Signed in again." });
    } catch (err) {
      setError(apiErrorMessage(err, "Could not sign in again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-1 items-center justify-center p-4">
      <Card className="w-full max-w-[560px]">
        <div className="space-y-4">
          <h3 className="font-mono text-base">Sign in again</h3>
          <p className="text-sm">This backup lost its sign-in. Your mail is still here.</p>

          {!canWrite ? (
            <p className="text-sm">Ask someone with Write access to sign in again.</p>
          ) : (
            <>
              <SignInStep
                value={draft}
                onChange={change}
                ctx={{ file: { driveId, path }, canWrite, mode: "settings", onValid: setValid, check }}
              />
              {error && <InlineError surface="secondary">{error}</InlineError>}
              <div className="flex justify-end">
                <Button onClick={connect} loading={saving} disabled={!valid}>
                  Connect
                </Button>
              </div>
            </>
          )}
        </div>
      </Card>
    </div>
  );
}

ReconnectView.propTypes = {
  file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
  canWrite: PropTypes.bool,
  status: PropTypes.object,
};
