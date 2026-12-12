// GSV area strategies, search modes, filters and probe grids (from
// service-runtime/area/geo.js, M5). Source-neutral point helpers are in the SDK geo toolkit.
import { buildAreaSamplePoints, coordinateExtents, pointInPolygon } from "../../../sdk/node/src/geo.mjs";

export const AREA_STRATEGY_VERSION = "p2.2";
export const AREA_STRATEGY_MODES = ["fast-geophoto", "dense-rpc-grid", "official-metadata", "hybrid", "custom"];

export const AREA_RESULT_PREVIEW_LIMIT = 5_000;

export function normalizeDistance(value) {
  const distance = Number(value ?? 463);
  if (!Number.isFinite(distance) || distance < 10) throw new Error("crawlingDistanceMeters must be at least 10.");
  return Math.min(5000, distance);
}

export function normalizeAreaFilters(value = {}) {
  return {
    date: {
      from: String(value.date?.from ?? ""),
      to: String(value.date?.to ?? ""),
    },
    copyright: String(value.copyright ?? ""),
    sampleSize: Math.max(0, Math.floor(Number(value.sampleSize ?? 0))),
    includeOutOfBounds: value.includeOutOfBounds === true,
  };
}

export function normalizeAreaSearchMode(value) {
  const mode = String(value ?? "geophoto").toLowerCase();
  return ["geophoto", "rpc", "race"].includes(mode) ? mode : "geophoto";
}

export function normalizeAreaStrategy(value) {
  const strategy = String(value ?? "fast-geophoto").toLowerCase();
  if (strategy === "dense-rpc-probe") return "dense-rpc-grid";
  if (strategy === "metadata-grid") return "official-metadata";
  if (strategy === "hybrid-race-probe") return "hybrid";
  return AREA_STRATEGY_MODES.includes(strategy) ? strategy : "fast-geophoto";
}

export function strategyFromLegacyOptions(requestOptions = {}, defaultSearchMode = "geophoto") {
  if (String(requestOptions.searchType ?? "") === "METADATA_GRID") return "official-metadata";
  const searchMode = normalizeAreaSearchMode(requestOptions.searchMode ?? defaultSearchMode);
  if (searchMode === "rpc") return "dense-rpc-grid";
  if (searchMode === "race") return "hybrid";
  return "fast-geophoto";
}

export function resolveAreaStrategy(strategy, requestOptions = {}, defaultSearchMode = "geophoto") {
  if (strategy === "official-metadata") {
    return { searchType: "METADATA_GRID", searchMode: "metadata" };
  }
  if (strategy === "dense-rpc-grid") {
    return { searchType: "SVV_TILE_RPC_PHOTO", searchMode: "rpc" };
  }
  if (strategy === "hybrid") {
    return { searchType: "SVV_TILE_RPC_PHOTO", searchMode: "geophoto" };
  }
  if (strategy === "custom") {
    return {
      searchType: String(requestOptions.searchType ?? "SVV_TILE_RPC_PHOTO"),
      searchMode: normalizeAreaSearchMode(requestOptions.searchMode ?? defaultSearchMode),
    };
  }
  return { searchType: "SVV_TILE_RPC_PHOTO", searchMode: "geophoto" };
}

export function strategyForSearchMode(searchMode) {
  if (searchMode === "rpc") return "dense-rpc-probe";
  if (searchMode === "race") return "hybrid-race-probe";
  return "fast-geophoto";
}

export function normalizeSeedPoints(value, bounds) {
  if (!Array.isArray(value)) return [];
  const unique = new Set();
  const points = [];
  for (const item of value) {
    const lat = Number(item.lat);
    const lng = Number(item.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const point = { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
    if (!pointInPolygon(point, bounds)) continue;
    const key = `${point.lat},${point.lng}`;
    if (unique.has(key)) continue;
    unique.add(key);
    points.push(point);
  }
  return points;
}

export function coverageProbeSpacing(distanceMeters) {
  // Legacy geometry kept for small inputs; the upper clamp is raised so huge areas can use a coarse
  // grid. The tile backend enumerates the full ~300 m tile per probe, so up to ~240 m is lossless.
  return Math.max(25, Math.min(240, distanceMeters / 13));
}

export function buildCoverageProbePoints(bounds, distanceMeters) {
  // The coverage-tile backend returns the full panorama list of one zoom-17 tile per probe, so the
  // grid only needs to touch every tile. Tile ground size shrinks with latitude (~306 m at the
  // equator, ~214 m at 45°), so cap the spacing below the tile size to stay tile-complete.
  const { minLat, maxLat } = coordinateExtents(bounds, "boundsCoordinates");
  const midLat = (minLat + maxLat) / 2;
  const tileGroundMeters = 305.7 * Math.cos((midLat * Math.PI) / 180);
  const spacing = Math.max(20, Math.min(coverageProbeSpacing(distanceMeters), tileGroundMeters * 0.6));
  return buildAreaSamplePoints(bounds, spacing);
}

export function buildRecommendedHybridProbePoints(bounds, distanceMeters) {
  const dense = buildCoverageProbePoints(bounds, distanceMeters).map((point) => ({
    ...point,
    searchProfile: "dense-geophoto",
  }));
  const unique = new Set(dense.map((point) => `${point.lat},${point.lng}`));
  const supplemental = buildLegacyCoverageProbePoints(bounds, distanceMeters)
    .filter((point) => {
      const key = `${point.lat},${point.lng}`;
      if (unique.has(key)) return false;
      unique.add(key);
      return true;
    });
  return dense.concat(supplemental);
}

export function buildLegacyCoverageProbePoints(bounds, distanceMeters) {
  const { minLat, maxLat, minLng, maxLng } = coordinateExtents(bounds, "boundsCoordinates");
  const baseStep = distanceMeters / 100_000;
  const unique = new Set();
  const points = [];
  for (const multiplier of [256, 128, 64, 32, 16, 8, 4, 2, 1]) {
    const step = baseStep * multiplier;
    for (let lat = minLat; lat < maxLat; lat += step) {
      for (let lng = minLng; lng < maxLng; lng += step) {
        const point = { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
        const key = `${point.lat},${point.lng}`;
        if (!pointInPolygon(point, bounds) || unique.has(key)) continue;
        unique.add(key);
        points.push({
          ...point,
          searchProfile: "legacy-wide-geophoto",
          searchRadiusMeters: Math.max(35, Math.round(distanceMeters * 4)),
        });
      }
    }
  }
  return points;
}

/** A probe's journal key: its query unit, or its position, search profile and radius. */
export function areaProbeKey(point) {
  if (point.unitId) return point.unitId;
  return [
    Number(point?.lat).toFixed(7),
    Number(point?.lng).toFixed(7),
    String(point?.searchProfile ?? ""),
    String(point?.searchRadiusMeters ?? ""),
  ].join(":");
}
