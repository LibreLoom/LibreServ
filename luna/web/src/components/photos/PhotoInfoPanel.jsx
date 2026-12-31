import PropTypes from "prop-types";
import { memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import {
  Aperture,
  CalendarDays,
  Camera,
  Clock,
  FileImage,
  Film,
  Flashlight,
  FolderOpen,
  Heart,
  MapPin,
  UserX,
  Users,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";
import { MapContainer, TileLayer, CircleMarker } from "react-leaflet";
import "leaflet/dist/leaflet.css";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { TermHint, Tooltip } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { fmtSize, folderHref } from "../../lib/paths.js";
import { explainFocalMm, explainIso } from "../../lib/cameraMeta.js";
import { apiErrorMessage } from "../../lib/api.js";
import {
  invalidatePeopleQueries,
  peopleApi,
  photosFacesQuery,
} from "../../lib/photosPeople.js";
import { useTimeFormat } from "../../hooks/useTimeFormat.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { M3_TIME } from "@libreloom/ui/motion/index.js";
import MapPlaceholder from "./MapPlaceholder.jsx";
import MapZoomControl from "./MapZoomControl.jsx";
import FaceCrop from "./FaceCrop.jsx";

/** Same layer as other dialogs stacked over PhotoLightbox (its z-[80]). */
const PANEL_Z_CLASS = "z-[90]";
/** The panel's width glide is --m3-duration-resize. Leaflet builds its panes,
 *  lays out its container and starts tile requests synchronously in a mount
 *  effect, so the map waits for the glide to finish instead of starting on its
 *  first frame. The placeholder holds the same box, so nothing jumps. */
const MAP_MOUNT_DELAY_MS = M3_TIME.resize;

function useIsDesktop() {
  const read = () =>
    typeof window === "undefined" || typeof window.matchMedia !== "function"
      ? true
      : window.matchMedia("(min-width: 768px)").matches;
  const [desktop, setDesktop] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => setDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return desktop;
}

/** @param {number} [secs] */
function fmtDuration(secs) {
  if (!Number.isFinite(secs) || secs <= 0) return null;
  const m = Math.floor(secs / 60);
  const s = Math.round(secs % 60);
  return m > 0 ? `${m} min ${s} s` : `${s} s`;
}

/** @param {{ icon: import("react").ComponentType<any>, title: string, children: import("react").ReactNode }} props */
function Section({ icon: Icon, title, children }) {
  return (
    <section className="rounded-large-element surface-primary p-3.5 space-y-2.5">
      <h3 className="flex items-center gap-2 font-mono text-xs text-secondary">
        <Icon size={14} className="shrink-0" aria-hidden="true" />
        {title}
      </h3>
      {children}
    </section>
  );
}

Section.propTypes = {
  icon: PropTypes.elementType.isRequired,
  title: PropTypes.string.isRequired,
  children: PropTypes.node.isRequired,
};

/** Spec value chip. `surface` names the surface the chip paints, like Card:
 *  "secondary" on a Section card, "primary" on the panel sheet behind it,
 *  so a chip never shares its backdrop's surface and disappears into it. */
function SpecChip({ children, surface = "secondary" }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-chip px-2.5 py-1 text-xs font-mono",
        surface === "primary" ? "surface-primary" : "surface-secondary",
      )}
    >
      {children}
    </span>
  );
}

SpecChip.propTypes = {
  children: PropTypes.node.isRequired,
  surface: PropTypes.oneOf(["primary", "secondary"]),
};

/**
 * Resolve Simplex Mono CSS custom properties to concrete color strings for
 * Leaflet's canvas renderer (Canvas 2D does not parse `var(--...)` tokens).
 */
function readMapColors() {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { primary: "Canvas", secondary: "CanvasText", accent: "GrayText" };
  }
  const style = window.getComputedStyle(document.documentElement);
  return {
    primary: style.getPropertyValue("--color-primary").trim() || "Canvas",
    secondary: style.getPropertyValue("--color-secondary").trim() || "CanvasText",
    accent: style.getPropertyValue("--color-accent").trim() || "GrayText",
  };
}

function useMapColors() {
  const [colors, setColors] = useState(readMapColors);
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return undefined;
    const sync = () => {
      const next = readMapColors();
      setColors((prev) => (
        prev.primary === next.primary && prev.secondary === next.secondary && prev.accent === next.accent
          ? prev
          : next
      ));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    return () => observer.disconnect();
  }, []);
  return colors;
}

