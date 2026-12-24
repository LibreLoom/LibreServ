import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import VideoPlayer, { formatVideoTime } from "./VideoPlayer.jsx";

function mockMediaElement(video, { duration = 120, paused = true, volume = 1, muted = false } = {}) {
  let isPaused = paused;
  let curTime = 0;
  let vol = volume;
  let isMuted = muted;
  let rate = 1;

  Object.defineProperty(video, "duration", { configurable: true, get: () => duration });
  Object.defineProperty(video, "paused", { configurable: true, get: () => isPaused });
  Object.defineProperty(video, "ended", { configurable: true, get: () => duration > 0 && curTime >= duration });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => curTime,
    set: (v) => {
      curTime = v;
    },
  });
  Object.defineProperty(video, "volume", {
    configurable: true,
    get: () => vol,
    set: (v) => {
      vol = v;
    },
  });
  Object.defineProperty(video, "muted", {
    configurable: true,
    get: () => isMuted,
    set: (v) => {
      isMuted = Boolean(v);
    },
  });
  Object.defineProperty(video, "playbackRate", {
    configurable: true,
    get: () => rate,
    set: (v) => {
      rate = v;
    },
  });

  video.play = vi.fn(() => {
    isPaused = false;
    fireEvent.play(video);
    return Promise.resolve();
  });
  video.pause = vi.fn(() => {
    isPaused = true;
    fireEvent.pause(video);
  });

  return {
    setEnded() {
      curTime = duration;
      isPaused = true;
      fireEvent.ended(video);
    },
  };
}

function renderPlayer(props = {}) {
  // Wrap in surface-primary so shared/ui/test/contrast.js validates every surface
  // and button against the real lightbox backdrop.
  return render(
    <div className="relative h-96 w-full surface-primary">
      <VideoPlayer src="/api/v1/content/clip.mp4" name="clip.mp4" {...props} />
    </div>,
  );
}

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("formatVideoTime", () => {
  it("formats seconds, minutes, hours, and invalid values cleanly", () => {
    expect(formatVideoTime(0)).toBe("0:00");
    expect(formatVideoTime(5)).toBe("0:05");
    expect(formatVideoTime(75)).toBe("1:15");
    expect(formatVideoTime(3661)).toBe("1:01:01");
    expect(formatVideoTime(-10)).toBe("0:00");
    expect(formatVideoTime(Number.NaN)).toBe("0:00");
  });
});

