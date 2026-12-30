import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, RotateCcw, Rss, Save, SlidersHorizontal, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import ShakeTarget from "@libreloom/ui/components/ui/ShakeTarget.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import { InfoHint, TermHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import DeviceTokenAdvanced from "./DeviceTokenAdvanced.jsx";
import { getJson, putJson, apiErrorMessage } from "../../../lib/api";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const DEFAULT_FEED_PLACEHOLDER =
  "https://gt.plainskill.net/LibreLoom/LibreServ/raw/branch/feeds";

const INPUT_CLASS =
  "w-full min-w-0 rounded-pill surface-primary px-5 py-2 font-mono";

/** Keys shown in the form: stored override, else the key Luna is actually using. */
function signingKeysForDisplay(source) {
  const s = source || {};
  const stored = s.keys || [];
  if (stored.length > 0) return stored.map((file) => String(file).trim());
  const effective = s.effective_keys || [];
  if (effective.length > 0) return effective.map((file) => String(file).trim());
  return (s.defaults?.keys || []).map((file) => String(file).trim());
}

/** Keys sent on save — empty means “keep Luna’s built-in release key”. */
function signingKeysForSave(keyFiles, source) {
  const defaults = (source?.defaults?.keys || []).map((file) => String(file).trim());
  const trimmed = keyFiles.map((file) => file.trim()).filter((file) => file.length > 0);
  if (trimmed.length === 0) return [];
  if (trimmed.join("\n\n") === defaults.join("\n\n")) return [];
  return trimmed;
}

const CHANNEL_OPTIONS = [
  { value: "stable", label: "Stable" },
  { value: "beta", label: "Beta" },
];

export default function UpdateSourceCard({ index = 3 }) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const [modalOpen, setModalOpen] = useState(false);
  const source = useQuery({
    queryKey: ["updates-source"],
    queryFn: () => getJson("/api/v1/system/updates/source"),
  });

  const s = source.data || {};

  const onSaved = (data) => {
    queryClient.setQueryData(["updates-source"], (old) => {
      const prev = /** @type {Record<string, unknown>} */ (old || {});
      return { ...prev, ...data };
    });
    queryClient.invalidateQueries({ queryKey: ["updates-source"] });
    queryClient.invalidateQueries({ queryKey: ["system-updates"] });
  };

  const changeChannel = useMutation({
    mutationFn: (/** @type {string} */ channel) =>
      putJson("/api/v1/system/updates/source", { channel }),
    onSuccess: (data) => {
      addToast({ type: "success", message: "Update channel saved." });
      onSaved(data);
    },
  });

  return (
    <SettingsCard icon={SlidersHorizontal} title="Advanced" padding={false} index={index} noHeightAnim={false} keywords={["advanced", "update channel", "update source", "feed", "signing keys", "device token", "beta", "stable", "developer"]}>
      <div className="px-5 py-4 space-y-4">
        {/* One section for everything about updates: the channel the release
            comes down from and where Luna reads it. Each control is its own
            pill row, so the two never read as one line. */}
        <CollapsibleSection title="Updates" mono pill>
          <div className="space-y-3 mb-1">
            <div
              className="surface-primary rounded-pill px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
              role="group"
              aria-labelledby="update-channel-label"
            >
              <div className="text-secondary text-sm" id="update-channel-label">
                Update channel{" "}
                <InfoHint
                  surface="primary"
                  label="What the update channel is"
                  content="Stable gets releases once they are tested. Beta gets new versions sooner and may have bugs. You can switch back to Stable at any time, and Luna does not go back to an older version when you do."
                />
              </div>
              <SegmentedControl
                aria-label="Update channel"
                surface="primary"
                value={s.channel || "stable"}
                options={CHANNEL_OPTIONS}
                onChange={(channel) => {
                  if (source.data && channel !== s.channel) changeChannel.mutate(channel);
                }}
              />
              {changeChannel.isError && (
                <InlineError className="text-secondary w-full">
                  {apiErrorMessage(changeChannel.error, "Couldn't change the update channel. Try again.")}
                </InlineError>
              )}
            </div>

            <div
              className="surface-primary rounded-pill px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
              role="group"
              aria-labelledby="update-source-label"
            >
              <h3 className="text-secondary text-sm" id="update-source-label">Update source</h3>
              <Button
                type="button"
                variant="outline"
                surface="primary"
                size="sm"
                onClick={() => setModalOpen(true)}
              >
                <Rss size={ICON_SIZE.sm} aria-hidden="true" />
                Edit update source
              </Button>
            </div>
          </div>
        </CollapsibleSection>

        <DeviceTokenAdvanced />
      </div>

      {source.data && (
        <UpdateSourceModal
          open={modalOpen}
          initial={source.data}
          onClose={() => setModalOpen(false)}
          onSaved={onSaved}
        />
      )}
    </SettingsCard>
  );
}

