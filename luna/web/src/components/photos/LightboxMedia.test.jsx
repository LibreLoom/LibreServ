import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import LightboxMedia from "./LightboxMedia.jsx";

const photo = {
  name: "beach.jpg",
  kind: "image",
  thumb: "/api/v1/photos/thumb?x=1",
};
const FULL_SRC = "/api/v1/content/beach.jpg";

/**
 * @param {{ photo?: object, lite?: boolean, timed?: boolean }} [options]
 */
function renderMedia({ photo: photoOverrides, ...props } = {}) {
  const utils = render(
    <LightboxMedia photo={{ ...photo, ...photoOverrides }} src={FULL_SRC} {...props} />,
  );
  return {
    ...utils,
    thumb: /** @type {HTMLImageElement|null} */ (
      utils.container.querySelector('img[aria-hidden="true"]')
    ),
    full: /** @type {HTMLImageElement|null} */ (
      utils.container.querySelector(`img[src="${FULL_SRC}"]`)
    ),
  };
}

describe("LightboxMedia progressive reveal", () => {
  it("shows the thumbnail small while the full image loads hidden", () => {
    const { thumb, full } = renderMedia();

    expect(thumb).toHaveAttribute("src", photo.thumb);
    expect(thumb.className).toContain("max-h-[45cqh]");
    expect(full).toHaveStyle({ opacity: "0" });
  });

  it("shows the full image and fades the thumbnail out once it loads", async () => {
    const { thumb, full, container } = renderMedia();

    fireEvent.load(full);
    expect(full).toHaveStyle({ opacity: "1" });

    await waitFor(() => expect(thumb).toHaveStyle({ opacity: "0" }));
    expect(container.querySelector('[data-slot="lightbox-media-stage"]')).toHaveAttribute(
      "data-phase",
      "grown",
    );
  });

  it("reveals a video once playback can start", async () => {
    const { container } = render(
      <LightboxMedia
        photo={{ name: "clip.mp4", kind: "video", thumb: "/t.jpg" }}
        src="/api/v1/content/clip.mp4"
      />,
    );
    const video = /** @type {HTMLVideoElement} */ (container.querySelector("video"));
    expect(video).toHaveStyle({ opacity: "0" });

    fireEvent.loadedData(video);
    expect(video).toHaveStyle({ opacity: "0" });
    fireEvent.canPlay(video);
    await waitFor(() => expect(video).toHaveStyle({ opacity: "1" }));
  });

  it("still reveals the image when no thumbnail exists", async () => {
    const { thumb, full } = renderMedia({ photo: { thumb: undefined } });
    expect(thumb).toBeNull();
    expect(full).toHaveStyle({ opacity: "0" });

    fireEvent.load(full);
    await waitFor(() => expect(full).toHaveStyle({ opacity: "1" }));
  });

  it("reveals immediately under prefers-reduced-motion", async () => {
    const original = window.matchMedia;
    window.matchMedia = (query) => ({
      matches: String(query).includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });
    try {
      const { full } = renderMedia();
      fireEvent.load(full);
      await waitFor(() => expect(full).toHaveStyle({ opacity: "1" }));
      expect(full.style.transform).toBe("");
    } finally {
      window.matchMedia = original;
    }
  });

  it("keeps the photo frame on its own composited layer", () => {
    const { container } = renderMedia();
    const frame = container.querySelector('[data-slot="lightbox-media-frame"]');
    expect(frame).not.toBeNull();
    expect(/** @type {HTMLElement} */ (frame).style.transform).toBe("translate3d(0px, 0px, 0px)");
  });

  it("thumbnail-only in lite mode — no full image request", () => {
    const { thumb, full } = renderMedia({ lite: true });
    expect(thumb).toBeInTheDocument();
    expect(full).toBeNull();
  });

  it("keeps the HEIC fallback: swaps to the thumbnail src on error", () => {
    const { full } = renderMedia({ photo: { name: "beach.heic" } });

    fireEvent.error(full);
    expect(full.src).toBe(new URL(photo.thumb, window.location.href).href);
  });

  it("does not fall back to the thumbnail for ordinary photos — error wins", async () => {
    const { full, getByText } = renderMedia();

    fireEvent.error(full);

    await waitFor(() =>
      expect(getByText(/photo could not open here/)).toBeInTheDocument());
    expect(full.src).toBe(new URL(FULL_SRC, window.location.href).href);
  });

  it("labels the HEIC thumbnail fallback as a small preview", async () => {
    const { full, getByText } = renderMedia({ photo: { name: "beach.heic" } });

    fireEvent.error(full);
    fireEvent.load(full); // the swapped-in thumbnail resolves

    await waitFor(() =>
      expect(getByText(/small preview/)).toBeInTheDocument());
  });

  it("shows a can't-play notice with a download link when the video errors", async () => {
    const { container, getByRole, getByText } = render(
      <LightboxMedia
        photo={{ name: "clip.mp4", kind: "video", thumb: "/t.jpg" }}
        src="/api/v1/content/clip.mp4"
        downloadSrc="/api/v1/download/clip.mp4"
      />,
    );
    const video = /** @type {HTMLVideoElement} */ (container.querySelector("video"));

    fireEvent.error(video);

    await waitFor(() =>
      expect(getByText(/video could not play here/)).toBeInTheDocument());
    const link = getByRole("link", { name: /download/i });
    expect(link).toHaveAttribute("href", "/api/v1/download/clip.mp4");
    expect(link).toHaveAttribute("download");
    // The dead player unmounts — no controls hanging over the notice.
    expect(container.querySelector("video")).toBeNull();
    // The thumbnail fades out, leaving the notice on its own.
    expect(container.querySelector('img[aria-hidden="true"]')).toHaveStyle({ opacity: "0" });
  });

  it("shows a can't-display notice when the image errors and no thumb fallback applies", async () => {
    const { full, getByText, container } = renderMedia({ photo: { thumb: undefined } });

    fireEvent.error(full);

    await waitFor(() =>
      expect(getByText(/photo could not open here/)).toBeInTheDocument());
    expect(container.querySelector(`img[src="${FULL_SRC}"]`)).toBeNull();
  });

  it("shows the notice when the thumbnail fallback also fails", async () => {
    const { full, getByText } = renderMedia({ photo: { name: "beach.heic" } });

    fireEvent.error(full); // full image fails -> swaps to thumbnail src
    fireEvent.error(full); // thumbnail fails too -> notice

    await waitFor(() =>
      expect(getByText(/photo could not open here/)).toBeInTheDocument());
  });

  it("clears the failure state when src changes", async () => {
    const { container, getByText, queryByText, rerender } = render(
      <LightboxMedia
        photo={{ name: "clip.mp4", kind: "video" }}
        src="/api/v1/content/clip.mp4"
      />,
    );
    fireEvent.error(/** @type {HTMLVideoElement} */ (container.querySelector("video")));
    await waitFor(() => expect(getByText(/could not play here/)).toBeInTheDocument());

    rerender(
      <LightboxMedia
        photo={{ name: "clip.mp4", kind: "video" }}
        src="/api/v1/content/clip-fixed.mp4"
      />,
    );

    await waitFor(() => expect(queryByText(/could not play here/)).toBeNull());
    expect(container.querySelector("video")).not.toBeNull();
  });
});

