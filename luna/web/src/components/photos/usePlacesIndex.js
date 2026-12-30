import { useEffect, useMemo, useRef, useState } from "react";
import { buildPlacesIndex, clusterToPlace } from "./placesIndex.js";

const WORKER_THRESHOLD = 1500;

/**
 * @typedef {{ worker: Worker, serial: number, building: boolean }} WorkerClient
 */

function makeWorkerClient() {
  try {
    const worker = new Worker(new URL("./placesIndex.worker.js", import.meta.url), { type: "module" });
    return /** @type {WorkerClient} */ ({ worker, serial: 0, building: false });
  } catch {
    return null;
  }
}

/** @param {{ current: WorkerClient | null }} clientRef */
function dropClient(clientRef) {
  const client = clientRef.current;
  if (!client) return;
  clientRef.current = null;
  client.building = false;
  client.worker.onmessage = null;
  client.worker.onerror = null;
  client.worker.terminate();
}

/** @param {Array<any>} markers */
export function usePlacesIndex(markers) {
  const useWorker = typeof Worker === "function" && markers.length >= WORKER_THRESHOLD;
  const [active, setActive] = useState(null);
  const [failed, setFailed] = useState(null);
  const clientRef = useRef(/** @type {WorkerClient | null} */ (null));

  useEffect(() => {
    // Release the previous dataset while the new index builds.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- free memory held by a stale index
    setActive((prev) => (prev ? null : prev));
    setFailed((prev) => (prev ? null : prev));

    if (!useWorker) {
      dropClient(clientRef);
      return undefined;
    }

    let client = clientRef.current;
    if (client?.building) {
      // A newer filter arrived mid-build: restart the worker instead of
      // queueing a stale build ahead of this one.
      dropClient(clientRef);
      client = null;
    }
    if (!client) {
      client = makeWorkerClient();
      if (!client) {
        queueMicrotask(() => setFailed(markers));
        return undefined;
      }
      clientRef.current = client;
    }

    const { worker } = client;
    let closed = false;
    const pending = new Map();
    const close = () => {
      if (closed) return;
      closed = true;
      for (const { reject } of pending.values()) reject(new Error("Places index closed"));
      pending.clear();
    };
    const fail = () => {
      if (closed) return;
      close();
      if (clientRef.current === client) dropClient(clientRef);
      setFailed(markers);
    };
    function request(operation, ...args) {
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error("Places index closed"));
          return;
        }
        const id = ++client.serial;
        pending.set(id, { resolve, reject });
        try {
          worker.postMessage({ id, operation, args });
        } catch (error) {
          pending.delete(id);
          reject(error);
        }
      });
    }
    const buildId = ++client.serial;
    client.building = true;
    worker.onerror = fail;
    worker.onmessage = ({ data }) => {
      if (data.id === buildId) {
        client.building = false;
        if (data.error) {
          fail();
          return;
        }
        if (!closed) {
          setActive({
            markers,
            index: {
              clusters: (bbox, zoom) => request("clusters", bbox, zoom),
              place: (cluster) => request("place", cluster),
              expansionZoom: (id) => request("expansionZoom", id),
            },
          });
        }
        return;
      }
      const response = pending.get(data.id);
      if (!response) return;
      pending.delete(data.id);
      if (data.error) response.reject(new Error(data.error));
      else response.resolve(data.value);
    };
    try {
      worker.postMessage({ id: buildId, operation: "build", args: [markers] });
    } catch {
      client.building = false;
      fail();
    }
    return close;
  }, [markers, useWorker]);

  useEffect(() => () => dropClient(clientRef), []);

  return useMemo(() => {
    if (useWorker && failed !== markers) return active?.markers === markers ? active.index : null;
    const index = buildPlacesIndex(markers);
    return {
      clusters: (bbox, zoom) => index.getClusters(bbox, zoom),
      place: (cluster) => clusterToPlace(cluster, index),
      expansionZoom: (id) => index.getClusterExpansionZoom(id),
    };
  }, [active, failed, markers, useWorker]);
}
