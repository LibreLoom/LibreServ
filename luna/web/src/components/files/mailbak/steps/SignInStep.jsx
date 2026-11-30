// Sign-in step: one of the three ways a mail server lets Luna in. The
// provider answer picked the method; this step draws only that method's body.
import { useEffect, useRef } from "react";
import PropTypes from "prop-types";
import AppPasswordForm from "./AppPasswordForm.jsx";
import MicrosoftCode from "./MicrosoftCode.jsx";
import ServerDetails from "./ServerDetails.jsx";

/**
 * @param {{
 *   value: {
 *     address?: string, signin?: string, password?: string,
 *     host?: string, port?: number | string, security?: string, username?: string,
 *     provider_name?: string, help?: any, warning?: string | null, check?: any,
 *   },
 *   onChange: (patch: any) => void,
 *   ctx: {
 *     file: { driveId: string, path: string },
 *     canWrite: boolean,
 *     mode: "wizard" | "settings",
 *     onValid?: (ok: boolean) => void,
 *     check?: any,
 *   },
 * }} props
 */
export default function SignInStep({ value, onChange, ctx }) {
  const check = value.check || ctx.check || {};
  const signin = value.signin || check.signin || "app_password";
  const { onValid } = ctx;
  const password = String(value.password || "").trim();
  const valid =
    signin === "password"
      ? Boolean(value.host && value.port && value.username && password)
      : Boolean(password);

  // The Microsoft branch reports through its own approval poll; the other two
  // are valid as soon as their fields are filled.
  const reportedValid = useRef(null);
  useEffect(() => {
    if (signin === "microsoft") return;
    if (reportedValid.current === valid) return;
    reportedValid.current = valid;
    onValid?.(valid);
  }, [onValid, signin, valid]);

  const childValue = check === value.check ? value : { ...value, check };

  if (signin === "microsoft") {
    return <MicrosoftCode file={ctx.file} onValid={onValid} />;
  }
  if (signin === "password") {
    return <ServerDetails value={childValue} onChange={onChange} />;
  }
  return <AppPasswordForm value={childValue} onChange={onChange} />;
}

SignInStep.propTypes = {
  value: PropTypes.shape({
    address: PropTypes.string,
    signin: PropTypes.string,
    password: PropTypes.string,
    host: PropTypes.string,
    port: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
    security: PropTypes.string,
    username: PropTypes.string,
    provider_name: PropTypes.string,
    help: PropTypes.object,
    warning: PropTypes.string,
    check: PropTypes.object,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
  ctx: PropTypes.shape({
    file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
    canWrite: PropTypes.bool,
    mode: PropTypes.oneOf(["wizard", "settings"]),
    onValid: PropTypes.func,
    check: PropTypes.object,
  }).isRequired,
};
