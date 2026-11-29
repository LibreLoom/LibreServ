import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { BytesLoader } from "./bytesLoader.jsx";

/**
 * 3D model preview (STL, binary or ASCII). three.js is imported on demand so
 * it only downloads when someone opens a model.
 */
export default function ModelViewer({ driveId, path }) {
  return (
    <BytesLoader driveId={driveId} path={path} loadingLabel="Opening 3D model…">
      {({ bytes }) => <ModelStage bytes={bytes} />}
    </BytesLoader>
  );
}

ModelViewer.propTypes = {
  driveId: PropTypes.string.isRequired,
  path: PropTypes.string.isRequired,
};

/** @param {number} n */
function formatSize(n) {
  return `${Number(n.toPrecision(3))}`;
}

function ModelStage({ bytes }) {
  const hostRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const resetRef = useRef(/** @type {(() => void)|null} */ (null));
  const [info, setInfo] = useState(
    /** @type {{ triangles: number, size: [number, number, number] }|null} */ (null),
  );
  const [error, setError] = useState(/** @type {string|null} */ (null));

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    let cancelled = false;
    /** @type {(() => void)|null} */
    let dispose = null;

    (async () => {
      try {
        const THREE = await import("three");
        const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
        const { OrbitControls } = await import("three/examples/jsm/controls/OrbitControls.js");
        if (cancelled) return;

        const geometry = new STLLoader().parse(bytes);
        const position = geometry.getAttribute("position");
        if (!position || position.count === 0) throw new Error("empty");
        if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
        geometry.computeBoundingBox();
        const box = geometry.boundingBox;
        if (!box) throw new Error("empty");
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        geometry.translate(-center.x, -center.y, -center.z);

        // The mesh takes the text colour of its surface, so it contrasts in
        // both light and dark mode; the canvas itself stays transparent.
        const tone = getComputedStyle(host).color;
        const material = new THREE.MeshStandardMaterial({
          color: new THREE.Color(tone),
          roughness: 0.6,
          metalness: 0.1,
          side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(geometry, material);

        const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        host.appendChild(renderer.domElement);
        renderer.domElement.style.display = "block";
        renderer.domElement.setAttribute("aria-label", "3D model preview");

        const scene = new THREE.Scene();
        scene.add(mesh);
        scene.add(new THREE.HemisphereLight(0xffffff, 0x666666, 1.6));
        const key = new THREE.DirectionalLight(0xffffff, 2);
        key.position.set(1, 2, 3);
        scene.add(key);

        const radius = Math.max(size.length() / 2, 1e-6);
        const camera = new THREE.PerspectiveCamera(40, 1, radius / 100, radius * 100);
        const controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;

        const reset = () => {
          const distance = radius / Math.sin((camera.fov * Math.PI) / 360);
          camera.position.set(0.6, 0.5, 1).normalize().multiplyScalar(distance);
          controls.target.set(0, 0, 0);
          controls.update();
        };
        reset();
        resetRef.current = reset;

        const resize = () => {
          const w = host.clientWidth || 1;
          const h = host.clientHeight || 1;
          renderer.setSize(w, h, false);
          renderer.domElement.style.width = "100%";
          renderer.domElement.style.height = "100%";
          camera.aspect = w / h;
          camera.updateProjectionMatrix();
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(host);

        renderer.setAnimationLoop(() => {
          controls.update();
          renderer.render(scene, camera);
        });

        setInfo({ triangles: Math.floor(position.count / 3), size: [size.x, size.y, size.z] });

        dispose = () => {
          renderer.setAnimationLoop(null);
          observer.disconnect();
          controls.dispose();
          geometry.dispose();
          material.dispose();
          renderer.dispose();
          renderer.domElement.remove();
          resetRef.current = null;
        };
        if (cancelled) dispose();
      } catch {
        if (!cancelled) {
          setError("Luna couldn't show this 3D model here. Try downloading it.");
        }
      }
    })();

    return () => {
      cancelled = true;
      if (dispose) dispose();
    };
  }, [bytes]);

  const resetView = useCallback(() => resetRef.current?.(), []);

  if (error) return <p className="text-primary text-sm">{error}</p>;

  return (
    <div className="space-y-3">
      <div
        ref={hostRef}
        className="h-[65vh] w-full overflow-hidden rounded-large-element surface-primary border-2 border-secondary/20 touch-none"
      />
      {info && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <dl className="flex flex-wrap gap-x-6 gap-y-1">
            <div className="flex gap-2">
              <dt>Size</dt>
              <dd>{info.size.map(formatSize).join(" x ")}</dd>
            </div>
            <div className="flex gap-2">
              <dt>Triangles</dt>
              <dd>{info.triangles.toLocaleString()}</dd>
            </div>
          </dl>
          <Button variant="outline" size="sm" onClick={resetView}>Reset view</Button>
        </div>
      )}
    </div>
  );
}

ModelStage.propTypes = {
  bytes: PropTypes.any.isRequired,
};
