import PropTypes from "prop-types";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import PathText from "@libreloom/ui/components/common/PathText.jsx";

/** The level under a health-check row's one-sentence message. */
export default function CheckMore({ text }) {
  return (
    <CollapsibleSection title="Details" size="xs" pill className="mt-1">
      <p className="text-xs text-primary break-words">
        <PathText text={text} />
      </p>
    </CollapsibleSection>
  );
}

CheckMore.propTypes = {
  text: PropTypes.string.isRequired,
};
