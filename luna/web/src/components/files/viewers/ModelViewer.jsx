import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { RotateCcw } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { BytesLoader } from "./bytesLoader.jsx";
import { fileExtension } from "../../../lib/fileKinds.js";

/**
 * 3D model preview (STL, OBJ, glTF/GLB, 3MF, PLY, FBX, Collada). three.js and
 * the loader for the file's format are imported on demand, so they only
 * download when someone opens a model.
 */
export default function ModelViewer({ driveId, path }) {
  return (
    <BytesLoader driveId={driveId} path={path} loadingLabel="Opening 3D model…">
      {({ bytes }) => <ModelStage bytes={bytes} ext={fileExtension(path)} />}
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

const decodeText = (/** @type {ArrayBuffer} */ bytes) => new TextDecoder().decode(bytes);

/**
 * Parse model bytes into something three.js can draw. Formats that carry no
 * material of their own (STL, PLY without colours, OBJ) come back with the
 * plain `tone` material; glTF, 3MF, FBX and Collada keep theirs.
 * @param {any} THREE
 * @param {string} ext
 * @param {ArrayBuffer} bytes
 * @param {any} plain
 * @returns {Promise<any>}
 */
async function parseModel(THREE, ext, bytes, plain) {
  switch (ext) {
    case "stl": {
      const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
      return new THREE.Mesh(new STLLoader().parse(bytes), plain);
    }
    case "ply": {
      const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
      const geometry = new PLYLoader().parse(bytes);
      if (!geometry.getAttribute("normal") && geometry.getIndex()) geometry.computeVertexNormals();
      if (geometry.getAttribute("color")) {
        return new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
          vertexColors: true, roughness: 0.6, metalness: 0.1, side: THREE.DoubleSide,
        }));
      }
      if (!geometry.getIndex()) {
        // A point offsite with no faces.
        return new THREE.Points(geometry, new THREE.PointsMaterial({ color: plain.color, size: 0.01 }));
      }
      return new THREE.Mesh(geometry, plain);
    }
    case "obj": {
      const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
      const group = new OBJLoader().parse(decodeText(bytes));
      group.traverse((o) => { if (o.isMesh) o.material = plain; });
      return group;
    }
    case "glb":
    case "gltf": {
      const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
      const data = ext === "gltf" ? decodeText(bytes) : bytes;
      const gltf = await new Promise((resolve, reject) => {
        new GLTFLoader().parse(data, "", resolve, reject);
      });
      return gltf.scene;
    }
    case "3mf": {
      const { ThreeMFLoader } = await import("three/examples/jsm/loaders/3MFLoader.js");
      return new ThreeMFLoader().parse(bytes);
    }
    case "fbx": {
      const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
      return new FBXLoader().parse(bytes, "");
    }
    case "dae": {
      const { ColladaLoader } = await import("three/examples/jsm/loaders/ColladaLoader.js");
      const result = new ColladaLoader().parse(decodeText(bytes), "");
      if (!result) throw new Error("empty");
      return result.scene;
    }
    default:
      throw new Error("unsupported");
  }
}

function ModelStage({ bytes, ext }) {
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
        const { OrbitControls } = await import("three/examples/jsm/controls/OrbitControls.js");
        if (cancelled) return;

        // The plain material takes the text colour of its surface, so it
        // contrasts in both light and dark mode; the canvas stays transparent.
        const plain = new THREE.MeshStandardMaterial({
          color: new THREE.Color(getComputedStyle(host).color),
          roughness: 0.6,
          metalness: 0.1,
          side: THREE.DoubleSide,
        });
        const parsed = await parseModel(THREE, ext, bytes, plain);
        if (cancelled) return;

        let triangles = 0;
        parsed.traverse((o) => {
          if (o.isMesh && o.geometry) {
            const g = o.geometry;
            if (!g.getAttribute("normal") && !o.material?.flatShading) g.computeVertexNormals();
            const count = g.getIndex() ? g.getIndex().count : g.getAttribute("position")?.count ?? 0;
            triangles += Math.floor(count / 3);
          }
        });
        const hasPoints = (() => {
          let found = false;
          parsed.traverse((o) => { if (o.isPoints) found = true; });
          return found;
        })();
        if (triangles === 0 && !hasPoints) throw new Error("empty");

        const model = new THREE.Group();
        model.add(parsed);
        const box = new THREE.Box3().setFromObject(model);
        if (box.isEmpty()) throw new Error("empty");
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        parsed.position.sub(center);
        const mesh = model;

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

        /* Render on demand. A still model must not keep a WebGL render loop
           running: a three.js frame is a full canvas repaint, which on a
           laptop is battery and on any page is frames taken from whatever
           else is animating. OrbitControls dispatches `change` while it is
           moving (including while its damping decays, because `update` runs
           inside the frame), so the chain stops by itself once the view
           settles. */
        let queued = 0;
        const draw = () => {
          queued = 0;
          controls.update();
          renderer.render(scene, camera);
        };
        const requestDraw = () => {
          if (!queued) queued = requestAnimationFrame(draw);
        };
        controls.addEventListener("change", requestDraw);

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
          requestDraw();
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(host);
        requestDraw();

        setInfo({ triangles, size: [size.x, size.y, size.z] });

        dispose = () => {
          if (queued) cancelAnimationFrame(queued);
          queued = 0;
          controls.removeEventListener("change", requestDraw);
          observer.disconnect();
          controls.dispose();
          model.traverse((o) => {
            o.geometry?.dispose?.();
            const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
            mats.forEach((m) => m.dispose());
          });
          plain.dispose();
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
  }, [bytes, ext]);

  const resetView = useCallback(() => resetRef.current?.(), []);

  if (error) return <p className="text-primary text-sm">{error}</p>;

  return (
    <div className="space-y-3">
      <div className="relative">
        <div
          ref={hostRef}
          className="h-[65vh] w-full overflow-hidden rounded-large-element surface-primary border-2 border-secondary/20 touch-none"
        />
        {info && (
          <Button
            variant="ghost"
            size="iconSm"
            surface="primary"
            className="absolute right-3 top-3"
            aria-label="Reset view"
            title="Reset view"
            onClick={resetView}
          >
            <RotateCcw size={16} aria-hidden="true" />
          </Button>
        )}
      </div>
      {info && (
        <dl className="flex flex-wrap gap-2 text-sm">
          <div className="flex items-center gap-2 rounded-pill surface-primary px-3 py-1">
            <dt>Size</dt>
            <dd>{info.size.map(formatSize).join(" x ")}</dd>
            <InfoHint
              surface="primary"
              content="Width, depth and height in the file's own units. Most 3D files don't say whether that is millimeters or inches."
            />
          </div>
          <div className="flex items-center gap-2 rounded-pill surface-primary px-3 py-1">
            <dt>Triangles</dt>
            <dd>{info.triangles.toLocaleString()}</dd>
          </div>
        </dl>
      )}
    </div>
  );
}

ModelStage.propTypes = {
  bytes: PropTypes.any.isRequired,
  ext: PropTypes.string.isRequired,
};
