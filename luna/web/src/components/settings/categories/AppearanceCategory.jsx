import { cn } from "@libreloom/ui/lib/utils.js";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Palette,
  Moon,
  Sun,
  Monitor,
  RotateCcw,
  Check,
  Clock,
  Lightbulb,
  Sparkles,
  Vibrate,
} from "lucide-react";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import SlideCollapse from "@libreloom/ui/components/common/SlideCollapse.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { useSmoothResize } from "@libreloom/ui/hooks/useSmoothResize.js";
import { useTheme } from "@libreloom/ui/hooks/useTheme.jsx";
import { M3_SPRING } from "@libreloom/ui/motion/index.js";
import {
  useHapticsEnabled,
  setHapticsEnabled,
  haptic,
} from "@libreloom/ui/utils/haptics.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { setMotionEnabled } from "@libreloom/ui/lib/motionPreference.js";
import { useMotionEnabled } from "@libreloom/ui/hooks/useMotionPreference.js";
import {
  restoreDismissedTips,
  setTipsEnabled,
  useTipState,
} from "../../../lib/tips.js";

const THEME_OPTIONS = [
  { value: "system", icon: Monitor, label: "System" },
  { value: "light", icon: Sun, label: "Light" },
  { value: "dark", icon: Moon, label: "Dark" },
];

/* color-scan: ignore-file custom theme color picker UI — hex values are the data */
const HEX = /^#[0-9A-Fa-f]{6}$/;

