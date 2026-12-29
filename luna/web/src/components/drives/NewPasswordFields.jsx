import PropTypes from "prop-types";
import FormInput from "../common/forms/FormInput.jsx";
import { EMPTY_PASSWORD_PROBLEM } from "../../lib/driveCrypt.js";

/**
 * The new password, asked for twice. Used wherever a
 * drive's password is chosen: Protect, Change password, and the Add-drive
 * hand-off. The caller owns the values (they are never stored anywhere else)
 * and checks them with `newPasswordProblem` before going on.
 *
 * @param {{
 *   idPrefix: string,
 *   password: string,
 *   again: string,
 *   onPassword: (value: string) => void,
 *   onAgain: (value: string) => void,
 *   label?: string,
 *   error?: string,
 *   surface?: "primary" | "secondary",
 *   loading?: boolean,
 * }} props
 */
export default function NewPasswordFields({ idPrefix, password, again, onPassword, onAgain, label = "Password", error = "", surface = "secondary", loading = false }) {
  // newPasswordProblem's empty-password message belongs to the first field;
  // a mismatch belongs to the "once more" field.
  const firstError = error === EMPTY_PASSWORD_PROBLEM ? error : "";
  const againError = firstError ? "" : error;
  return (
    <div>
      <FormInput
        label={label}
        name={`${idPrefix}-new`}
        type="password"
        icon="password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => onPassword(e.target.value)}
        error={firstError}
        surface={surface}
        loading={loading}
        disabled={loading}
        className="mb-4"
      />
      <FormInput
        label={`${label}, once more`}
        name={`${idPrefix}-again`}
        type="password"
        icon="password"
        autoComplete="new-password"
        value={again}
        onChange={(e) => onAgain(e.target.value)}
        error={againError}
        surface={surface}
        loading={loading}
        disabled={loading}
        className="mb-0"
      />
    </div>
  );
}

NewPasswordFields.propTypes = {
  idPrefix: PropTypes.string.isRequired,
  password: PropTypes.string.isRequired,
  again: PropTypes.string.isRequired,
  onPassword: PropTypes.func.isRequired,
  onAgain: PropTypes.func.isRequired,
  label: PropTypes.string,
  error: PropTypes.string,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  loading: PropTypes.bool,
};