/** Mini map showing where the photo was taken, with other located photos dimmed. */
function PhotoLocationMap({ lat, lon, photos = [], onSelectPhoto }) {
  const colors = useMapColors();
  // Only the first 300 other located photos are drawn; stop scanning the
  // whole album as soon as that cap is reached.
  const others = useMemo(() => {
    const list = [];
    for (const p of photos) {
      if (list.length >= 300) break;
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
      if (p.lat === lat && p.lon === lon) continue;
      list.push(p);
    }
    return list;
  }, [photos, lat, lon]);
  const otherPathOptions = useMemo(() => ({
    color: colors.primary,
    fillColor: colors.accent,
    fillOpacity: 0.85,
    weight: 1.5,
  }), [colors]);
  const currentOuterPathOptions = useMemo(() => ({
    color: colors.secondary,
    fillColor: colors.primary,
    fillOpacity: 1,
    weight: 1.5,
  }), [colors]);
  const currentInnerPathOptions = useMemo(() => ({
    stroke: false,
    fillColor: colors.secondary,
    fillOpacity: 1,
  }), [colors]);
  return (
    <div className="overflow-hidden rounded-large-element border-2 border-secondary/30 h-40">
      <MapContainer
        center={[lat, lon]}
        zoom={13}
        className="luna-map h-full w-full"
        scrollWheelZoom
        zoomControl={false}
        attributionControl={false}
        // Circles on one canvas: a next-photo re-renders this map, and
        // updating 20 SVG paths per move costs a frame; canvas just redraws.
        preferCanvas
      >
        <TileLayer
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          attribution="&copy; OpenStreetMap contributors"
          referrerPolicy="strict-origin-when-cross-origin"
          {.../** @type {any} */ ({ fadeAnimation: false })}
        />
        <MapZoomControl />
        {others.map((p) => (
          <CircleMarker
            key={p.path || `${p.lat},${p.lon}`}
            center={[p.lat, p.lon]}
            radius={4}
            eventHandlers={
              onSelectPhoto
                ? {
                    click: () => {
                      haptic("selection");
                      onSelectPhoto(p);
                    },
                  }
                : undefined
            }
            pathOptions={otherPathOptions}
          />
        ))}
        <CircleMarker
          center={[lat, lon]}
          radius={9}
          pathOptions={currentOuterPathOptions}
        />
        <CircleMarker
          center={[lat, lon]}
          radius={5}
          pathOptions={currentInnerPathOptions}
        />
      </MapContainer>
    </div>
  );
}

PhotoLocationMap.propTypes = {
  lat: PropTypes.number.isRequired,
  lon: PropTypes.number.isRequired,
  photos: PropTypes.arrayOf(PropTypes.object),
  onSelectPhoto: PropTypes.func,
};

/** Build a FaceCrop cover from this photo and one of its face boxes. */
function faceCoverFor(photo, face) {
  const box = face?.box && typeof face.box === "object" ? face.box : face;
  return {
    thumb: photo.thumb || "",
    x1: box?.x1,
    y1: box?.y1,
    x2: box?.x2,
    y2: box?.y2,
    width: photo.width,
    height: photo.height,
    face: face?.id,
  };
}

/**
 * The People section in the details panel. Only mounted when the caller is an
 * owner (not a guest) and a query provider exists, so standalone renders stay
 * quiet and never request faces.
 */
