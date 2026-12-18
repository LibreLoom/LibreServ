// Microsoft device-code sign-in: show a code, poll until the person approves
// it on their phone or computer. The refresh token is saved by the server.
import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Check, ExternalLink, RefreshCw } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import { microsoftPoll, microsoftStart } from "../api.js";

/** The server's requested poll gap, in seconds, with a floor so a bad answer cannot spin. */
const MIN_POLL_SECONDS = 1;

/** The page without its scheme, so the address reads as something to retype. */
function readAddress(url) {
  return String(url || "")
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
}

/**
 * @param {{
 *   file: { driveId: string, path: string },
 *   onValid?: (ok: boolean) => void,
 * }} props
 */
export default function MicrosoftCode({ file, onValid }) {
  const [challenge, setChallenge] = useState(null);
  // starting | waiting | done | expired | denied | failed
  const [status, setStatus] = useState("starting");
  const [error, setError] = useState(null);
  const fileRef = useRef(file);
  fileRef.current = file;
  const onValidRef = useRef(onValid);
  onValidRef.current = onValid;

  const begin = useCallback(async () => {
    try {
      const answer = await microsoftStart(fileRef.current);
      setChallenge(answer);
      setStatus("waiting");
    } catch (err) {
      setError(apiErrorMessage(err, "Could not start the Microsoft sign-in."));
      setStatus("failed");
    }
  }, []);

  // The first request starts as the step opens; the state already reads
  // "starting", so nothing changes before the answer arrives.
  useEffect(() => {
    begin();
  }, [begin]);

  /** Ask for a fresh code after one expired or a request failed. */
  const startOver = () => {
    setStatus("starting");
    setError(null);
    begin();
  };

  useEffect(() => {
    if (status !== "waiting" || !challenge) return undefined;
    const seconds = Math.max(MIN_POLL_SECONDS, Number(challenge.interval) || 5);
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const answer = await microsoftPoll(fileRef.current);
        if (cancelled) return;
        const next = answer?.status || "waiting";
        if (next === "done") {
          setStatus("done");
          onValidRef.current?.(true);
        } else if (next === "expired" || next === "denied") {
          setStatus(next);
        }
      } catch (err) {
        if (cancelled) return;
        setError(apiErrorMessage(err, "Could not check the Microsoft sign-in."));
        setStatus("failed");
      }
    }, seconds * 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [challenge, status]);

  return (
    <div className="space-y-3">
      {status === "starting" && (
        <div className="flex justify-center py-6">
          <Spinner size="md" label="Starting the Microsoft sign-in" />
        </div>
      )}

      {status === "failed" && (
        <div className="flex flex-col items-start gap-3">
          <InlineError surface="secondary">{error}</InlineError>
          <Button variant="outline" size="sm" surface="secondary" onClick={startOver}>
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Try again
          </Button>
        </div>
      )}

      {challenge && status !== "starting" && status !== "failed" && (
        <Card surface="primary" padding={false}>
          <div className="flex flex-col items-center gap-3 px-4 py-6 text-center">
            <div className="flex flex-col items-center">
              <p className="text-xs">Your code</p>
              <p className="font-mono text-3xl">{challenge.user_code}</p>
            </div>
            {status === "waiting" && (
              <>
                <Button asChild variant="secondary" surface="primary">
                  <a href={challenge.verify_url} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={ICON_SIZE.sm} aria-hidden="true" />
                    Open {readAddress(challenge.verify_url)}
                  </a>
                </Button>
                <p className="text-xs">Enter the code there, then sign in.</p>
                <Pill variant="info">
                  <span className="m-spin inline-flex shrink-0" aria-hidden="true">
                    <RefreshCw size={ICON_SIZE.xs} />
                  </span>
                  Waiting for you to sign in
                </Pill>
              </>
            )}
            {status === "done" && (
              <Pill variant="success">
                <Check size={ICON_SIZE.xs} aria-hidden="true" />
                Signed in
              </Pill>
            )}
          </div>
        </Card>
      )}

      {status === "expired" && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm">This code expired.</p>
          <Button variant="outline" size="sm" surface="secondary" onClick={startOver}>
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Get a new code
          </Button>
        </div>
      )}

      {status === "denied" && (
        <div className="flex flex-col items-start gap-3">
          <InlineError surface="secondary">
            Microsoft did not approve the sign-in. Go back and try a new code.
          </InlineError>
          <Button variant="outline" size="sm" surface="secondary" onClick={startOver}>
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Get a new code
          </Button>
        </div>
      )}

      <p className="text-sm">
        Microsoft may email you that a new app was connected. That is this backup.
      </p>
    </div>
  );
}

MicrosoftCode.propTypes = {
  file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
  onValid: PropTypes.func,
};
