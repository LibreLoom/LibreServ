import PropTypes from "prop-types";
import { Info } from "lucide-react";
import IconActions from "@libreloom/ui/components/ui/IconActions.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/** @param {{ label: string, onClick: () => void, surface?: "primary" | "secondary" }} props */
export function PropertiesButton({ label, onClick, surface = "secondary" }) {
  // Every file row carries one, so it is the light icon button (W4/W6).
  return (
    <IconActions
      surface={surface}
      iconSize={ICON_SIZE.sm}
      actions={[{ key: "properties", label: "Properties", aria: `Properties for ${label}`, icon: Info, run: onClick }]}
    />
  );
}

PropertiesButton.propTypes = {
  label: PropTypes.string.isRequired,
  onClick: PropTypes.func.isRequired,
  surface: PropTypes.oneOf(["primary", "secondary"]),
};
