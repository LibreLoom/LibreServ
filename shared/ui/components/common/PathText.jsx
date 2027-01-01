import { Fragment } from "react";
import PropTypes from "prop-types";
import PathTrail from "./PathTrail.jsx";

// Server strings can only carry an ASCII path like `Settings -> About -> Advanced`.
// Match that chain so the web UI can draw it with PathTrail instead.
const PATH_CHAIN = /([A-Z][A-Za-z0-9'-]*(?: [A-Z][A-Za-z0-9'-]*)*)((?: -> [^.,;:!?\n]+)+)/g;
// A sentence can keep going after the last step ("Advanced to use offsite backups").
const CONTINUATION = /\s+(?:to|as|for|so|then|and|from|on|in)\s+/;

/**
 * Split plain text into plain runs and path chains for PathText.
 * @param {string} text
 * @returns {Array<{ type: "plain", value: string } | { type: "path", steps: string[] }>}
 */
export function splitPathText(text) {
  /** @type {Array<{ type: "plain", value: string } | { type: "path", steps: string[] }>} */
  const parts = [];
  let cursor = 0;
  for (const match of text.matchAll(PATH_CHAIN)) {
    const start = match.index ?? 0;
    if (start < cursor) continue;
    const [chain] = match;
    const steps = chain.split(" -> ").map((step) => step.trim());
    let trailing = "";
    const last = steps[steps.length - 1];
    const continuation = CONTINUATION.exec(last);
    if (continuation) {
      trailing = last.slice(continuation.index);
      steps[steps.length - 1] = last.slice(0, continuation.index).trim();
    }
    if (steps.some((step) => !step || !/^[A-Z0-9]/.test(step))) continue;
    const end = start + chain.length - trailing.length;
    if (start > cursor) parts.push({ type: "plain", value: text.slice(cursor, start) });
    parts.push({ type: "path", steps });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ type: "plain", value: text.slice(cursor) });
  return parts;
}

/**
 * A plain server string, with any ASCII `A -> B` path drawn as a PathTrail
 * (real chevrons between the steps) instead of showing the arrows as text.
 *
 * @param {{ text: string }} props
 */
export default function PathText({ text }) {
  if (typeof text !== "string" || text.length === 0) return text ?? null;
  const parts = splitPathText(text);
  if (parts.length === 1 && parts[0].type === "plain") return <>{text}</>;
  return (
    <>
      {parts.map((part, index) =>
        part.type === "plain" ? (
          <Fragment key={index}>{part.value}</Fragment>
        ) : (
          <PathTrail key={index} steps={part.steps} />
        ),
      )}
    </>
  );
}

PathText.propTypes = {
  text: PropTypes.string.isRequired,
};