function UpdateSourceModal({ open = true, initial, onClose, onSaved }) {
  const { addToast } = useToast();
  const s = useMemo(() => initial || {}, [initial]);

  const [feedUrl, setFeedUrl] = useState(s.feed_url || "");
  const [keysText, setKeysText] = useState(signingKeysForDisplay(s).join("\n\n"));
  const [saveError, setSaveError] = useState(null);

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- props/open seed draft UI state
    setFeedUrl(s.feed_url || "");
    setKeysText(signingKeysForDisplay(s).join("\n\n"));
    setSaveError(null);
  }, [open, s]);

  const keyFiles = keysText
    .split(/\n\s*\n/)
    .map((file) => file.trim())
    .filter((file) => file.length > 0);
  const defaults = s.defaults || {};
  const initialKeyFiles = signingKeysForDisplay(s);
  const dirty =
    feedUrl !== (s.feed_url || "") || keyFiles.join("\n\n") !== initialKeyFiles.join("\n\n");

  const save = useMutation({
    mutationFn: () =>
      putJson("/api/v1/system/updates/source", {
        feed_url: feedUrl.trim(),
        channel: s.channel || "stable",
        keys: signingKeysForSave(keyFiles, s),
      }),
    onSuccess: (data) => {
      addToast({ type: "success", message: "Update source saved." });
      onSaved(data);
      onClose();
    },
    onError: (err) => setSaveError(apiErrorMessage(err, "Couldn't save the update source. Try again.")),
  });

  const handleSave = () => {
    const trimmed = feedUrl.trim();
    if (!trimmed) {
      setSaveError("The feed address needs a value. Put in the old address if you want to keep it.");
      return;
    }
    if (!/^https?:\/\//i.test(trimmed)) {
      setSaveError("The feed address must start with http:// or https://.");
      return;
    }
    for (const file of keyFiles) {
      let parsed;
      try {
        parsed = JSON.parse(file);
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.keys)) {
        setSaveError(
          "One of those signing keys is not a valid Luna signing key. Paste the whole contents of keys/luna-feed.pub, starting with {.",
        );
        return;
      }
    }
    setSaveError(null);
    save.mutate();
  };

  const restoreDefaults = () => {
    setFeedUrl(defaults.feed_url || "");
    // Two key files are separated by a blank line, the same way the textarea
    // splits them on save; a single newline would merge them into one key.
    setKeysText((defaults.keys || []).map((file) => String(file).trim()).join("\n\n"));
    setSaveError(null);
  };

  const feedShake =
    saveError && (saveError.includes("feed address") || saveError.includes("http://"))
      ? saveError
      : null;
  const keysShake =
    saveError && saveError.includes("signing keys") ? saveError : null;

  return (
    <ModalCard open={open} title="Update source" onClose={onClose}>
      {({ close }) => (
        // A real form, so ShakeTarget can shake again when Save is pressed
        // with the same mistake still in place.
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!dirty || save.isPending) return;
            handleSave();
          }}
        >
          <div className="p-4 rounded-large-element bg-warning/20 border-2 border-warning/30">
            <div className="flex items-center gap-3">
              <AlertTriangle size={ICON_SIZE.lg} className="text-primary flex-shrink-0" aria-hidden="true" />
              <p className="text-sm text-primary">
                Only change this if you want Luna to get updates elsewhere.{" "}
                <InfoHint
                  label="What these settings control"
                  content="They control where Luna gets its own software updates. They do not change your files, photos, or backups. A wrong value can stop Luna from updating."
                />
              </p>
            </div>
          </div>
          <p className="text-primary text-sm">
            This is for this Luna&apos;s server software, not your files or backups.
          </p>

          <div>
            <FieldLabel htmlFor="us-feed-url" surface="secondary">
              Feed address{" "}
              <InfoHint
                label="What the feed address is"
                content="The web address of the folder that holds Luna's update lists. Luna adds luna/ and your channel (stable or beta) to find the right list."
              />
            </FieldLabel>
            <ShakeTarget shake={feedShake}>
              <input
                id="us-feed-url"
                type="text"
                value={feedUrl}
                onChange={(e) => setFeedUrl(e.target.value)}
                placeholder={defaults.feed_url || DEFAULT_FEED_PLACEHOLDER}
                className={INPUT_CLASS}
              />
            </ShakeTarget>
          </div>

          <div>
            <FieldLabel htmlFor="us-keys" surface="secondary">
              Signing keys{" "}
              <InfoHint
                label="What signing keys do"
                content="Luna installs an update only if its signature matches one of these public keys. This proves that the update comes from the project and did not change on the way."
              />
            </FieldLabel>
            <ShakeTarget shake={keysShake}>
              <textarea
                id="us-keys"
                value={keysText}
                onChange={(e) => setKeysText(e.target.value)}
                rows={6}
                placeholder={(defaults.keys || []).join("\n\n") || "Luna's built-in release key"}
                className="w-full min-w-0 rounded-large-element surface-primary px-5 py-2 font-mono text-sm"
              />
            </ShakeTarget>
            <p className="mt-2 text-primary text-sm">
              Paste the whole contents of keys/luna-feed.pub. Put a blank line between two
              key files.{" "}
              <TermHint content="A Luna signing key is a small JSON file holding an ML-DSA-65 and an SLH-DSA public key. It is safe to share.">
                Luna signing key
              </TermHint>.
              {s.default_keys
                ? " This is the key that came with Luna. Keep it unless a different signer signs your updates."
                : " Clear the field and save to go back to Luna's built-in release key."}
            </p>
          </div>

          {saveError && <InlineError>{saveError}</InlineError>}

          <div className="flex gap-2 pt-1">
            <Button
              type="submit"
              variant="primary"
              loading={save.isPending}
              disabled={!dirty}
              className="flex-1"
            >
              {save.isPending ? null : (
                <>
                  <Save size={ICON_SIZE.sm} aria-hidden="true" />
                  Save changes
                </>
              )}
            </Button>
            <Button
              type="button"
              variant="outline"
              surface="secondary"
              onClick={restoreDefaults}
              disabled={save.isPending}
            >
              <RotateCcw size={ICON_SIZE.sm} aria-hidden="true" />
              Use defaults
            </Button>
            <Button
              type="button"
              variant="outline"
              surface="secondary"
              onClick={close}
              disabled={save.isPending}
            >
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
          </div>
        </form>
      )}
    </ModalCard>
  );
}
