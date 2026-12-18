import { memo, useState } from "react";
import PropTypes from "prop-types";
import { AnimatePresence, motion as Motion } from "motion/react";
import { AlertTriangle, ChevronRight, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { useFileOps } from "../../../context/FileOpsContext.jsx";
import { labels, moreProblems, opMeta, opMetaParts, opStatus, plain } from "../../../lib/fileOps/copy.js";
import {
  BAR_EXIT,
  BAR_HIDDEN,
  BAR_SHOWN,
  EXIT,
  LINE_EXIT,
  LINE_HIDDEN,
  LINE_SHOWN,
  SPRING,
  TEXT_EXIT,
} from "../../../lib/fileOps/motion.js";
import { inlineProblem, isRunning, opProgress } from "../../../lib/fileOps/selectors.js";
import FileOpItemLine from "./FileOpItemLine.jsx";
import FileOpParts from "./FileOpParts.jsx";
import FileOpProblemsModal from "./FileOpProblemsModal.jsx";
import FileOpProgress from "./FileOpProgress.jsx";
import { RollingNumbers } from "./RollingText.jsx";

const MAX_ACTIVE_LINES = 3;

/**
 * One operation inside the dock: status line, meter, the files being sent,
 * and at most one problem (the oldest) with "N more problems" behind it.
 *
 * Everything below the status line is conditional, so each piece animates its
 * own height in and out rather than appearing between frames. The row stacks
 * with no `space-y`: each animated piece carries its own top gap inside the
 * height it animates, so a piece that leaves takes its gap with it.
 *
 * @param {{ op: import("../../../lib/fileOps/store.js").Op }} props
 */
function FileOpRow({ op }) {
  const ops = useFileOps();
  const [modalOpen, setModalOpen] = useState(false);
  const [modalUsed, setModalUsed] = useState(false);
  const running = isRunning(op) || op.state === "waiting";
  const status = opStatus(op);
  const { item: problem, moreCount } = inlineProblem(op);
  const meta = running ? opMeta(op) : "";
  const activeItems = [];
  if (running && (op.kind === "upload" || op.kind === "gallery")) {
    for (const item of op.items) {
      if (item.state !== "uploading" && item.state !== "finishing") continue;
      activeItems.push(item);
      if (activeItems.length === MAX_ACTIVE_LINES) break;
    }
  }
  // A folder of small files finishes one line and starts the next many times a
  // second. Animating each line in and out made the card breathe constantly,
  // so a long queue gets a fixed set of slots: a file filling one slot swaps
  // its name in place and the card never changes height.
  // Only uploads show per-file lines; a move or copy has none, so reserving
  // slots for them left a tall empty block in the card.
  const showsLines = op.kind === "upload" || op.kind === "gallery";
  const stableSlots = showsLines && running && op.items.length > MAX_ACTIVE_LINES
    ? MAX_ACTIVE_LINES
    : Math.min(MAX_ACTIVE_LINES, activeItems.length);

  return (
    <div data-slot="file-op-row" className="rounded-large-element surface-primary p-3">
      <div className="flex items-start gap-2">
        {/* The status line swaps its words as the operation moves on. Keyed by
            the words themselves, so "Uploading" -> "Uploaded" is a swap and a
            percentage ticking up is not. */}
        {/* overflow-hidden clips the slide to the line, so the outgoing words
            never overlap the line above while they leave. */}
        <p aria-live="polite" className="min-w-0 flex-1 overflow-hidden break-words font-mono text-sm">
          <AnimatePresence mode="wait" initial={false}>
            <Motion.span
              key={plain(status)}
              initial={{ opacity: 0, y: "40%" }}
              animate={{ opacity: 1, y: "0%" }}
              exit={{ opacity: 0, y: "-40%", transition: TEXT_EXIT }}
              transition={SPRING}
              className="block"
            >
              <FileOpParts parts={status} />
            </Motion.span>
          </AnimatePresence>
        </p>
        <AnimatePresence initial={false}>
          {running && op.state !== "waiting" && (
            <Motion.div
              key="cancel"
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.9, transition: EXIT }}
              transition={SPRING}
              className="shrink-0"
            >
              <Button variant="outline" size="sm" surface="primary" onClick={() => ops.cancel(op.id)}>
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                {labels.cancel}
              </Button>
            </Motion.div>
          )}
          {!running && problem && (
            <Motion.div
              key="clear"
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.9, transition: EXIT }}
              transition={SPRING}
              className="shrink-0"
            >
              <Button variant="outline" size="sm" surface="primary" onClick={() => ops.dismiss(op.id)}>
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                {labels.clear}
              </Button>
            </Motion.div>
          )}
        </AnimatePresence>
      </div>

      <AnimatePresence initial={false}>
        {running && (
          <Motion.div
            key="progress"
            initial={BAR_HIDDEN}
            animate={BAR_SHOWN}
            exit={BAR_EXIT}
            transition={SPRING}
            className="overflow-hidden"
          >
            <FileOpProgress pct={opProgress(op)} surface="primary" label={plain(status)} />
          </Motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {meta && (
          <Motion.div
            key="meta"
            initial={LINE_HIDDEN}
            animate={LINE_SHOWN}
            exit={LINE_EXIT}
            transition={SPRING}
            className="overflow-hidden"
          >
            {/* The counters change every emit: the words stay put and the
                numbers roll, so nothing re-enters ten times a second. */}
            <p className="font-mono text-xs">
              <RollingNumbers parts={opMetaParts(op)} />
            </p>
          </Motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {op.error && (
          <Motion.p
            key="error"
            initial={LINE_HIDDEN}
            animate={LINE_SHOWN}
            exit={LINE_EXIT}
            transition={SPRING}
            className="flex items-start gap-2 overflow-hidden rounded-large-element border border-error/30 bg-error/20 p-3 text-sm"
          >
            <AlertTriangle size={ICON_SIZE.md} className="mt-0.5 shrink-0 text-error" aria-hidden="true" />
            <span className="min-w-0 break-words">{op.error}</span>
          </Motion.p>
        )}
      </AnimatePresence>

      {stableSlots > 1 ? (
        <div className="space-y-2">
          {Array.from({ length: stableSlots }, (_, slot) => {
            const item = activeItems[slot];
            return (
              <div key={slot} className="min-h-[4.25rem]">
                {item ? <FileOpItemLine op={op} item={item} /> : null}
              </div>
            );
          })}
        </div>
      ) : (
        <AnimatePresence initial={false}>
          {activeItems.map((item) => (
            <Motion.div
              key={item.id}
              initial={LINE_HIDDEN}
              animate={LINE_SHOWN}
              exit={LINE_EXIT}
              transition={SPRING}
              className="overflow-hidden"
            >
              <FileOpItemLine op={op} item={item} />
            </Motion.div>
          ))}
        </AnimatePresence>
      )}

      <AnimatePresence initial={false}>
        {problem && (
          <Motion.div
            key="problem"
            initial={LINE_HIDDEN}
            animate={LINE_SHOWN}
            exit={LINE_EXIT}
            transition={SPRING}
            className="overflow-hidden"
          >
            <FileOpItemLine op={op} item={problem} />
          </Motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {moreCount > 0 && (
          <Motion.div
            key="more"
            initial={LINE_HIDDEN}
            animate={LINE_SHOWN}
            exit={LINE_EXIT}
            transition={SPRING}
            className="overflow-hidden"
          >
            <Button variant="outline" size="sm" surface="primary" onClick={() => {
              setModalUsed(true);
              setModalOpen(true);
            }}>
              {moreProblems(moreCount)}
              <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
            </Button>
          </Motion.div>
        )}
      </AnimatePresence>

      {modalUsed && <FileOpProblemsModal opId={op.id} open={modalOpen} onClose={() => setModalOpen(false)} />}
    </div>
  );
}

export default memo(FileOpRow);

FileOpRow.propTypes = {
  op: PropTypes.object.isRequired,
};
