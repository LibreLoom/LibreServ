/* eslint-disable react-refresh/only-export-components -- exports formatVideoTime helper used by tests */
import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
  Check,
  FastForward,
  Gauge,
  Maximize2,
  Minimize2,
  Pause,
  PictureInPicture2,
  Play,
  Rewind,
  RotateCcw,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { ActionTooltipGroup, Tooltip } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { M3_EXIT } from "@libreloom/ui/motion/index.js";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
const FULLSCREEN_HIDE_DELAY_MS = 2500;
const VOLUME_STORAGE_KEY = "luna-video-audio";

/**
 * Format seconds as `m:ss` (or `h:mm:ss` for videos an hour or longer).
 * @param {number} seconds
 * @returns {string}
 */
export function formatVideoTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const ss = String(secs).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${ss}`;
  }
  return `${mins}:${ss}`;
}

/** @returns {{ volume: number, muted: boolean }} */
function readAudioPrefs() {
  try {
    const raw = window.sessionStorage?.getItem(VOLUME_STORAGE_KEY);
    if (!raw) return { volume: 1, muted: false };
    const parsed = JSON.parse(raw);
    const volume = typeof parsed?.volume === "number" && Number.isFinite(parsed.volume)
      ? Math.max(0, Math.min(1, parsed.volume))
      : 1;
    const muted = Boolean(parsed?.muted);
    return { volume, muted };
  } catch {
    return { volume: 1, muted: false };
  }
}

/** @param {number} volume @param {boolean} muted */
function saveAudioPrefs(volume, muted) {
  try {
    window.sessionStorage?.setItem(VOLUME_STORAGE_KEY, JSON.stringify({ volume, muted }));
  } catch {
    // Private browsing or blocked storage — keep going in memory.
  }
}

/**
 * Tooltips portal to `document.body`, which sits behind the browser's top layer
 * when the video container is in fullscreen. Skip the portal in fullscreen so
 * tooltips never appear behind the video.
 *
 * @param {{ content: string, disabled?: boolean, children: import("react").ReactNode }} props
 */
function ControlTooltip({ content, disabled = false, children }) {
  if (disabled) return <>{children}</>;
  return (
    <Tooltip content={content} popupClassName="z-[100]">
      {children}
    </Tooltip>
  );
}

ControlTooltip.propTypes = {
  content: PropTypes.string.isRequired,
  disabled: PropTypes.bool,
  children: PropTypes.node.isRequired,
};

/**
 * Luna-styled video player for Photos and Files. Replaces browser-native video
 * controls with Simplex Mono surfaces, tactile scrubber and volume sliders,
 * playback speed menu, picture-in-picture, and fullscreen controls.
 *
 * @param {{
 *   src: string,
 *   name?: string,
 *   autoPlay?: boolean,
 *   preload?: "auto" | "metadata" | "none",
 *   interactive?: boolean,
 *   ready?: boolean,
 *   mediaStyle?: import("react").CSSProperties,
 *   mediaClassName?: string,
 *   videoRef?: (el: HTMLVideoElement | null) => void,
 *   onReady?: () => void,
 *   onError?: () => void,
 * }} props
 */
export default function VideoPlayer({
  src,
  name = "",
  autoPlay = true,
  preload = "auto",
  interactive = true,
  ready = true,
  mediaStyle,
  mediaClassName = "",
  videoRef,
  onReady,
  onError,
}) {
  const containerRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const internalVideoRef = useRef(/** @type {HTMLVideoElement | null} */ (null));
  const speedWrapRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const scrubberRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const volumeRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const hideTimerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));
  const prevAutoPlayRef = useRef(autoPlay);

  const [initialAudio] = useState(readAudioPrefs);
  const lastVolumeRef = useRef(initialAudio.volume > 0 ? initialAudio.volume : 1);

  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(initialAudio.volume);
  const [muted, setMuted] = useState(initialAudio.muted);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [scrubTime, setScrubTime] = useState(/** @type {number | null} */ (null));
  const [hoverFraction, setHoverFraction] = useState(/** @type {number | null} */ (null));
  const [fullscreenChromeAwake, setFullscreenChromeAwake] = useState(true);

  const { present: speedPresent, state: speedState } = usePresence(speedOpen, {
    exit: M3_EXIT.menu,
  });

  const bindVideoRef = useCallback(
    (/** @type {HTMLVideoElement | null} */ el) => {
      internalVideoRef.current = el;
      if (el) {
        el.volume = initialAudio.volume;
        el.muted = initialAudio.muted;
      }
      videoRef?.(el);
    },
    [videoRef, initialAudio.volume, initialAudio.muted],
  );

  // Sync autoplay when a carousel pane moves into or out of center.
  useEffect(() => {
    const el = internalVideoRef.current;
    const prev = prevAutoPlayRef.current;
    prevAutoPlayRef.current = autoPlay;
    if (!el) return;
    if (!autoPlay) {
      if (!el.paused) el.pause();
    } else if (!prev && el.paused && !el.ended) {
      el.play()?.catch(() => {});
    }
  }, [autoPlay]);

  // Close the speed menu on outside click or Escape.
  useEffect(() => {
    if (!speedOpen) return undefined;
    function onPointerDown(/** @type {PointerEvent} */ event) {
      if (event.target instanceof Node && speedWrapRef.current?.contains(event.target)) return;
      setSpeedOpen(false);
    }
    function onKeyDown(/** @type {KeyboardEvent} */ event) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSpeedOpen(false);
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [speedOpen]);

  // Track browser fullscreen state for this player container.
  useEffect(() => {
    function onFullscreenChange() {
      const container = containerRef.current;
      const video = internalVideoRef.current;
      const active =
        document.fullscreenElement === container ||
        document.fullscreenElement === video;
      setIsFullscreen(active);
      if (active) setFullscreenChromeAwake(true);
    }
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  // Track Picture-in-Picture state.
  useEffect(() => {
    const video = internalVideoRef.current;
    if (!video) return undefined;
    const onEnter = () => setIsPip(true);
    const onLeave = () => setIsPip(false);
    video.addEventListener("enterpictureinpicture", onEnter);
    video.addEventListener("leavepictureinpicture", onLeave);
    return () => {
      video.removeEventListener("enterpictureinpicture", onEnter);
      video.removeEventListener("leavepictureinpicture", onLeave);
    };
  }, [src]);

  // Auto-hide fullscreen controls during uninterrupted playback.
  const wakeFullscreenChrome = useCallback(() => {
    setFullscreenChromeAwake(true);
    if (hideTimerRef.current !== null) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null;
      setFullscreenChromeAwake(false);
    }, FULLSCREEN_HIDE_DELAY_MS);
  }, []);

  useEffect(() => {
    if (!isFullscreen || !playing || speedOpen || scrubTime !== null) {
      if (hideTimerRef.current !== null) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      return undefined;
    }
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null;
      setFullscreenChromeAwake(false);
    }, FULLSCREEN_HIDE_DELAY_MS);
    return () => {
      if (hideTimerRef.current !== null) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };
  }, [isFullscreen, playing, speedOpen, scrubTime]);

  useEffect(() => () => {
    if (hideTimerRef.current !== null) clearTimeout(hideTimerRef.current);
  }, []);

  const readBuffered = useCallback((/** @type {HTMLVideoElement} */ el) => {
    const ranges = el.buffered;
    if (!ranges || ranges.length === 0) {
      setBufferedEnd(0);
      return;
    }
    const now = el.currentTime;
    for (let i = 0; i < ranges.length; i += 1) {
      if (ranges.start(i) <= now && ranges.end(i) >= now) {
        setBufferedEnd(ranges.end(i));
        return;
      }
    }
    setBufferedEnd(ranges.end(ranges.length - 1));
  }, []);

  const togglePlay = useCallback(() => {
    const el = internalVideoRef.current;
    if (!el) return;
    if (el.paused || el.ended) {
      if (el.ended) el.currentTime = 0;
      el.play()?.catch(() => {});
    } else {
      el.pause();
    }
  }, []);

  const seekTo = useCallback((/** @type {number} */ seconds) => {
    const el = internalVideoRef.current;
    if (!el) return;
    const max = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : seconds;
    const clamped = Math.max(0, Math.min(max, seconds));
    el.currentTime = clamped;
    setCurrentTime(clamped);
    if (clamped < max) setEnded(false);
  }, []);

  const seekBy = useCallback(
    (/** @type {number} */ delta) => {
      const el = internalVideoRef.current;
      if (!el) return;
      seekTo(el.currentTime + delta);
    },
    [seekTo],
  );

  const applyVolume = useCallback((/** @type {number} */ nextVol) => {
    const el = internalVideoRef.current;
    const clamped = Math.max(0, Math.min(1, nextVol));
    if (clamped > 0) lastVolumeRef.current = clamped;
    const nextMuted = clamped === 0;
    if (el) {
      el.volume = clamped;
      el.muted = nextMuted;
    }
    setVolume(clamped);
    setMuted(nextMuted);
    saveAudioPrefs(clamped, nextMuted);
  }, []);

  const toggleMute = useCallback(() => {
    const el = internalVideoRef.current;
    const currentlyMuted = el ? el.muted || el.volume === 0 : muted || volume === 0;
    if (currentlyMuted) {
      const restored = lastVolumeRef.current > 0 ? lastVolumeRef.current : 1;
      if (el) {
        el.muted = false;
        el.volume = restored;
      }
      setMuted(false);
      setVolume(restored);
      saveAudioPrefs(restored, false);
    } else {
      if (el) {
        if (el.volume > 0) lastVolumeRef.current = el.volume;
        el.muted = true;
      }
      setMuted(true);
      saveAudioPrefs(volume, true);
    }
  }, [muted, volume]);

  const applyRate = useCallback((/** @type {number} */ rate) => {
    const el = internalVideoRef.current;
    if (el) el.playbackRate = rate;
    setPlaybackRate(rate);
    setSpeedOpen(false);
  }, []);

  const togglePip = useCallback(() => {
    const el = internalVideoRef.current;
    if (!el) return;
    if (document.pictureInPictureElement === el) {
      document.exitPictureInPicture?.().catch(() => {});
    } else if (typeof el.requestPictureInPicture === "function") {
      el.requestPictureInPicture().catch(() => {});
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    const container = containerRef.current;
    const video = internalVideoRef.current;
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
      return;
    }
    if (container && typeof container.requestFullscreen === "function") {
      container.requestFullscreen().catch(() => {});
      return;
    }
    const webkitVideo = /** @type {HTMLVideoElement & { webkitEnterFullscreen?: () => void }} */ (video);
    if (webkitVideo && typeof webkitVideo.webkitEnterFullscreen === "function") {
      webkitVideo.webkitEnterFullscreen();
    }
  }, []);

  // Fraction from a pointer event along a horizontal track element.
  function fractionForEvent(/** @type {import("react").PointerEvent} */ event, /** @type {HTMLElement | null} */ el) {
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0)) return 0;
    return Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  }

  function onScrubPointerDown(/** @type {import("react").PointerEvent<HTMLDivElement>} */ event) {
    event.stopPropagation();
    if (event.button !== 0 || !(duration > 0)) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const frac = fractionForEvent(event, scrubberRef.current);
    const next = frac * duration;
    haptic("selection");
    setScrubTime(next);
    setHoverFraction(frac);
    seekTo(next);
  }

  function onScrubPointerMove(/** @type {import("react").PointerEvent<HTMLDivElement>} */ event) {
    const frac = fractionForEvent(event, scrubberRef.current);
    setHoverFraction(frac);
    if (scrubTime === null || !(duration > 0)) return;
    event.stopPropagation();
    const next = frac * duration;
    setScrubTime(next);
    seekTo(next);
  }

  function onScrubPointerUp(/** @type {import("react").PointerEvent<HTMLDivElement>} */ event) {
    if (scrubTime === null) return;
    event.stopPropagation();
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    haptic("light");
    setScrubTime(null);
  }

  function onScrubKeyDown(/** @type {import("react").KeyboardEvent<HTMLDivElement>} */ event) {
    if (!(duration > 0)) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      haptic("selection");
      seekBy(-5);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      haptic("selection");
      seekBy(5);
    } else if (event.key === "PageDown") {
      event.preventDefault();
      event.stopPropagation();
      haptic("selection");
      seekBy(-15);
    } else if (event.key === "PageUp") {
      event.preventDefault();
      event.stopPropagation();
      haptic("selection");
      seekBy(15);
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      haptic("selection");
      seekTo(0);
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      haptic("selection");
      seekTo(duration);
    }
  }

  const volumeDraggingRef = useRef(false);

  function onVolumePointerDown(/** @type {import("react").PointerEvent<HTMLDivElement>} */ event) {
    event.stopPropagation();
    if (event.button !== 0) return;
    volumeDraggingRef.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    haptic("selection");
    applyVolume(fractionForEvent(event, volumeRef.current));
  }

  function onVolumePointerMove(/** @type {import("react").PointerEvent<HTMLDivElement>} */ event) {
    if (!volumeDraggingRef.current) return;
    event.stopPropagation();
    applyVolume(fractionForEvent(event, volumeRef.current));
  }

  function onVolumePointerUp(/** @type {import("react").PointerEvent<HTMLDivElement>} */ event) {
    if (!volumeDraggingRef.current) return;
    event.stopPropagation();
    volumeDraggingRef.current = false;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    haptic("light");
  }

  function onVolumeKeyDown(/** @type {import("react").KeyboardEvent<HTMLDivElement>} */ event) {
    const current = muted ? 0 : volume;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      haptic("selection");
      applyVolume(current - 0.1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      haptic("selection");
      applyVolume(current + 0.1);
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      applyVolume(0);
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      applyVolume(1);
    }
  }

  const displayedTime = scrubTime ?? currentTime;
  const playedPct = duration > 0 ? Math.max(0, Math.min(100, (displayedTime / duration) * 100)) : 0;
  const bufferedPct = duration > 0 ? Math.max(0, Math.min(100, (bufferedEnd / duration) * 100)) : 0;
  const previewFraction = scrubTime !== null && duration > 0 ? scrubTime / duration : hoverFraction;
  const previewTime = previewFraction !== null && duration > 0 ? previewFraction * duration : null;
  const effectiveMuted = muted || volume === 0;
  const effectiveVolume = effectiveMuted ? 0 : volume;
  const controlsVisible = !isFullscreen || !playing || speedOpen || scrubTime !== null || fullscreenChromeAwake;

  const canPip =
    typeof document !== "undefined" &&
    Boolean(document.pictureInPictureEnabled) &&
    typeof HTMLVideoElement !== "undefined" &&
    typeof HTMLVideoElement.prototype.requestPictureInPicture === "function";

  const canFullscreen =
    typeof document !== "undefined" &&
    (document.fullscreenEnabled !== false ||
      (typeof HTMLVideoElement !== "undefined" &&
        "webkitEnterFullscreen" in HTMLVideoElement.prototype));

  const playLabel = ended ? "Replay" : playing ? "Pause" : "Play";

  return (
    <div
      ref={containerRef}
      data-slot="video-player"
      data-fullscreen={isFullscreen ? "true" : "false"}
      onPointerMove={isFullscreen ? wakeFullscreenChrome : undefined}
      onPointerDown={isFullscreen ? wakeFullscreenChrome : undefined}
      onKeyDown={isFullscreen ? wakeFullscreenChrome : undefined}
      className={cn(
        "absolute inset-0 flex h-full w-full flex-col items-center justify-center",
        isFullscreen ? "surface-primary" : "gap-3",
        isFullscreen && !controlsVisible && "cursor-none",
      )}
    >
      <div className="relative flex min-h-0 w-full flex-1 items-center justify-center">
        <video
          key={src}
          ref={bindVideoRef}
          autoPlay={autoPlay}
          playsInline
          preload={preload}
          src={src}
          aria-label={name || "Video"}
          data-slot="lightbox-media"
          className={cn(
            "cursor-pointer",
            isFullscreen
              ? "h-full w-full object-contain"
              : "max-h-full max-w-full rounded-large-element",
            mediaClassName,
          )}
          style={mediaStyle}
          onClick={(e) => {
            e.stopPropagation();
            if (!interactive) return;
            haptic("light");
            togglePlay();
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (!interactive || !canFullscreen) return;
            haptic("light");
            toggleFullscreen();
          }}
          onLoadedMetadata={(e) => {
            const el = e.currentTarget;
            setDuration(Number.isFinite(el.duration) ? el.duration : 0);
            setCurrentTime(el.currentTime || 0);
            setVolume(el.volume);
            setMuted(el.muted);
            setPlaybackRate(el.playbackRate || 1);
            readBuffered(el);
          }}
          onLoadedData={(e) => {
            const el = e.currentTarget;
            if (Number.isFinite(el.duration)) setDuration(el.duration);
            readBuffered(el);
          }}
          onDurationChange={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d)) setDuration(d);
          }}
          onTimeUpdate={(e) => {
            setCurrentTime(e.currentTarget.currentTime);
            readBuffered(e.currentTarget);
          }}
          onProgress={(e) => readBuffered(e.currentTarget)}
          onPlay={() => {
            setPlaying(true);
            setEnded(false);
            setBuffering(false);
          }}
          onPlaying={() => {
            setPlaying(true);
            setEnded(false);
            setBuffering(false);
          }}
          onPause={() => {
            setPlaying(false);
            setBuffering(false);
          }}
          onEnded={() => {
            setPlaying(false);
            setEnded(true);
            setBuffering(false);
          }}
          onWaiting={() => setBuffering(true)}
          onCanPlay={() => {
            setBuffering(false);
            onReady?.();
          }}
          onVolumeChange={(e) => {
            const nextVol = e.currentTarget.volume;
            const nextMuted = e.currentTarget.muted;
            if (nextVol > 0) lastVolumeRef.current = nextVol;
            setVolume(nextVol);
            setMuted(nextMuted);
            saveAudioPrefs(nextVol, nextMuted);
          }}
          onRateChange={(e) => setPlaybackRate(e.currentTarget.playbackRate)}
          onError={() => onError?.()}
        />

        {ready && interactive && !playing && !buffering && scrubTime === null ? (
          <button
            type="button"
            data-slot="video-center-play"
            aria-label={ended ? "Replay video" : "Play video"}
            onClick={(e) => {
              e.stopPropagation();
              if (e.detail > 0) e.currentTarget.blur();
              haptic("medium");
              togglePlay();
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="m-fade m-press absolute z-10 flex h-14 w-14 items-center justify-center rounded-pill surface-secondary ring-2 ring-primary cursor-pointer no-focus-outline focus-visible:ring-2 focus-visible:ring-accent"
          >
            {ended ? (
              <RotateCcw size={ICON_SIZE.xxl} aria-hidden="true" />
            ) : (
              <Play size={ICON_SIZE.xxl} fill="currentColor" className="translate-x-0.5" aria-hidden="true" />
            )}
          </button>
        ) : null}

        {ready && interactive && buffering ? (
          <div
            role="status"
            data-slot="video-buffering"
            className="m-fade pointer-events-none absolute z-10 flex items-center gap-2 rounded-pill surface-secondary px-4 py-2 ring-2 ring-primary"
          >
            <Spinner size="sm" decorative />
            <span className="font-mono text-xs">Loading</span>
          </div>
        ) : null}
      </div>

      {ready && interactive ? (
        <div
          data-slot="video-controls"
          data-video-controls=""
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className={cn(
            isFullscreen
              ? "m-fade absolute inset-x-4 bottom-6 z-20 mx-auto max-w-2xl"
              : "m-late shrink-0 w-full max-w-2xl px-2",
            isFullscreen && !controlsVisible && "pointer-events-none opacity-0",
          )}
        >
          <div
            className={cn(
              "rounded-large-element surface-secondary px-3.5 py-2.5 sm:px-4",
              isFullscreen && "ring-2 ring-primary",
            )}
          >
            <div
              ref={scrubberRef}
              role="slider"
              tabIndex={0}
              data-slot="video-scrubber"
              aria-label="Seek video"
              aria-valuemin={0}
              aria-valuemax={Math.round(duration)}
              aria-valuenow={Math.round(displayedTime)}
              aria-valuetext={`${formatVideoTime(displayedTime)} of ${formatVideoTime(duration)}`}
              onPointerDown={onScrubPointerDown}
              onPointerMove={onScrubPointerMove}
              onPointerUp={onScrubPointerUp}
              onPointerCancel={onScrubPointerUp}
              onPointerLeave={() => {
                if (scrubTime === null) setHoverFraction(null);
              }}
              onKeyDown={onScrubKeyDown}
              className="group relative flex items-center py-2 cursor-pointer touch-none select-none outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent focus-visible:rounded-pill"
            >
              {previewTime !== null && previewFraction !== null ? (
                <span
                  aria-hidden="true"
                  data-slot="video-scrub-preview"
                  style={{ left: `clamp(24px, ${previewFraction * 100}%, calc(100% - 24px))` }}
                  className="pointer-events-none absolute bottom-full mb-1.5 -translate-x-1/2 rounded-pill surface-primary px-2 py-0.5 font-mono text-xs tabular-nums ring-2 ring-secondary"
                >
                  {formatVideoTime(previewTime)}
                </span>
              ) : null}
              <div className="relative h-1.5 w-full rounded-pill bg-primary/20">
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-0 rounded-pill bg-primary/35"
                  style={{ width: `${bufferedPct}%` }}
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-0 rounded-pill surface-primary"
                  style={{ width: `${playedPct}%` }}
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-pill surface-primary ring-2 ring-secondary",
                    scrubTime !== null ? "h-4 w-4" : "h-3.5 w-3.5",
                  )}
                  style={{ left: `${playedPct}%` }}
                />
              </div>
            </div>

            <ActionTooltipGroup className="mt-1 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1 sm:gap-1.5">
                <ControlTooltip content={playLabel} disabled={isFullscreen}>
                  <Button
                    variant="primary"
                    surface="secondary"
                    size="icon"
                    smoothResize={false}
                    aria-label={playLabel}
                    onClick={(e) => {
                      if (e.detail > 0) e.currentTarget.blur();
                      togglePlay();
                    }}
                  >
                    {ended ? (
                      <RotateCcw size={ICON_SIZE.md} aria-hidden="true" />
                    ) : playing ? (
                      <Pause size={ICON_SIZE.md} fill="currentColor" aria-hidden="true" />
                    ) : (
                      <Play size={ICON_SIZE.md} fill="currentColor" aria-hidden="true" />
                    )}
                  </Button>
                </ControlTooltip>

                <ControlTooltip content="Back 10 seconds" disabled={isFullscreen}>
                  <Button
                    variant="ghost"
                    surface="secondary"
                    size="iconSm"
                    smoothResize={false}
                    className="hidden sm:inline-flex"
                    aria-label="Back 10 seconds"
                    onClick={(e) => {
                      if (e.detail > 0) e.currentTarget.blur();
                      seekBy(-10);
                    }}
                  >
                    <Rewind size={ICON_SIZE.md} aria-hidden="true" />
                  </Button>
                </ControlTooltip>

                <ControlTooltip content="Forward 10 seconds" disabled={isFullscreen}>
                  <Button
                    variant="ghost"
                    surface="secondary"
                    size="iconSm"
                    smoothResize={false}
                    className="hidden sm:inline-flex"
                    aria-label="Forward 10 seconds"
                    onClick={(e) => {
                      if (e.detail > 0) e.currentTarget.blur();
                      seekBy(10);
                    }}
                  >
                    <FastForward size={ICON_SIZE.md} aria-hidden="true" />
                  </Button>
                </ControlTooltip>

                <span
                  data-slot="video-time"
                  className="ml-1 whitespace-nowrap font-mono text-xs tabular-nums select-none"
                >
                  {formatVideoTime(displayedTime)} / {formatVideoTime(duration)}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <ControlTooltip content={effectiveMuted ? "Unmute" : "Mute"} disabled={isFullscreen}>
                  <Button
                    variant="ghost"
                    surface="secondary"
                    size="iconSm"
                    smoothResize={false}
                    aria-label={effectiveMuted ? "Unmute" : "Mute"}
                    aria-pressed={effectiveMuted}
                    onClick={(e) => {
                      if (e.detail > 0) e.currentTarget.blur();
                      toggleMute();
                    }}
                  >
                    {effectiveMuted ? (
                      <VolumeX size={ICON_SIZE.md} aria-hidden="true" />
                    ) : effectiveVolume < 0.5 ? (
                      <Volume1 size={ICON_SIZE.md} aria-hidden="true" />
                    ) : (
                      <Volume2 size={ICON_SIZE.md} aria-hidden="true" />
                    )}
                  </Button>
                </ControlTooltip>

                <div
                  ref={volumeRef}
                  role="slider"
                  tabIndex={0}
                  data-slot="video-volume"
                  aria-label="Volume"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(effectiveVolume * 100)}
                  aria-valuetext={`${Math.round(effectiveVolume * 100)}%`}
                  onPointerDown={onVolumePointerDown}
                  onPointerMove={onVolumePointerMove}
                  onPointerUp={onVolumePointerUp}
                  onPointerCancel={onVolumePointerUp}
                  onKeyDown={onVolumeKeyDown}
                  className="hidden sm:flex w-16 items-center px-1 py-2 cursor-pointer touch-none select-none outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent focus-visible:rounded-pill"
                >
                  <div className="relative h-1.5 w-full rounded-pill bg-primary/20">
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-y-0 left-0 rounded-pill surface-primary"
                      style={{ width: `${effectiveVolume * 100}%` }}
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-pill surface-primary ring-2 ring-secondary"
                      style={{ left: `${effectiveVolume * 100}%` }}
                    />
                  </div>
                </div>

                <div ref={speedWrapRef} className="relative inline-flex">
                  <ControlTooltip content="Playback speed" disabled={isFullscreen || speedOpen}>
                    <Button
                      variant="ghost"
                      surface="secondary"
                      size="sm"
                      smoothResize={false}
                      className="gap-1 px-2 font-mono font-normal text-xs tabular-nums"
                      aria-label={`Playback speed ${playbackRate}x`}
                      aria-haspopup="menu"
                      aria-expanded={speedOpen}
                      onClick={(e) => {
                        if (e.detail > 0) e.currentTarget.blur();
                        setSpeedOpen((v) => !v);
                      }}
                    >
                      <Gauge size={ICON_SIZE.sm} aria-hidden="true" />
                      {playbackRate}x
                    </Button>
                  </ControlTooltip>

                  {speedPresent ? (
                    <div
                      data-slot="video-speed-menu"
                      data-state={speedState}
                      inert={speedState === "closed" || undefined}
                      style={/** @type {any} */ ({ "--m-origin": "bottom right" })}
                      className="m-menu absolute right-0 bottom-full z-30 mb-2"
                    >
                      <ul
                        role="menu"
                        aria-label="Playback speed"
                        className="min-w-[6.5rem] overflow-hidden rounded-large-element surface-secondary py-0 font-mono ring-2 ring-inset ring-accent"
                      >
                        {PLAYBACK_RATES.map((rate) => {
                          const selected = rate === playbackRate;
                          return (
                            <li key={rate} role="none">
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                data-no-press-scale
                                onClick={() => {
                                  haptic("selection");
                                  applyRate(rate);
                                }}
                                className={cn(
                                  "m-state m-press-row flex w-full items-center justify-between gap-2 px-3.5 py-2 text-xs tabular-nums cursor-pointer",
                                  selected ? "surface-primary" : "hover:bg-primary/10",
                                )}
                              >
                                <span>{rate}x</span>
                                {selected ? <Check size={ICON_SIZE.xs} aria-hidden="true" /> : null}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}
                </div>

                {canPip ? (
                  <ControlTooltip
                    content={isPip ? "Exit picture-in-picture" : "Picture-in-picture"}
                    disabled={isFullscreen}
                  >
                    <Button
                      variant="ghost"
                      surface="secondary"
                      size="iconSm"
                      smoothResize={false}
                      aria-label={isPip ? "Exit picture-in-picture" : "Picture-in-picture"}
                      aria-pressed={isPip}
                      onClick={(e) => {
                        if (e.detail > 0) e.currentTarget.blur();
                        togglePip();
                      }}
                    >
                      <PictureInPicture2 size={ICON_SIZE.md} aria-hidden="true" />
                    </Button>
                  </ControlTooltip>
                ) : null}

                {canFullscreen ? (
                  <ControlTooltip
                    content={isFullscreen ? "Exit full screen" : "Full screen"}
                    disabled={isFullscreen}
                  >
                    <Button
                      variant="ghost"
                      surface="secondary"
                      size="iconSm"
                      smoothResize={false}
                      aria-label={isFullscreen ? "Exit full screen" : "Full screen"}
                      aria-pressed={isFullscreen}
                      onClick={(e) => {
                        if (e.detail > 0) e.currentTarget.blur();
                        toggleFullscreen();
                      }}
                    >
                      {isFullscreen ? (
                        <Minimize2 size={ICON_SIZE.md} aria-hidden="true" />
                      ) : (
                        <Maximize2 size={ICON_SIZE.md} aria-hidden="true" />
                      )}
                    </Button>
                  </ControlTooltip>
                ) : null}
              </div>
            </ActionTooltipGroup>
          </div>
        </div>
      ) : null}
    </div>
  );
}

VideoPlayer.propTypes = {
  src: PropTypes.string.isRequired,
  name: PropTypes.string,
  autoPlay: PropTypes.bool,
  preload: PropTypes.oneOf(["auto", "metadata", "none"]),
  interactive: PropTypes.bool,
  ready: PropTypes.bool,
  mediaStyle: PropTypes.object,
  mediaClassName: PropTypes.string,
  videoRef: PropTypes.func,
  onReady: PropTypes.func,
  onError: PropTypes.func,
};
