// Setup step 1: which address this backup watches, and who hosts its mail.
// The step draws only its field and result block; the wizard card (or a
// Settings card) is the outer surface.
import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Check, Pencil, X } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import { checkAddress } from "../api.js";

/** One @ sign, then a dot in the domain. Anything else is not worth asking Luna about. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Wait this long after the last keystroke before asking about the domain. */
const CHECK_DELAY_MS = 600;
const INPUT_CLASS =
  "w-full rounded-pill border border-transparent surface-primary py-2 pl-5 pr-10 outline-none focus:border-accent";

/**
 * @typedef {object} StepContext
 * @property {{ driveId: string, path: string }} file
 * @property {boolean} canWrite
 * @property {"wizard"|"settings"} mode
 * @property {(ok: boolean) => void} [onValid]
 */

/**
 * @param {{
 *   value: { address?: string, provider?: string, check?: any },
 *   onChange: (patch: any) => void,
 *   ctx: StepContext,
 * }} props
 */
export default function AccountStep({ value, onChange, ctx }) {
  const address = value.address || "";
  const trimmed = address.trim();
  const looksValid = EMAIL_RE.test(trimmed);
  /** The answer only counts for the address it was asked about. */
  const found = value.check && value.check.address === trimmed ? value.check : null;
  /** The address whose answer is on its way, so the loading card names it. */
  const [checking, setChecking] = useState(null);
  const pending = checking !== null;
  const [error, setError] = useState(null);

  // The callbacks come from a parent that re-renders on every keystroke; refs
  // keep the check stable so the debounce is not restarted by an unrelated
  // render while the answer is on its way.
  const fileRef = useRef(ctx.file);
  fileRef.current = ctx.file;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const addressRef = useRef(trimmed);
  addressRef.current = trimmed;
  /** The address already being asked about, so one address is asked once. */
  const inFlight = useRef(null);
  /** Addresses already asked about, so a refusal does not retry in a loop. */
  const attempted = useRef(null);

  const runCheck = useCallback(async (nextAddress, retry = false) => {
    if (!nextAddress || nextAddress !== addressRef.current) return;
    if (inFlight.current || (!retry && attempted.current === nextAddress)) return;
    attempted.current = nextAddress;
    inFlight.current = nextAddress;
    setChecking(nextAddress);
    setError(null);
    try {
      const answer = await checkAddress(fileRef.current, nextAddress);
      if (addressRef.current !== nextAddress) return;
      // A success may be asked about again later if the person edits the
      // address away and back; a refusal must not retry on its own.
      attempted.current = null;
      onChangeRef.current({
        check: { ...answer, address: nextAddress },
        provider: answer.provider,
        signin: answer.signin,
      });
    } catch (err) {
      if (addressRef.current !== nextAddress) return;
      setError(apiErrorMessage(err, "Could not check this address."));
      onChangeRef.current({ check: null });
    } finally {
      if (inFlight.current === nextAddress) {
        inFlight.current = null;
        setChecking(null);
      }
    }
  }, []);

  // Ask once the typing pauses, and again at once when the field loses focus.
  useEffect(() => {
    if (!looksValid || found || attempted.current === trimmed) return undefined;
    const timer = setTimeout(() => {
      runCheck(trimmed);
    }, CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [looksValid, found, trimmed, runCheck]);

  const valid = Boolean(found);
  const { onValid } = ctx;
  // Report once per value, so a parent that rebuilds `onValid` each render
  // cannot turn this effect into a render loop.
  const reportedValid = useRef(null);
  useEffect(() => {
    if (reportedValid.current === valid) return;
    reportedValid.current = valid;
    onValid?.(valid);
  }, [onValid, valid]);

  const useGeneric = () => onChange({ provider: "generic", signin: "password" });
  const generic = found && (value.provider === "generic" || found.provider === "generic");
  /** The domain whose answer is on its way, or "" when the field moved on. */
  const askingDomain = checking && checking === trimmed ? checking.split("@")[1] : "";

  return (
    <div className="space-y-3">
      <div>
        <FieldLabel htmlFor="mailbak-account-address" surface="secondary">
          Email address
        </FieldLabel>
        <div className="relative">
          <input
            id="mailbak-account-address"
            type="email"
            inputMode="email"
            autoComplete="off"
            className={INPUT_CLASS}
            value={address}
            onChange={(event) => {
              setError(null);
              onChange({ address: event.target.value, check: null });
            }}
            onBlur={() => {
              // Leaving the field asks again only after a refused answer;
              // a good answer stays.
              if (looksValid && !found) runCheck(trimmed, Boolean(error));
            }}
          />
          {pending && (
            <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center">
              <Spinner size="sm" decorative />
            </span>
          )}
        </div>
      </div>

      {error && (
        <Card surface="primary" padding={false} late>
          <div className="flex items-start gap-3 px-4 py-3">
            <X size={ICON_SIZE.md} className="mt-0.5 shrink-0 text-error" aria-hidden="true" />
            <p className="text-sm">{error}</p>
          </div>
        </Card>
      )}

      {!error && !found && askingDomain && (
        <Card surface="primary" padding={false} late>
          <div className="flex items-start gap-3 px-4 py-3" role="status">
            <Spinner size="md" decorative className="mt-0.5" />
            <div className="min-w-0 flex-1">
              <p>Checking who hosts this mail</p>
              <p className="text-sm">
                Reading the mail records for <InlinePill>{askingDomain}</InlinePill>.
              </p>
            </div>
          </div>
        </Card>
      )}

      {!error && found && generic && (
        <Card surface="primary" padding={false} late>
          <div className="px-4 py-3">
            {found.provider === "generic" ? (
              <>
                <p>We couldn't tell who hosts this mail.</p>
                <p className="text-sm">You can enter the server details next.</p>
              </>
            ) : (
              <>
                <p>Set up your own server details.</p>
                <p className="text-sm">
                  The detected provider wasn't right. Enter your server details next.
                </p>
              </>
            )}
          </div>
        </Card>
      )}

      {!error && found && !generic && (
        <Card surface="primary" padding={false} late>
          <div className="flex items-start gap-3 px-4 py-3">
            <Check size={ICON_SIZE.md} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p>{found.provider_name} found</p>
              <p className="text-sm">
                From the mail records for <InlinePill>{found.domain}</InlinePill>.
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              surface="primary"
              className="shrink-0"
              onClick={useGeneric}
            >
              <Pencil size={ICON_SIZE.sm} aria-hidden="true" />
              Not right?
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}

AccountStep.propTypes = {
  value: PropTypes.shape({
    address: PropTypes.string,
    provider: PropTypes.string,
    check: PropTypes.object,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
  ctx: PropTypes.shape({
    file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
    canWrite: PropTypes.bool,
    mode: PropTypes.oneOf(["wizard", "settings"]),
    onValid: PropTypes.func,
  }).isRequired,
};