function PhotoPeopleSection({ photo, queryClient, onOpenPerson, onNameFace }) {
  const { data } = useQuery({
    ...photosFacesQuery(photo.drive_id, photo.path),
    enabled: Boolean(photo.drive_id && photo.path && photo.kind !== "video"),
  });
  const [pendingId, setPendingId] = useState(/** @type {string|null} */ (null));
  const [error, setError] = useState("");
  const faces = Array.isArray(data?.faces) ? data.faces : [];
  const topCanEdit = data?.can_edit === true;
  const visible = [];
  faces.forEach((face, index) => {
    if (!face) return;
    const named = Boolean(face.person && (face.person.id || face.person.name));
    const canEdit = Boolean(face.can_edit ?? topCanEdit);
    if (!named && !canEdit) return;
    visible.push({ face, named, canEdit, index });
  });
  if (visible.length === 0) return null;

  async function removeFace(face) {
    const personId = face?.person?.id;
    const faceId = face?.id;
    if (!faceId || !personId || pendingId) return;
    setPendingId(faceId);
    setError("");
    try {
      await peopleApi.notPerson(faceId, personId);
      invalidatePeopleQueries(queryClient);
    } catch (err) {
      setError(apiErrorMessage(err, "Luna couldn't remove that face. Try again."));
    } finally {
      setPendingId(null);
    }
  }

  return (
    <Section icon={Users} title="People">
      <ul className="space-y-1">
        {visible.map(({ face, named, canEdit, index }) => {
          const person = face.person || null;
          const name = person?.name || "";
          const target = { id: person?.id || "", name };
          return (
            <li key={face.id || `face-${index}`} className="flex items-center gap-1">
              {named ? (
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-2.5 rounded-pill p-1 text-left m-state m-press outline-none no-focus-outline hover:bg-secondary/10 focus-visible:ring-2 focus-visible:ring-accent"
                  onClick={() => {
                    haptic("selection");
                    onOpenPerson?.(target);
                  }}
                >
                  <FaceCrop cover={faceCoverFor(photo, face)} size={32} />
                  <span className="min-w-0 truncate font-mono text-sm">
                    {name || "Unnamed person"}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  className="flex w-full min-w-0 items-center gap-2.5 rounded-pill p-1 text-left m-state m-press outline-none no-focus-outline hover:bg-secondary/10 focus-visible:ring-2 focus-visible:ring-accent"
                  onClick={() => {
                    haptic("selection");
                    onNameFace?.(face);
                  }}
                >
                  <FaceCrop cover={faceCoverFor(photo, face)} size={32} />
                  <span className="font-mono text-sm">Add name</span>
                </button>
              )}
              {named && canEdit && person?.id ? (
                <Tooltip content={`Not ${name || "this person"}`}>
                  <Button
                    variant="ghost"
                    size="iconSm"
                    surface="primary"
                    className="shrink-0 rounded-full"
                    aria-label={`Not ${name || "this person"}`}
                    loading={pendingId === face.id}
                    disabled={pendingId != null && pendingId !== face.id}
                    onClick={() => removeFace(face)}
                  >
                    <UserX size={14} aria-hidden="true" />
                  </Button>
                </Tooltip>
              ) : null}
            </li>
          );
        })}
      </ul>
      {error ? <p role="alert" className="text-xs">{error}</p> : null}
    </Section>
  );
}

PhotoPeopleSection.propTypes = {
  photo: PropTypes.object.isRequired,
  queryClient: PropTypes.object.isRequired,
  onOpenPerson: PropTypes.func,
  onNameFace: PropTypes.func,
};