function getLuminance(hex) {
  const rgb = parseInt(hex.slice(1), 16);
  const toLinear = (c) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  const r = toLinear(((rgb >> 16) & 0xff) / 255);
  const g = toLinear(((rgb >> 8) & 0xff) / 255);
  const b = toLinear((rgb & 0xff) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function getContrastRatio(hex1, hex2) {
  const l1 = getLuminance(hex1);
  const l2 = getLuminance(hex2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const LIGHT_DEFAULTS = {
  primary: "#ffffff",
  secondary: "#000000",
  accent: "#767676",
};
const DARK_DEFAULTS = {
  primary: "#000000",
  secondary: "#ffffff",
  accent: "#767676",
};

const PRESETS = [
  {
    label: "Ocean",
    colors: { primary: "#cce7f5", secondary: "#0c4a6e", accent: "#1888b8" },
  },
  {
    label: "Forest",
    colors: { primary: "#dcfce7", secondary: "#14532d", accent: "#15803d" },
  },
  {
    label: "Sunset",
    colors: { primary: "#ffedd5", secondary: "#5c1d0a", accent: "#c45635" },
  },
  {
    label: "Lavender",
    colors: { primary: "#e9d5fa", secondary: "#4a148c", accent: "#c061cb" },
  },
  {
    label: "Midnight",
    colors: { primary: "#e2e8f0", secondary: "#0f172a", accent: "#0ea5e9" },
  },
  {
    label: "Muted",
    colors: { primary: "#f5f5f5", secondary: "#1a1a1a", accent: "#686868" },
  },
  {
    label: "Soft dark",
    colors: { primary: "#dddddd", secondary: "#000000", accent: "#686868" },
  },
];

const sameColors = (a, b) =>
  a?.primary === b.primary &&
  a?.secondary === b.secondary &&
  a?.accent === b.accent;

/**
 * A selectable palette: three overlapping dots plus its name. Memoized on
 * purpose: a palette change re-renders the chips, and only the chip whose
 * selection (or preview dots) changed should rebuild.
 */
/** @type {import("react").NamedExoticComponent<{ label: string, dots: string[], selected: boolean, colors?: { primary: string, secondary: string, accent: string }, onSelect: (next: any) => void, ariaLabel: string }>} */
const PaletteChip = memo(function PaletteChip({
  label,
  dots,
  selected,
  colors,
  onSelect,
  ariaLabel,
}) {
  const chipRef = useRef(/** @type {HTMLButtonElement | null} */ (null));
  // The check's room grows and shrinks on the Expressive fast spatial spring,
  // so the pill and every chip beside it glide with a live overshoot instead
  // of a tweened layout template. Width is measured content; the spring is
  // visual only and leaves the element at its target size.
  useSmoothResize(chipRef, { x: true, spring: M3_SPRING.spatialFast });

  return (
    <button
      ref={chipRef}
      type="button"
      onClick={() => {
        haptic("selection");
        onSelect(colors);
      }}
      aria-label={ariaLabel}
      aria-pressed={selected}
      className={cn(
        "inline-flex items-center overflow-hidden rounded-pill border-2 py-1 pl-2 pr-3 text-sm",
        "gap-2 m-state m-press",
        "no-focus-outline focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2",
        selected
          ? "border-accent"
          : "border-primary/10 hover:border-primary/30",
      )}
    >
      <span className="flex shrink-0 -space-x-2" aria-hidden="true">
        {dots.map((color, i) => (
          <span
            key={i}
            data-palette-dot=""
            className="h-5 w-5 rounded-full border border-secondary/30 m-state"
            // The dots carry literal hex, not the palette variables, so
            // index.css morphs them on the same effects spring instead of
            // snapping while the page changes around them (a flip reorders
            // them).
            style={{ backgroundColor: color }}
          />
        ))}
      </span>
      <span className="whitespace-nowrap">{label}</span>
      {/* The check's room is collapsed with the grid's gap cancelled by the
          negative margin, so a selected chip grows by exactly the check and
          its gap. The tick scales and fades on the shared check recipe. */}
      <span
        className={cn(
          "m-check flex h-3 shrink-0 items-center justify-center",
          selected ? "w-3" : "-ml-2 w-0 overflow-hidden",
        )}
        data-checked={selected ? "true" : "false"}
        aria-hidden="true"
      >
        <Check
          size={ICON_SIZE.xs}
          aria-hidden="true"
          className="block shrink-0"
        />
      </span>
    </button>
  );
});

/** One color: round swatch (opens the picker), its name, and a hex field. */
function ColorSwatch({ label, value, onChange, onTextChange = onChange, onSettled }) {
  const [draft, setDraft] = useState(value);
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    setDraft(value);
  }
  const inputRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  // The swatch is uncontrolled while the picker moves. A controlled colour
  // input is restored by React after every change, so keeping it live meant a
  // React render per frame of a drag; the native control already paints the
  // colour the picker is on. This only brings it back in line when the palette
  // changes from somewhere else (a preset chip, a typed hex).
  useEffect(() => {
    const input = inputRef.current;
    if (input && typeof value === "string" && input.value.toLowerCase() !== value.toLowerCase()) {
      input.value = value;
    }
  }, [value]);
  const valid = HEX.test(draft);

  return (
    <div className="flex min-w-0 flex-col items-center gap-2">
      <input
        ref={inputRef}
        type="color"
        defaultValue={value}
        // Fires once per move of the picker; it only schedules the palette
        // commit, so a drag frame does no React work at all. The hex field
        // below follows the palette when it commits.
        onChange={(e) => onChange(e.target.value)}
        // The picker closes on blur; commit the drag's colour right then
        // instead of waiting for the pause timer.
        onBlur={onSettled}
        aria-label={`Choose ${label} color`}
        // The browser paints a square swatch inside the input; round the swatch itself.
        // The ring stays visible when the chosen color matches the panel behind it
        // (for example the Text color on a page-colored panel).
        className={cn(
          "h-14 w-14 shrink-0 cursor-pointer appearance-none overflow-hidden rounded-full border-2 border-secondary/50 bg-transparent p-0",
          "[&::-webkit-color-swatch-wrapper]:p-0",
          "[&::-webkit-color-swatch]:rounded-full [&::-webkit-color-swatch]:border-0",
          "[&::-moz-color-swatch]:rounded-full [&::-moz-color-swatch]:border-0",
        )}
      />
      <span className="text-sm">{label}</span>
      <input
        type="text"
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          if (HEX.test(e.target.value)) onTextChange(e.target.value);
        }}
        placeholder="#000000"
        aria-label={`${label} hex value`}
        className={cn(
          "w-full min-w-0 max-w-[7rem] rounded-pill border-2 surface-secondary px-3 py-1 text-center text-sm font-mono outline-none focus:border-accent",
          valid ? "border-secondary/20" : "border-error",
        )}
      />
    </div>
  );
}

/**
 * After the colour picker's last change, how long to wait before the new
 * palette is written to the page. A colour drag fires dozens of changes a
 * second and every palette write restyles the whole document (59ms of
 * recalculation per write on the production bundle, one blocked frame each):
 * the swatch previews itself, and the page follows once the pointer pauses.
 */
const LIVE_PALETTE_COMMIT_MS = 150;

/**
 * Live colour edits: the palette is committed once the drag pauses. Returns
 * `[change, flush]`; `flush` applies the pending palette now.
 *
 * @param {(colors: { primary: string, secondary: string, accent: string }) => void} commit
 */
function useLivePalette(commit) {
  const latest = useRef(commit);
  const pending = useRef(
    /** @type {{ primary: string, secondary: string, accent: string } | null} */ (null),
  );
  const timer = useRef(/** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined));
  useEffect(() => {
    latest.current = commit;
  });

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const colors = pending.current;
    if (!colors) return;
    pending.current = null;
    latest.current(colors);
  }, []);

  // Leaving the page mid-drag must not drop the colour the person chose.
  useEffect(() => () => flush(), [flush]);

  const change = useCallback(
    (colors) => {
      pending.current = colors;
      clearTimeout(timer.current);
      timer.current = setTimeout(flush, LIVE_PALETTE_COMMIT_MS);
    },
    [flush],
  );

  return [change, flush];
}

/** The light/dark/system choice. Its own subscriber: nothing else changes with it. */
const ThemeCard = memo(function ThemeCard() {
  const { theme, setTheme } = useTheme();
  return (
    <SettingsCard
      icon={Palette}
      title="Theme"
      padding={false}
      index={0}
      keywords={["appearance", "dark mode", "night mode", "light mode", "system", "color scheme", "colour scheme", "display"]}
    >
      <SettingsRow
        label="Color scheme"
        description="Choose light, dark, or your device's setting."
        stack
        keywords={["dark", "night", "light", "theme", "color", "colour", "mode", "appearance", "system"]}
      >
        <SegmentedControl
          options={THEME_OPTIONS}
          value={theme}
          onChange={setTheme}
        />
      </SettingsRow>
    </SettingsCard>
  );
});

/**
 * The palette chips and the custom-colour editor. Owns the deferred commit so
 * a colour drag re-renders the swatch alone, never the rest of Appearance.
 */
const ColorsCard = memo(function ColorsCard() {
  const {
    resolvedTheme,
    colors,
    setColors,
    darkColors,
    setDarkColors,
    useSeparateDarkColors,
    setUseSeparateDarkColors,
    resetColors,
    isCustomTheme,
  } = useTheme();

  const darkMode = resolvedTheme === "dark";
  // You edit the palette of the mode you are looking at.
  const editingDark = darkMode && useSeparateDarkColors;
  const palette = editingDark
    ? darkColors || DARK_DEFAULTS
    : isCustomTheme
      ? colors
      : LIGHT_DEFAULTS;
  const save = editingDark ? setDarkColors : setColors;

  // `save` and `resetColors` change identity whenever the theme provider
  // renders (on every commit); the stable callbacks below keep the memoized
  // chips from rebuilding on a palette change.
  const saveRef = useRef(save);
  const resetRef = useRef(resetColors);
  useEffect(() => {
    saveRef.current = save;
    resetRef.current = resetColors;
  });
  const applyPalette = useCallback((next) => {
    if (next) saveRef.current(next);
  }, []);
  const applyDefault = useCallback(() => {
    resetRef.current();
  }, []);
  const [deferredPalette, flushPalette] = useLivePalette(applyPalette);

  // Without separate dark colors, dark mode swaps background and text.
  const flip = darkMode && !useSeparateDarkColors;
  const dotsFor = useCallback(
    (c) => (flip ? [c.secondary, c.primary, c.accent] : [c.primary, c.secondary, c.accent]),
    [flip],
  );
  // The chips that do not depend on the palette are built once per mode, so a
  // palette change does not rebuild their dot arrays (and their memo holds).
  const presetDots = useMemo(
    () => PRESETS.map((preset) => dotsFor(preset.colors)),
    [dotsFor],
  );
  const defaultDots = useMemo(
    () => dotsFor(darkMode && !flip ? DARK_DEFAULTS : LIGHT_DEFAULTS),
    [dotsFor, darkMode, flip],
  );

  const matchesPreset = PRESETS.some((p) => sameColors(palette, p.colors));
  const readable = getContrastRatio(palette.primary, palette.secondary) >= 4.5;

  return (
    <SettingsCard
      icon={Palette}
      title="Colors"
      padding={false}
      index={1}
      keywords={["colour", "color", "palette", "theme", "appearance", "custom", "preset", "accent", "background", "text color"]}
    >
      <div className="flex flex-col gap-4 p-4">
        <div
          className="flex flex-wrap gap-2"
          role="group"
          aria-label="Color presets"
        >
          <PaletteChip
            label="Default"
            ariaLabel="Use the default colors"
            dots={defaultDots}
            selected={!isCustomTheme}
            onSelect={applyDefault}
          />
          {PRESETS.map((preset, i) => (
            <PaletteChip
              key={preset.label}
              label={preset.label}
              ariaLabel={`Apply ${preset.label} preset`}
              dots={presetDots[i]}
              colors={preset.colors}
              selected={isCustomTheme && sameColors(palette, preset.colors)}
              onSelect={applyPalette}
            />
          ))}
          <PaletteChip
            label="Custom"
            ariaLabel="Make your own colors"
            dots={dotsFor(palette)}
            colors={palette}
            selected={isCustomTheme && !matchesPreset}
            onSelect={applyPalette}
          />
        </div>

        <SlideCollapse show={isCustomTheme} axis="y" gap="1rem">
          <div className="space-y-3 rounded-large-element surface-primary p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm">
                {editingDark ? "Dark mode colors" : "Light mode colors"}
              </div>
              {!readable && (
                <Pill variant="warning">
                  Text is hard to read on this background
                </Pill>
              )}
            </div>
            <div className="grid grid-cols-3 gap-3">
              {/* A typed hex is one discrete change, so it applies at once:
                  the debounced save is for the colour picker's drag stream.
                  Deferring the hex field made the readability warning lag a
                  frame behind the value. */}
              <ColorSwatch
                label="Background"
                value={palette.primary}
                onChange={(v) => deferredPalette({ ...palette, primary: v })}
                onTextChange={(v) => save({ ...palette, primary: v })}
                onSettled={flushPalette}
              />
              <ColorSwatch
                label="Text"
                value={palette.secondary}
                onChange={(v) => deferredPalette({ ...palette, secondary: v })}
                onTextChange={(v) => save({ ...palette, secondary: v })}
                onSettled={flushPalette}
              />
              <ColorSwatch
                label="Accent"
                value={palette.accent}
                onChange={(v) => deferredPalette({ ...palette, accent: v })}
                onTextChange={(v) => save({ ...palette, accent: v })}
                onSettled={flushPalette}
              />
            </div>
          </div>
        </SlideCollapse>
      </div>

      <SlideCollapse show={isCustomTheme} axis="y" gap="0rem">
        <SettingsRow
          label="Dark mode colors"
          description={
            useSeparateDarkColors
              ? "Switch to dark mode above to choose its colors."
              : "Flipped swaps background and text."
          }
          hideDivider
          stack
          keywords={["dark", "night", "dark theme", "color", "colour", "flipped", "separate"]}
        >
          <SegmentedControl
            aria-label="Dark mode colors"
            options={[
              { value: "flipped", label: "Flipped" },
              { value: "separate", label: "Separate" },
            ]}
            value={useSeparateDarkColors ? "separate" : "flipped"}
            onChange={(v) => setUseSeparateDarkColors(v === "separate")}
          />
        </SettingsRow>
      </SlideCollapse>
    </SettingsCard>
  );
});

/** Time format. Its own subscriber: flipping it does not rebuild the palette. */
const TimeCard = memo(function TimeCard() {
  const { use12HourTime, setUse12HourTime } = useTheme();
  return (
    <SettingsCard
      icon={Clock}
      title="Time"
      padding={false}
      index={2}
      keywords={["clock", "12-hour", "24-hour", "time format", "am pm", "appearance"]}
    >
      <div className="px-4 py-4">
        <Toggle
          checked={Boolean(use12HourTime)}
          onChange={setUse12HourTime}
          label="12-hour time"
          description="Show times like 2:30 PM instead of 14:30."
          iconOn={Check}
          iconOff={Clock}
        />
      </div>
    </SettingsCard>
  );
});

/** Animations. Live and persistent; its own subscriber for the same reason. */
const AnimationsCard = memo(function AnimationsCard() {
  const motionEnabled = useMotionEnabled();
  return (
    <SettingsCard
      icon={Sparkles}
      title="Animations"
      padding={false}
      index={3}
      keywords={["motion", "animation", "movement", "reduce motion", "still", "appearance"]}
    >
      <div className="px-4 py-4">
        <Toggle
          checked={motionEnabled}
          onChange={setMotionEnabled}
          label="Animations"
          description="Move and fade when menus, pages, and panels change. Turn this off to keep Luna still."
          iconOn={Check}
          iconOff={Sparkles}
        />
      </div>
    </SettingsCard>
  );
});

/**
 * Vibration. Its own store subscription: flipping it must not rebuild the
 * palette and the theme controls (it used to re-render this whole category).
 */
const HapticsCard = memo(function HapticsCard() {
  const hapticsEnabled = useHapticsEnabled();
  return (
    <SettingsCard
      icon={Vibrate}
      title="Haptics"
      padding={false}
      index={4}
      keywords={["vibration", "vibrate", "buzz", "haptic", "touch feedback", "appearance"]}
    >
      <div className="px-4 py-4">
        <Toggle
          checked={hapticsEnabled}
          onChange={setHapticsEnabled}
          label="Vibration feedback"
          description="Feel a short buzz when you press buttons and flip switches. Only works on phones and other devices that can vibrate."
          iconOn={Check}
          iconOff={Vibrate}
        />
      </div>
    </SettingsCard>
  );
});

/** The Home tips preference. Its own subscriber, for the same reason. */
const TipsCard = memo(function TipsCard() {
  const tips = useTipState();
  return (
    <SettingsCard
      icon={Lightbulb}
      title="Tips"
      padding={false}
      index={5}
      keywords={["hints", "home tips", "show tips", "hidden tips", "appearance"]}
    >
      <div className="px-4 py-4 space-y-4">
        <Toggle
          checked={tips.enabled}
          onChange={setTipsEnabled}
          label="Show tips on Home"
          description="Now and then, a short tip about using Luna appears at the top of Home."
          iconOn={Check}
          iconOff={Lightbulb}
        />
        {tips.dismissed.length > 0 ? (
          <Button
            variant="primary"
            surface="secondary"
            size="sm"
            onClick={restoreDismissedTips}
          >
            <RotateCcw size={ICON_SIZE.sm} />
            <span>Show hidden tips again</span>
          </Button>
        ) : null}
      </div>
    </SettingsCard>
  );
});

export default function AppearanceCategory() {
  return (
    <div className="space-y-4" data-slot="appearance-category">
      <ThemeCard />
      <ColorsCard />
      <TimeCard />
      <AnimationsCard />
      <HapticsCard />
      <TipsCard />
    </div>
  );
}