describe("LightboxMedia thumbnail skeleton", () => {
  it("shows a skeleton while the thumbnail loads, then drops it after the fade", () => {
    vi.useFakeTimers();
    try {
      const { container, thumb } = renderMedia();
      const querySkeleton = () => container.querySelector('[data-slot="lightbox-thumb-skeleton"]');
      const skeleton = querySkeleton();
      expect(skeleton).not.toBeNull();
      expect(skeleton.className).toContain("m-skeleton");
      expect(skeleton.className).toContain("bg-secondary/10");
      expect(skeleton).toHaveAttribute("aria-hidden", "true");
      expect(thumb).toHaveStyle({ opacity: "0" });

      fireEvent.load(thumb);
      expect(thumb).toHaveStyle({ opacity: "1" });
      // Stays behind the image while its fade covers it.
      expect(querySkeleton()).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(querySkeleton()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the skeleton when the thumbnail fails to load", () => {
    const { container, thumb } = renderMedia();
    expect(container.querySelector('[data-slot="lightbox-thumb-skeleton"]')).not.toBeNull();

    fireEvent.error(thumb);
    expect(container.querySelector('[data-slot="lightbox-thumb-skeleton"]')).toBeNull();
  });

  it("shows no skeleton for a photo without a thumbnail", () => {
    const { container } = renderMedia({ photo: { thumb: undefined } });
    expect(container.querySelector('[data-slot="lightbox-thumb-skeleton"]')).toBeNull();
  });
});

describe("LightboxMedia loading ring", () => {
  // jsdom has no layout, so the thumbnail never reports a box to measure.
  function stubThumbGeometry(width = 240, height = 180) {
    const ow = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(width);
    const oh = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(height);
    return () => {
      ow.mockRestore();
      oh.mockRestore();
    };
  }

  it.each(["/clip.jpg", ""])("keeps a small video preview and ring until playable (thumb %s)", (thumb) => {
    vi.useFakeTimers();
    const restoreGeometry = stubThumbGeometry();
    try {
      const { container } = renderMedia({ timed: true, photo: { kind: "video", name: "clip.mp4", thumb } });
      const video = container.querySelector("video");
      fireEvent.loadedData(video);
      act(() => { vi.advanceTimersByTime(0); });
      expect(container.querySelector('[data-slot="lightbox-thumb-skeleton"]')).toBeTruthy();
      expect(container.querySelector(".thumb-ring-arc")).toBeTruthy();
      expect(container.querySelector('[role="status"]')).toHaveTextContent("Loading video");
      expect(container.querySelector('[aria-label="Seek video"]')).toBeNull();
      fireEvent.canPlay(video);
      expect(container.querySelector('[role="status"]')).toBeNull();
    } finally {
      restoreGeometry();
      vi.useRealTimers();
    }
  });

  it("shows one ring immediately for a loading photo", () => {
    vi.useFakeTimers();
    const restoreGeometry = stubThumbGeometry();
    try {
      const { container } = renderMedia({ timed: true });
      const queryRing = () => container.querySelector('[data-slot="lightbox-thumb-ring"]');
      expect(queryRing()).toBeNull();

      act(() => {
        vi.advanceTimersByTime(0);
      });
      const ring = queryRing();
      expect(ring).toBeTruthy();
      expect(container.querySelectorAll('[data-slot="lightbox-thumb-ring"]')).toHaveLength(1);
      expect(ring).toHaveAttribute("data-state", "open");
      expect(ring).toHaveClass("m-thumb-ring");
      expect(ring.querySelectorAll(".thumb-ring-arc")).toHaveLength(1);
    } finally {
      restoreGeometry();
      vi.useRealTimers();
    }
  });

  it("scales the ring out when the full image arrives", () => {
    vi.useFakeTimers();
    try {
      const { container, full } = renderMedia({ timed: true });
      const queryRing = () => container.querySelector('[data-slot="lightbox-thumb-ring"]');
      act(() => {
        vi.advanceTimersByTime(0);
      });
      expect(queryRing()).toHaveAttribute("data-state", "open");

      fireEvent.load(full);
      expect(queryRing()).toHaveAttribute("data-state", "closed");

      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(queryRing()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the ring on the active pane while lite, and never on non-current panes", () => {
    vi.useFakeTimers();
    try {
      const lite = renderMedia({ lite: true, timed: true });
      act(() => {
        vi.advanceTimersByTime(0);
      });
      expect(lite.container.querySelector('[data-slot="lightbox-thumb-ring"]')).toBeTruthy();
      lite.unmount();

      const neighbor = renderMedia();
      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(neighbor.container.querySelector('[data-slot="lightbox-thumb-ring"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the ring still under prefers-reduced-motion", () => {
    const original = window.matchMedia;
    window.matchMedia = (query) => ({
      matches: String(query).includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });
    const raf = vi.spyOn(window, "requestAnimationFrame");
    vi.useFakeTimers();
    const restoreGeometry = stubThumbGeometry();
    try {
      const { container } = renderMedia({ timed: true });
      act(() => {
        vi.advanceTimersByTime(0);
      });
      expect(container.querySelector(".thumb-ring-arc")).toBeTruthy();
      expect(raf).not.toHaveBeenCalled();
    } finally {
      restoreGeometry();
      raf.mockRestore();
      vi.useRealTimers();
      window.matchMedia = original;
    }
  });

  it("falls back to a centered spinner overlay when the photo has no thumbnail", () => {
    vi.useFakeTimers();
    try {
      const { container } = renderMedia({ photo: { thumb: undefined }, timed: true });
      expect(container.querySelector('[data-slot="spinner"]')).toBeNull();
      act(() => {
        vi.advanceTimersByTime(0);
      });
      const stage = container.querySelector('[data-slot="lightbox-media-stage"]');
      const overlay = container.querySelector('[data-slot="lightbox-loading-spinner"]');
      expect(overlay).toBeTruthy();
      expect(overlay.parentElement).toBe(stage);
      expect(overlay).toHaveClass("absolute", "inset-0", "flex", "items-center", "justify-center");
      expect(overlay.querySelector('[data-slot="spinner"]')).toBeTruthy();
      expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to a centered spinner overlay when a thumbnail has no measured size yet", () => {
    vi.useFakeTimers();
    const restoreGeometry = stubThumbGeometry(0, 0);
    try {
      const { container } = renderMedia({ timed: true });
      act(() => {
        vi.advanceTimersByTime(0);
      });
      const stage = container.querySelector('[data-slot="lightbox-media-stage"]');
      const overlay = container.querySelector('[data-slot="lightbox-loading-spinner"]');
      expect(overlay).toBeTruthy();
      expect(overlay.parentElement).toBe(stage);
      expect(overlay).toHaveClass("absolute", "inset-0", "flex", "items-center", "justify-center");
      expect(overlay.querySelector('[data-slot="spinner"]')).toBeTruthy();
      expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    } finally {
      restoreGeometry();
      vi.useRealTimers();
    }
  });
});
