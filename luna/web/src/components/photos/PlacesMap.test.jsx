import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { M3_SPRING } from "@libreloom/ui/motion/index.js";
import PlacesMap, { PlacePopupContent } from "./PlacesMap.jsx";

const mocks = vi.hoisted(() => ({ closePopup: vi.fn(), fitBounds: vi.fn() }));

vi.mock("react-leaflet", () => {
  const mapStub = {
    closePopup: mocks.closePopup,
    setView: () => {},
    fitBounds: mocks.fitBounds,
    invalidateSize: () => {},
    getContainer: () => {
      const el = document.createElement("div");
      el.style.cursor = "default";
      el.style.touchAction = "auto";
      return el;
    },
    getZoom: () => 4,
    getBounds: () => ({
      getWest: () => -180,
      getSouth: () => -90,
      getEast: () => 180,
      getNorth: () => 90,
    }),
    dragging: { enable: vi.fn(), disable: vi.fn() },
    touchZoom: { enable: vi.fn(), disable: vi.fn() },
    doubleClickZoom: { enable: vi.fn(), disable: vi.fn() },
  };
  return {
    MapContainer: ({ children, className }) => (
      <div data-testid="map-container" className={className}>
        {children}
      </div>
    ),
    TileLayer: (props) => (
      <div
        data-testid="tile-layer"
        data-referrer-policy={props.referrerPolicy}
        data-attribution={props.attribution}
        data-url={props.url}
      />
    ),
    CircleMarker: ({ children }) => <div>{children}</div>,
    Popup: ({ children }) => <div>{children}</div>,
    Tooltip: ({ children }) => <div>{children}</div>,
    Rectangle: ({ bounds }) => <div data-testid="rectangle" data-bounds={JSON.stringify(bounds)} />,
    // Stable map identity — a fresh object each render recreated
    // refreshClusters forever and OOMed the worker.
    useMap: () => mapStub,
    useMapEvents: () => null,
  };
});

