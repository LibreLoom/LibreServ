import PropTypes from "prop-types";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";

/**
 * The compact location pill inside FileBrowser's picker header. Shows the
 * drive or shared root name; picking another entry jumps to that root.
 * On narrow screens it wraps above the path crumbs; on wide screens it sits
 * beside the path without an extra card or a separate label row.
 *
 * @param {{
 *   options: Array<{ value: string, label: string }>,
 *   value: string,
 *   onChange: (value: string) => void,
 * }} props
 */
export default function PickerLocationControl({ options, value, onChange }) {
  return (
    <Dropdown
      options={options}
      value={value}
      onChange={onChange}
      bg="secondary"
      aria-label="Location"
      align="end"
      className="w-40 sm:w-48"
    />
  );
}

PickerLocationControl.propTypes = {
  options: PropTypes.arrayOf(PropTypes.shape({ value: PropTypes.string.isRequired, label: PropTypes.string.isRequired })).isRequired,
  value: PropTypes.string.isRequired,
  onChange: PropTypes.func.isRequired,
};
