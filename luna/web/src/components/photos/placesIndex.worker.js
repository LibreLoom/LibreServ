import { buildPlacesIndex, clusterToPlace } from "./placesIndex.js";

let index;
let placeCache = new Map();
const PLACE_CACHE_LIMIT = 64;

self.onmessage = ({ data }) => {
  const { id, operation, args } = data;
  try {
    if (operation === "build") {
      index = buildPlacesIndex(args[0]);
      placeCache = new Map();
      self.postMessage({ id });
      return;
    }
    let value;
    switch (operation) {
      case "clusters":
        value = index.getClusters(args[0], args[1]);
        break;
      case "place": {
        const cluster = args[0];
        if (cluster.properties.cluster) {
          if (placeCache.has(cluster.id)) {
            value = placeCache.get(cluster.id);
            break;
          }
          value = clusterToPlace(cluster, index);
          if (placeCache.size >= PLACE_CACHE_LIMIT) {
            placeCache.delete(placeCache.keys().next().value);
          }
          placeCache.set(cluster.id, value);
        } else {
          value = clusterToPlace(cluster, index);
        }
        break;
      }
      case "expansionZoom":
        value = index.getClusterExpansionZoom(args[0]);
        break;
      default:
        throw new Error("Unknown Places index operation");
    }
    self.postMessage({ id, value });
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  }
};