describe("PlacePopupContent", () => {
  it("shows a single N photos count without a duplicate badge when label is the count", () => {
    render(
      <PlacePopupContent
        place={{ key: "c1", label: "11 photos", count: 11, cover_thumb: "" }}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText("11 photos")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open" })).toBeInTheDocument();
    // No bare "11" pill badge alongside "11 photos"
    expect(screen.queryByText(/^11$/)).not.toBeInTheDocument();
  });

  it("shows place name plus N photos text when label is a location", () => {
    render(
      <PlacePopupContent
        place={{ key: "p1", label: "Yosemite", count: 11, cover_thumb: "" }}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText("Yosemite")).toBeInTheDocument();
    expect(screen.getByText("11 photos")).toBeInTheDocument();
    expect(screen.queryByText(/^11$/)).not.toBeInTheDocument();
  });

  it("does not offer Draw a custom area button in popup", () => {
    render(
      <PlacePopupContent
        place={{ key: "p1", label: "Yosemite", count: 11, cover_thumb: "" }}
        onSelect={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole("button", { name: /Draw a custom area/i }),
    ).not.toBeInTheDocument();
  });
});

describe("PlacesMap", () => {
  it("shows a loading status inside the map card while places are fetching", () => {
    render(<PlacesMap places={[]} loading onSelect={vi.fn()} />);
    expect(screen.getByText(/Loading places/i)).toBeInTheDocument();
    expect(document.querySelector("[data-slot=spinner]")).toBeTruthy();
    const card = document.querySelector("[data-slot=card]");
    expect(card?.className).toMatch(/\brounded-large-element\b/);
    expect(card?.className).toMatch(/\bflex-1\b/);
    expect(card?.className).toMatch(/\bmin-h-0\b/);
  });

  it("shows a bare map, not an empty state, when filters match nothing", () => {
    render(<PlacesMap places={[]} filtered onSelect={vi.fn()} />);
    expect(screen.queryByText(/No places yet/i)).toBeNull();
    expect(document.querySelector(".places-map")).toBeTruthy();
  });

  it("uses EmptyState, entering with the late fade, when there are no places", () => {
    render(<PlacesMap places={[]} onSelect={vi.fn()} />);
    expect(screen.getByText(/No places yet/i)).toBeInTheDocument();
    expect(screen.getByText(/location from the phone or camera/i)).toBeInTheDocument();
    const empty = document.querySelector("[data-slot=empty-state]");
    expect(empty).toBeTruthy();
    const clip = empty?.closest("[data-slot=card-clip]") || empty?.closest("[data-slot=card]");
    // The empty state arrives after the places request, so it takes the shared
    // late-content fade, never a per-cell cascade.
    expect(clip?.className).toMatch(/\bm-late\b/);
    expect(clip?.className).not.toMatch(/\banimate-cascade-in\b/);
  });

  it("wraps the map in a Card that is still on first paint", () => {
    render(
      <PlacesMap
        places={[{ key: "home", label: "Home", count: 2, lat: 37.7, lon: -122.4 }]}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByTestId("map-container")).toBeInTheDocument();
    const card = document.querySelector("[data-slot=card]");
    expect(card?.className).not.toMatch(/\bm-late\b/);
    // Fills the Photos Places flex parent instead of a capped vh/px height.
    expect(card?.className).toMatch(/\bflex-1\b/);
    expect(card?.className).toMatch(/\bmin-h-0\b/);
    expect(card?.className).not.toMatch(/70vh/);
  });

  it("fits the first view without animating, so no zoom repaint lands on the page slide", () => {
    mocks.fitBounds.mockClear();
    render(
      <PlacesMap
        places={[
          { key: "a", label: "A", count: 1, lat: 1, lon: 2 },
          { key: "b", label: "B", count: 1, lat: 3, lon: 4 },
        ]}
        onSelect={vi.fn()}
      />,
    );
    expect(mocks.fitBounds).toHaveBeenCalledWith(
      [
        [1, 2],
        [3, 4],
      ],
      expect.objectContaining({ animate: false }),
    );
  });

  it("configures TileLayer with strict-origin-when-cross-origin referrerPolicy", () => {
    render(
      <PlacesMap
        places={[{ key: "home", label: "Home", count: 2, lat: 37.7, lon: -122.4 }]}
        onSelect={vi.fn()}
      />,
    );
    const tileLayer = screen.getByTestId("tile-layer");
    expect(tileLayer).toBeInTheDocument();
    expect(tileLayer).toHaveAttribute("data-referrer-policy", "strict-origin-when-cross-origin");
  });

  it("animates the draw control content on the M3 Expressive springs after first paint", async () => {
    const user = userEvent.setup();
    const played = [];
    const animate = vi.fn((frames, options) => {
      const animation = {
        frames,
        options,
        currentTime: 0,
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(),
        pause: vi.fn(),
        play: vi.fn(),
        effect: { updateTiming: vi.fn() },
      };
      played.push(animation);
      return /** @type {any} */ (animation);
    });
    const hadAnimate = Object.prototype.hasOwnProperty.call(HTMLElement.prototype, "animate");
    const original = HTMLElement.prototype.animate;
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      writable: true,
      value: animate,
    });
    try {
      render(
        <PlacesMap
          places={[{ key: "home", label: "Home", count: 2, lat: 37.7, lon: -122.4 }]}
          onSelect={vi.fn()}
        />,
      );
      // First paint is still: the pencil button stays put until a change.
      expect(animate).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "Draw a custom area" }));
      expect(played).toHaveLength(2);
      const spatial = played.find((anim) => anim.frames[0].translate !== undefined);
      const fade = played.find((anim) => anim.frames[0].opacity !== undefined);
      expect(spatial?.options).toMatchObject({
        duration: M3_SPRING.spatialFast.settleMs,
        easing: "linear",
      });
      expect(fade?.options).toMatchObject({
        duration: M3_SPRING.effectsDefault.settleMs,
        easing: "linear",
      });
      expect(spatial?.frames[0]).toMatchObject({ translate: "12px 0", scale: "0.96" });
      expect(spatial?.frames.at(-1)).toMatchObject({ translate: "none", scale: "none" });
      const translateX = spatial.frames.map((frame) =>
        frame.translate === "none" ? 0 : parseFloat(frame.translate),
      );
      const scales = spatial.frames
        .map((frame) => (frame.scale === "none" ? 1 : parseFloat(frame.scale)));
      expect(Math.min(...translateX)).toBeLessThan(0);
      expect(Math.max(...scales)).toBeGreaterThan(1);
      expect(fade?.frames[0]).toMatchObject({ opacity: "0" });
      expect(fade?.frames.at(-1)).toMatchObject({ opacity: "1" });

      // Returning to idle travels the shared axis the other way.
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      const backSpatial = played
        .slice(2)
        .find((anim) => anim.frames[0].translate !== undefined);
      expect(backSpatial?.frames[0]).toMatchObject({ translate: "-12px 0", scale: "0.96" });
    } finally {
      if (hadAnimate) HTMLElement.prototype.animate = original;
      else delete HTMLElement.prototype.animate;
    }
  });

  it("displays floating draw custom area toolbar when drawMode is active", async () => {
    const user = userEvent.setup();
    const onDrawModeChange = vi.fn();
    render(
      <PlacesMap
        places={[{ key: "home", label: "Home", count: 2, lat: 37.7, lon: -122.4 }]}
        drawMode={true}
        onDrawModeChange={onDrawModeChange}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText("Draw custom area")).toBeInTheDocument();
    expect(screen.getByText(/Drag across the map/i)).toBeInTheDocument();
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    expect(cancelBtn).toBeInTheDocument();

    await user.click(cancelBtn);
    expect(onDrawModeChange).toHaveBeenCalledWith(false);
  });

  it("Escape closes an open place popup and cancels an in-progress draw", () => {
    const onDrawModeChange = vi.fn();
    render(
      <PlacesMap
        places={[{ key: "home", label: "Home", count: 2, lat: 37.7, lon: -122.4 }]}
        drawMode={true}
        onDrawModeChange={onDrawModeChange}
        onSelect={vi.fn()}
      />,
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(mocks.closePopup).toHaveBeenCalled();
    expect(onDrawModeChange).toHaveBeenCalledWith(false);
  });

  it("Escape does not cancel a draw that is not active", () => {
    const onDrawModeChange = vi.fn();
    render(
      <PlacesMap
        places={[{ key: "home", label: "Home", count: 2, lat: 37.7, lon: -122.4 }]}
        drawMode={false}
        onDrawModeChange={onDrawModeChange}
        onSelect={vi.fn()}
      />,
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onDrawModeChange).not.toHaveBeenCalled();
  });
});