function PhotoInfoBodyView({
  photo,
  photos,
  onSelectPhoto,
  showMap = true,
  showOpenFolder = true,
  allowPeople = true,
  queryClient = null,
  onOpenPerson,
  onNameFace,
}) {
  const { formatDateTime } = useTimeFormat();
  const hasCoords = Number.isFinite(photo.lat) && Number.isFinite(photo.lon);
  const folder = (photo.path || "").split("/").slice(0, -1).join("/");
  const camera = [photo.camera_make, photo.camera_model].filter(Boolean).join(" ");
  const duration = fmtDuration(photo.duration_secs);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <div className="h-14 w-14 shrink-0 overflow-hidden rounded-large-element surface-primary border-2 border-secondary/30">
          {photo.thumb ? (
            <img src={photo.thumb} alt="" className="h-full w-full object-cover" />
          ) : (
            <span className="flex h-full w-full items-center justify-center">
              {photo.kind === "video" ? <Film size={20} /> : <FileImage size={20} />}
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-sm">{photo.name}</p>
          <div className="mt-1 flex flex-wrap gap-1.5">
            <SpecChip surface="primary">{photo.kind === "video" ? "Video" : "Photo"}</SpecChip>
            {photo.favorited && (
              <SpecChip surface="primary">
                <Heart size={11} fill="currentColor" aria-hidden="true" />
                Favorite
              </SpecChip>
            )}
          </div>
        </div>
      </div>

      {allowPeople && queryClient && photo.kind !== "video" && photo.drive_id && photo.path ? (
        <PhotoPeopleSection
          photo={photo}
          queryClient={queryClient}
          onOpenPerson={onOpenPerson}
          onNameFace={onNameFace}
        />
      ) : null}

      <Section
        icon={CalendarDays}
        title={photo.date_estimated ? "Added" : "Taken"}
      >
        <p className="text-sm font-mono">
          {photo.taken_at
            ? formatDateTime(photo.taken_at * 1000)
            : "Date unknown"}
        </p>
      </Section>

      {hasCoords && (
        <Section icon={MapPin} title="Where">
          {showMap ? (
            <PhotoLocationMap
              lat={photo.lat}
              lon={photo.lon}
              photos={photos}
              onSelectPhoto={onSelectPhoto}
            />
          ) : (
            // Same footprint and zoom-control slot as the map, so the panel
            // does not jump when the map replaces it one glide later.
            <div
              data-slot="photo-location-placeholder"
              className="relative h-40 overflow-hidden rounded-large-element border-2 border-secondary/30 surface-primary"
            >
              <MapPlaceholder className="h-full w-full" />
            </div>
          )}
        </Section>
      )}

      {(camera || photo.lens || photo.iso > 0 || photo.focal_mm > 0 || photo.flash >= 0) && (
        <Section icon={Camera} title="Camera">
          {camera && <p className="text-sm font-mono">{camera}</p>}
          <div className="flex flex-wrap gap-1.5">
            {photo.lens && <SpecChip>{photo.lens}</SpecChip>}
            {photo.iso > 0 && (
              <SpecChip>
                <TermHint content={explainIso(photo.iso)} surface="secondary">
                  ISO {photo.iso}
                </TermHint>
              </SpecChip>
            )}
            {photo.focal_mm > 0 && (
              <SpecChip>
                <Aperture size={11} aria-hidden="true" />
                <TermHint content={explainFocalMm(photo.focal_mm)} surface="secondary">
                  {photo.focal_mm} mm
                </TermHint>
              </SpecChip>
            )}
            {photo.flash === 1 && (
              <SpecChip>
                <Flashlight size={11} aria-hidden="true" />
                Flash on
              </SpecChip>
            )}
            {photo.flash === 0 && (
              <SpecChip>
                <Flashlight size={11} aria-hidden="true" />
                Flash off
              </SpecChip>
            )}
          </div>
        </Section>
      )}

      <Section icon={FileImage} title="File">
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-sm">
          {photo.size != null && (
            <>
              <dt className="text-secondary">Size</dt>
              <dd><InlinePill>{fmtSize(photo.size)}</InlinePill></dd>
            </>
          )}
          {(photo.width > 0 || photo.height > 0) && (
            <>
              <dt className="text-secondary">Dimensions</dt>
              <dd>
                <InlinePill>{photo.width} × {photo.height}</InlinePill>
              </dd>
            </>
          )}
          {duration && (
            <>
              <dt className="flex items-center gap-1 text-secondary">
                <Clock size={12} aria-hidden="true" />
                Length
              </dt>
              <dd><InlinePill>{duration}</InlinePill></dd>
            </>
          )}
          {photo.drive_id && (
            <>
              <dt className="flex items-center gap-1 text-secondary">
                <FolderOpen size={12} aria-hidden="true" />
                Folder
              </dt>
              <dd className="min-w-0">
                {showOpenFolder ? (
                  <Link
                    to={folderHref(photo.drive_id, folder)}
                    className="block truncate"
                    onClick={() => haptic("selection")}
                  >
                    <InlinePill className="truncate">{folder || "/"}</InlinePill>
                  </Link>
                ) : (
                  <InlinePill className="truncate">{folder || "/"}</InlinePill>
                )}
              </dd>
            </>
          )}
        </dl>
      </Section>
    </div>
  );
}

PhotoInfoBodyView.propTypes = {
  photo: PropTypes.object.isRequired,
  photos: PropTypes.arrayOf(PropTypes.object),
  onSelectPhoto: PropTypes.func,
  showMap: PropTypes.bool,
  showOpenFolder: PropTypes.bool,
  allowPeople: PropTypes.bool,
  queryClient: PropTypes.object,
  onOpenPerson: PropTypes.func,
  onNameFace: PropTypes.func,
};

/** Memoized body: with the panel closed, PhotoInfoPanel hands it the last photo
 *  it showed and no `photos`, so an arrow-key move through the album does not
 *  re-render (and re-measure) the whole details view behind the closed panel. */
const PhotoInfoBody = memo(PhotoInfoBodyView);

/**
 * Photo metadata viewer: left slide-in panel on desktop, modal on mobile.
 * Structured sections — preview, taken, where (map), camera, file.
 *
 * @param {{
 *   photo: object,
 *   open: boolean,
 *   onClose: () => void,
 *   photos?: object[],
 *   onSelectPhoto?: (photo: object) => void,
 *   showOpenFolder?: boolean,
 *   allowPeople?: boolean,
 *   onOpenPerson?: (person: { id?: string, name?: string|null }) => void,
 *   onNameFace?: (face: object) => void,
 * }} props
 */
export default function PhotoInfoPanel({
  photo,
  open,
  onClose,
  photos,
  onSelectPhoto,
  showOpenFolder = true,
  allowPeople = true,
  onOpenPerson,
  onNameFace,
}) {
  const isDesktop = useIsDesktop();
  // Optional so render tests and embeds without a query provider keep working.
  const queryClient = useContext(QueryClientContext);
  // The map is the expensive part of this panel. Mount it after the width
  // glide (never on the glide's first frame) and keep it mounted afterwards:
  // a closed panel is clipped to width 0, and rebuilding Leaflet on every
  // reopen would put the same cost back on the next glide.
  const [mapReady, setMapReady] = useState(false);
  useEffect(() => {
    if (!open || mapReady) return undefined;
    const timer = setTimeout(() => setMapReady(true), MAP_MOUNT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [open, mapReady]);
  // The photo and list the closed panel last showed. Only refreshed while
  // open, so a next-photo costs nothing here and the map keeps its markers.
  const lastPhoto = useRef(photo);
  const lastPhotos = useRef(photos);

  if (!isDesktop) {
    return (
      <ModalCard
        open={open}
        onClose={onClose}
        title="About this photo"
        size="md"
        overlayClassName={PANEL_Z_CLASS}
      >
        <PhotoInfoBody
          photo={photo}
          photos={photos}
          onSelectPhoto={onSelectPhoto}
          showOpenFolder={showOpenFolder}
          allowPeople={allowPeople}
          queryClient={queryClient}
          onOpenPerson={onOpenPerson}
          onNameFace={onNameFace}
        />
      </ModalCard>
    );
  }

  if (!photo) return null;

  // While the panel is closed it is clipped to zero width, so it can keep
  // showing the last photo it was opened on: a next-photo then costs nothing
  // here. The moment it opens, the real current photo and list are handed
  // down (the open and the photo change land in the same render).
  if (open || !lastPhoto.current) {
    lastPhoto.current = photo;
    lastPhotos.current = photos;
  }
  const shownPhoto = lastPhoto.current;
  const shownPhotos = lastPhotos.current;

  return (
    <aside
      data-slot="photo-info-panel"
      aria-label="Photo details"
      aria-hidden={!open}
      className={cn(
        "shrink-0 overflow-hidden",
        "m-resize-x",
        open ? "w-[22.5rem]" : "w-0 pointer-events-none",
      )}
    >
      <div
        className={cn(
          // The aside clips at this exact width. Pad every side so the card's
          // ring, which paints outside the card, is not cut off on the left.
          "m-panel-in h-full w-[22.5rem] origin-right p-3",
          open ? "translate-x-0 scale-100 opacity-100" : "translate-x-3 scale-[0.98] opacity-0",
        )}
      >
        <div className="h-full overflow-y-auto rounded-large-element surface-secondary p-3.5 ring-2 ring-accent">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="font-mono text-sm">About this photo</h2>
          <Button
            variant="ghost"
            size="iconSm"
            className="shrink-0 rounded-full"
            aria-label="Close details"
            tabIndex={open ? 0 : -1}
            onClick={() => {
              haptic("light");
              onClose();
            }}
          >
            <X size={16} />
          </Button>
        </div>
        <PhotoInfoBody
          photo={shownPhoto}
          photos={shownPhotos}
          onSelectPhoto={onSelectPhoto}
          showMap={mapReady}
          showOpenFolder={showOpenFolder}
          allowPeople={allowPeople}
          queryClient={queryClient}
          onOpenPerson={onOpenPerson}
          onNameFace={onNameFace}
        />
        </div>
      </div>
    </aside>
  );
}

PhotoInfoPanel.propTypes = {
  photo: PropTypes.object,
  open: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  photos: PropTypes.arrayOf(PropTypes.object),
  onSelectPhoto: PropTypes.func,
  showOpenFolder: PropTypes.bool,
  allowPeople: PropTypes.bool,
  onOpenPerson: PropTypes.func,
  onNameFace: PropTypes.func,
};
