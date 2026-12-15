// Connection test step: the server is tried with the draft's answers, one
// plain sentence per step. Nothing is saved. A failed test offers another try,
// and an untrusted certificate can be trusted from here.
import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Check, LogIn, RefreshCw, ShieldCheck, Wifi, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import { setupTest } from "../api.js";
import InsetRow from "../InsetRow.jsx";
import SignInFailure from "./SignInFailure.jsx";

/**
 * The body the server expects, without the fields this step keeps for itself.
 * @param {Record<string, any>} draft
 * @param {string | null} [trustFingerprint]
 */
function testBody(draft, trustFingerprint) {
  const { check: _check, test: _test, ...body } = draft || {};
  // The field is text, the server takes a number.
  if (body.port === "" || body.port == null) delete body.port;
  else body.port = Number(body.port);
  if (trustFingerprint) body.trust_fingerprint = trustFingerprint;
  return body;
}

/**
 * @param {{
 *   value: Record<string, any>,
 *   onChange: (patch: any) => void,
 *   ctx: {
 *     file: { driveId: string, path: string },
 *     canWrite: boolean,
 *     mode: "wizard" | "settings",
 *     onValid?: (ok: boolean) => void,
 *     onTest?: (answer: any) => void,
 *     autoTest?: boolean,
 *     allowTrust?: boolean,
 *   },
 * }} props
 */
export default function TestStep({ value, onChange, ctx }) {
  const [steps, setSteps] = useState([]);
  const [failure, setFailure] = useState(null);
  const [running, setRunning] = useState(ctx.mode === "wizard" || ctx.autoTest === true);

  const fileRef = useRef(ctx.file);
  fileRef.current = ctx.file;
  const valueRef = useRef(value);
  valueRef.current = value;
  const modeRef = useRef(ctx.mode);
  modeRef.current = ctx.mode;
  const onValidRef = useRef(ctx.onValid);
  onValidRef.current = ctx.onValid;
  const onTestRef = useRef(ctx.onTest);
  onTestRef.current = ctx.onTest;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const perform = useCallback(async (trustFingerprint, patch) => {
    try {
      const body = testBody({ ...valueRef.current, ...patch }, trustFingerprint);
      const answer = await setupTest(fileRef.current, body);
      setSteps(Array.isArray(answer?.steps) ? answer.steps : []);
      setFailure(null);
      onValidRef.current?.(true);
      // The wizard needs the folders the test found for the next step.
      if (modeRef.current === "wizard") {
        onTestRef.current?.(answer);
        onChangeRef.current?.({ test: answer });
      }
    } catch (err) {
      const data = err?.data || {};
      setSteps(Array.isArray(data.steps) ? data.steps : []);
      setFailure({
        code: err?.code || "",
        message: apiErrorMessage(err, "Check the sign-in details and try again."),
        fingerprint: typeof data.fingerprint === "string" ? data.fingerprint : null,
        canTrust: data.can_trust !== false,
        signedIn: typeof data.signed_in === "string" ? data.signed_in : null,
      });
      onValidRef.current?.(false);
    } finally {
      setRunning(false);
    }
  }, []);

  /**
   * Test again from a button: clear the last answer while the new one runs.
   * `patch` is merged into the draft for this run only, so a correction can be
   * tested before the parent has re-rendered with it.
   */
  const run = (trustFingerprint, patch) => {
    setRunning(true);
    setFailure(null);
    setSteps([]);
    // Keep the trusted pin in the draft so the save that follows stores it;
    // otherwise the first sync refuses the same certificate again.
    if (trustFingerprint) {
      onChangeRef.current?.({ trust_fingerprint: trustFingerprint });
    }
    perform(trustFingerprint, patch);
  };

  /**
   * The Microsoft account that signed in is not the address the wizard is for.
   * Pointing the backup at the account that actually signed in fixes it
   * without asking the person to approve another code.
   */
  const useSignedInAccount = () => {
    const address = failure?.signedIn;
    if (!address) return;
    onChangeRef.current?.({ address });
    run(undefined, { address });
  };

  // The wizard tests as soon as the step opens; Settings asks first, unless
  // the Account card's Test connection opened this as a test-only view.
  useEffect(() => {
    if (ctx.mode === "wizard" || ctx.autoTest === true) perform(undefined, undefined);
  }, [ctx.mode, ctx.autoTest, perform]);

  const fingerprint = failure?.fingerprint || null;
  const showResults = running || steps.length > 0 || Boolean(fingerprint);

  return (
    <div className="space-y-3">
      {showResults && (
        <Card surface="primary" padding={false}>
          {running ? (
            <div className="flex justify-center px-4 py-6">
              <Spinner size="md" label="Testing the connection" />
            </div>
          ) : (
            <>
              {steps.map((step, index) => (
                <InsetRow
                  key={`${index}-${step.label}`}
                  label={step.label}
                  hideDivider={index === steps.length - 1 && !fingerprint}
                >
                  {step.ok ? (
                    <Check
                      size={ICON_SIZE.md}
                      className="text-success"
                      aria-hidden="true"
                    />
                  ) : (
                    <X size={ICON_SIZE.md} className="text-error" aria-hidden="true" />
                  )}
                </InsetRow>
              ))}
              {fingerprint && (
                <InsetRow label="Fingerprint" hideDivider>
                  <InfoHint
                    surface="primary"
                    label="Certificate fingerprint"
                    content={fingerprint}
                  />
                </InsetRow>
              )}
            </>
          )}
        </Card>
      )}

      {failure && !running && <SignInFailure error={failure.message} />}

      <div className="flex flex-wrap gap-2">
        {failure?.code === "microsoft_account_mismatch" &&
          failure.signedIn &&
          ctx.mode === "wizard" && (
            <Button
              variant="outline"
              size="sm"
              surface="secondary"
              onClick={useSignedInAccount}
            >
              <LogIn size={ICON_SIZE.sm} aria-hidden="true" />
              Use the signed-in account
            </Button>
          )}
        {failure?.code === "certificate_not_trusted" &&
          fingerprint &&
          failure.canTrust !== false &&
          ctx.allowTrust !== false && (
            <Button
              variant="outline"
              size="sm"
              surface="secondary"
              onClick={() => run(fingerprint)}
            >
              <ShieldCheck size={ICON_SIZE.sm} aria-hidden="true" />
              Trust this certificate
            </Button>
          )}
        {failure && (
          <Button variant="outline" size="sm" surface="secondary" onClick={() => run()}>
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Try again
          </Button>
        )}
        {ctx.mode === "settings" && !failure && !running && (
          <Button variant="outline" size="sm" surface="secondary" onClick={() => run()}>
            <Wifi size={ICON_SIZE.sm} aria-hidden="true" />
            Test connection
          </Button>
        )}
      </div>
    </div>
  );
}

TestStep.propTypes = {
  value: PropTypes.object.isRequired,
  onChange: PropTypes.func.isRequired,
  ctx: PropTypes.shape({
    file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
    canWrite: PropTypes.bool,
    mode: PropTypes.oneOf(["wizard", "settings"]),
    autoTest: PropTypes.bool,
    allowTrust: PropTypes.bool,
    onValid: PropTypes.func,
    onTest: PropTypes.func,
  }).isRequired,
};