describe("VideoPlayer", () => {
  it("renders Luna controls without native browser video controls", () => {
    const { container } = renderPlayer();
    const video = /** @type {HTMLVideoElement} */ (container.querySelector("video"));

    expect(video).toBeInTheDocument();
    expect(video).not.toHaveAttribute("controls");
    expect(video).toHaveAttribute("data-slot", "lightbox-media");
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Seek video" })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Volume" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mute" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Playback speed 1x" })).toBeInTheDocument();
  });

  it("toggles playback via the play button, center overlay, and video surface", () => {
    const { container } = renderPlayer();
    const video = /** @type {HTMLVideoElement} */ (container.querySelector("video"));
    const media = mockMediaElement(video, { duration: 90, paused: true });
    fireEvent.loadedMetadata(video);

    // Center play button starts playback and disappears once playing.
    fireEvent.click(screen.getByRole("button", { name: "Play video" }));
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Play video" })).not.toBeInTheDocument();

    // Clicking the video surface pauses playback.
    fireEvent.click(video);
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();

    // Ended state offers Replay and restarts from 0.
    media.setEnded();
    fireEvent.click(screen.getByRole("button", { name: "Replay" }));
    expect(video.currentTime).toBe(0);
    expect(video.play).toHaveBeenCalledTimes(2);
  });

  it("seeks with skip buttons and scrubber keyboard arrows without leaking arrow events", () => {
    const onParentKeyDown = vi.fn();
    const { container } = render(
      <div className="relative h-96 w-full surface-primary" onKeyDown={onParentKeyDown}>
        <VideoPlayer src="/api/v1/content/clip.mp4" name="clip.mp4" />
      </div>,
    );
    const video = /** @type {HTMLVideoElement} */ (container.querySelector("video"));
    mockMediaElement(video, { duration: 100 });
    fireEvent.loadedMetadata(video);

    fireEvent.click(screen.getByRole("button", { name: "Forward 10 seconds" }));
    expect(video.currentTime).toBe(10);

    fireEvent.click(screen.getByRole("button", { name: "Back 10 seconds" }));
    expect(video.currentTime).toBe(0);

    const scrubber = screen.getByRole("slider", { name: "Seek video" });
    fireEvent.keyDown(scrubber, { key: "ArrowRight" });
    expect(video.currentTime).toBe(5);
    expect(onParentKeyDown).not.toHaveBeenCalled();

    fireEvent.keyDown(scrubber, { key: "End" });
    expect(video.currentTime).toBe(100);
    fireEvent.keyDown(scrubber, { key: "Home" });
    expect(video.currentTime).toBe(0);
  });

  it("mutes, restores previous volume, and adjusts volume with keyboard", () => {
    const { container } = renderPlayer();
    const video = /** @type {HTMLVideoElement} */ (container.querySelector("video"));
    mockMediaElement(video, { duration: 60, volume: 0.8, muted: false });
    fireEvent.loadedMetadata(video);

    const volumeSlider = screen.getByRole("slider", { name: "Volume" });
    fireEvent.keyDown(volumeSlider, { key: "ArrowLeft" });
    expect(video.volume).toBeCloseTo(0.7, 2);

    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
    expect(video.muted).toBe(true);
    expect(screen.getByRole("button", { name: "Unmute" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Unmute" }));
    expect(video.muted).toBe(false);
    expect(video.volume).toBeCloseTo(0.7, 2);
  });

  it("opens the playback speed menu and updates playbackRate", () => {
    const { container } = renderPlayer();
    const video = /** @type {HTMLVideoElement} */ (container.querySelector("video"));
    mockMediaElement(video, { duration: 60 });
    fireEvent.loadedMetadata(video);

    fireEvent.click(screen.getByRole("button", { name: "Playback speed 1x" }));
    const fast = screen.getByRole("menuitemradio", { name: "1.5x" });
    fireEvent.click(fast);

    expect(video.playbackRate).toBe(1.5);
    expect(screen.getByRole("button", { name: "Playback speed 1.5x" })).toBeInTheDocument();
  });

  it("shows buffering status on waiting and clears it on playing", () => {
    const { container } = renderPlayer();
    const video = /** @type {HTMLVideoElement} */ (container.querySelector("video"));
    mockMediaElement(video, { duration: 60 });
    fireEvent.loadedMetadata(video);

    fireEvent.waiting(video);
    expect(screen.getByRole("status")).toHaveTextContent("Loading");

    fireEvent.playing(video);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("pauses when autoPlay turns off (carousel swipe away)", () => {
    const { container, rerender } = render(
      <div className="relative h-96 w-full surface-primary">
        <VideoPlayer src="/api/v1/content/clip.mp4" autoPlay />
      </div>,
    );
    const video = /** @type {HTMLVideoElement} */ (container.querySelector("video"));
    mockMediaElement(video, { duration: 60, paused: false });

    rerender(
      <div className="relative h-96 w-full surface-primary">
        <VideoPlayer src="/api/v1/content/clip.mp4" autoPlay={false} />
      </div>,
    );

    expect(video.pause).toHaveBeenCalledTimes(1);
  });

  it("hides interactive controls when ready or interactive is false", () => {
    const { rerender } = render(
      <div className="relative h-96 w-full surface-primary">
        <VideoPlayer src="/api/v1/content/clip.mp4" ready={false} />
      </div>,
    );
    expect(screen.queryByRole("slider", { name: "Seek video" })).not.toBeInTheDocument();

    rerender(
      <div className="relative h-96 w-full surface-primary">
        <VideoPlayer src="/api/v1/content/clip.mp4" ready interactive={false} />
      </div>,
    );
    expect(screen.queryByRole("slider", { name: "Seek video" })).not.toBeInTheDocument();
  });
});
