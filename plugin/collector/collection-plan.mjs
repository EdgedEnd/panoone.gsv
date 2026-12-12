import { GeoJSONReader, Coordinate, Envelope, STRtree, RectangleLineIntersector } from "../../../sdk/node/src/vendor/jsts.bundle.mjs";
import { parseRegionGeometry } from "../../../sdk/node/src/geo.mjs";
import { proj4, tilebelt } from "../vendor/geo-libs.bundle.mjs";

import { createAreaRegion } from "./region.mjs";
import { AREA_PROBE_ESTIMATED_BYTES, areaPlanningMemoryBudget, assertAreaProbeResources } from "./probe-resources.mjs";

const ZOOM = 17;
const MAX_LATITUDE = 85.0511287798066;
class CollectionPlanningCancelled extends Error {}

export function buildGsvCollectionPlan(request, { shouldCancel, onProgress, memoryBudgetBytes } = {}) {
  const geometry = parseRegionGeometry(request.regionGeometry ?? request.boundsCoordinates ?? request.bounds);
  const region = createAreaRegion(geometry, { simplify: false });
  const budget = areaPlanningMemoryBudget(memoryBudgetBytes);
  const reader = new GeoJSONReader();
  const selected = new Map();
  const candidates = new Set();
  const componentPlans = [];
  const geometryBytes = region.summary.originalVertexCount * 512;
  let examined = 0;
  let lastProgress = 0;
  const checkpoint = (estimatedPoints = selected.size + candidates.size) => {
    if (shouldCancel?.()) throw new CollectionPlanningCancelled();
    assertAreaProbeResources({ estimatedPoints, estimatedMemoryBytes: estimatedPoints * AREA_PROBE_ESTIMATED_BYTES + geometryBytes, memoryBudgetBytes: budget });
    if (Date.now() - lastProgress >= 250) {
      lastProgress = Date.now();
      onProgress?.({ stage: request.collectionMode === "tile" ? "tiles" : "sampling", processedCandidates: examined,
        acceptedPoints: selected.size, regionSummary: region.summary });
    }
  };
  const addSample = (point, componentIndex) => {
    if (!region.originalContains(point)) return;
    const lat = Number(point.lat.toFixed(7));
    const lng = Number(point.lng.toFixed(7));
    if (!region.originalContains({ lat, lng })) return;
    const unitId = `sample:${lat.toFixed(7)},${lng.toFixed(7)}`;
    selected.set(unitId, { lat, lng, unitId, componentIndex, searchRadiusMeters: request.searchRadiusMeters });
  };
  try {
    checkpoint();
    if (request.collectionMode === "sample" && request.seedPoints !== undefined) {
      if (!Array.isArray(request.seedPoints) || request.seedPoints.length === 0) throw new Error("提供的采样点列表为空。");
      for (const point of request.seedPoints) {
        if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng) || Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) {
          throw new Error("采样点包含无效的经纬度。");
        }
        const component = region.components.find(item => item.originalContains(point));
        if (component) addSample(point, component.componentIndex);
        examined += 1;
        if (examined % 4096 === 0) checkpoint();
      }
    } else {
      for (const component of region.components) {
        const { minLat, maxLat, minLng, maxLng } = component.bounds;
        const latitude = (minLat + maxLat) / 2;
        if (request.collectionMode === "tile") {
          if (minLat < -MAX_LATITUDE || maxLat > MAX_LATITUDE) throw new Error("瓦片采集范围超出 Web Mercator 支持的纬度。");
          const tileWidthMeters = 40_075_016.68557849 / 2 ** ZOOM * Math.cos(latitude * Math.PI / 180);
          const tileStride = Math.max(1, Math.round(request.samplingIntervalMeters / tileWidthMeters));
          const [left, top] = tilebelt.pointToTile(minLng, maxLat, ZOOM);
          const [right, bottom] = tilebelt.pointToTile(Math.min(maxLng, 180 - 1e-10), minLat, ZOOM);
          checkpoint((right - left + 1) * (bottom - top + 1) + selected.size + candidates.size);
          const boundary = new STRtree();
          for (const ring of component.geometry.coordinates) {
            for (let index = 1; index < ring.length; index += 1) {
              const start = new Coordinate(...ring[index - 1]);
              const end = new Coordinate(...ring[index]);
              boundary.insert(new Envelope(start, end), { start, end });
            }
          }
          boundary.build();
          const groups = new Map();
          let componentCandidates = 0;
          for (let y = top; y <= bottom; y += 1) {
            for (let x = left; x <= right; x += 1) {
              examined += 1;
              if (examined % 4096 === 0) checkpoint();
              const tile = [x, y, ZOOM];
              const [west, south, east, north] = tilebelt.tileToBBOX(tile);
              const center = { lat: (south + north) / 2, lng: (west + east) / 2 };
              if (!component.originalContains(center)) {
                const envelope = new Envelope(west, east, south, north);
                const intersector = new RectangleLineIntersector(envelope);
                const segments = boundary.query(envelope).toArray();
                if (!segments.some(segment => intersector.intersects(segment.start, segment.end))) continue;
              }
              const unitId = `tile:${ZOOM}/${x}/${y}`;
              candidates.add(unitId);
              componentCandidates += 1;
              const point = { ...center,
                tileX: x, tileY: y, unitId, componentIndex: component.componentIndex, searchRadiusMeters: 0 };
              if (tileStride === 1) selected.set(unitId, point);
              else {
                const blockX = Math.floor(x / tileStride);
                const blockY = Math.floor(y / tileStride);
                const groupId = `${blockX}/${blockY}`;
                const distance = (x + 0.5 - (blockX + 0.5) * tileStride) ** 2
                  + (y + 0.5 - (blockY + 0.5) * tileStride) ** 2;
                const previous = groups.get(groupId);
                if (!previous || distance < previous.distance || distance === previous.distance && unitId < previous.point.unitId) {
                  groups.set(groupId, { point, distance });
                }
              }
            }
          }
          for (const { point } of groups.values()) selected.set(point.unitId, point);
          componentPlans.push({ componentIndex: component.componentIndex, tileStride, tileWidthMeters,
            effectiveSpacingMeters: tileStride * tileWidthMeters, candidateTiles: componentCandidates });
        } else {
          const projectionDefinition = `+proj=aeqd +lat_0=${latitude} +lon_0=${(minLng + maxLng) / 2} +datum=WGS84 +units=m +no_defs`;
          const projection = proj4("EPSG:4326", projectionDefinition);
          const projected = reader.read({ type: "Polygon", coordinates: component.geometry.coordinates.map(ring =>
            ring.map(coordinate => projection.forward(coordinate))) });
          const envelope = projected.getEnvelopeInternal();
          const spacing = request.samplingIntervalMeters;
          const firstX = Math.ceil(envelope.getMinX() / spacing) * spacing;
          const firstY = Math.ceil(envelope.getMinY() / spacing) * spacing;
          const columns = Math.max(0, Math.floor((envelope.getMaxX() - firstX) / spacing) + 1);
          const rows = Math.max(0, Math.floor((envelope.getMaxY() - firstY) / spacing) + 1);
          checkpoint(columns * rows + selected.size);
          const before = selected.size;
          for (let y = 0; y < rows; y += 1) {
            for (let x = 0; x < columns; x += 1) {
              const [lng, lat] = projection.inverse([firstX + x * spacing, firstY + y * spacing]);
              addSample({ lat, lng }, component.componentIndex);
              examined += 1;
              if (examined % 4096 === 0) checkpoint();
            }
          }
          if (selected.size === before) addSample(component.interiorPoint, component.componentIndex);
          componentPlans.push({ componentIndex: component.componentIndex, projection: projectionDefinition, gridOrigin: [firstX, firstY] });
        }
      }
    }
    checkpoint();
    if (request.collectionMode === "sample" && !selected.size) throw new Error("当前区域内没有可用的采样点，请调整区域或采样点坐标。");
    const units = [...selected.values()].sort((first, second) => first.unitId < second.unitId ? -1 : first.unitId > second.unitId ? 1 : 0);
    const encodedPoints = new Float64Array(units.length * 4);
    const tileCoordinates = request.collectionMode === "tile" ? new Uint32Array(units.length * 2) : undefined;
    units.forEach((unit, index) => {
      encodedPoints.set([unit.lat, unit.lng, 0, unit.searchRadiusMeters], index * 4);
      if (tileCoordinates) tileCoordinates.set([unit.tileX, unit.tileY], index * 2);
    });
    return { encodedPoints, tileCoordinates, unitIds: units.map(unit => unit.unitId),
      componentIndices: Uint32Array.from(units.map(unit => unit.componentIndex)),
      regionSummary: region.summary, probeSpacingMeters: request.samplingIntervalMeters,
      seedPointCount: request.seedPoints?.length ?? 0, plannerVersion: request.plannerVersion,
      geometryFingerprint: request.geometryFingerprint, collectionPlannerVersion: request.collectionPlannerVersion,
      collectionPlanFingerprint: request.collectionPlanFingerprint,
      collectionSummary: { mode: request.collectionMode, plannedUnits: units.length,
        requestedSpacingMeters: request.samplingIntervalMeters, probeSpacingMeaning: "target",
        candidateTiles: request.collectionMode === "tile" ? candidates.size : null,
        selectedTiles: request.collectionMode === "tile" ? units.length : null,
        allTilesSelected: request.collectionMode === "tile" ? candidates.size === units.length : null,
        searchRadiusMeters: request.searchRadiusMeters, components: componentPlans }, cancelled: false };
  } catch (error) {
    if (!(error instanceof CollectionPlanningCancelled)) throw error;
    return { encodedPoints: new Float64Array(), unitIds: [], regionSummary: region.summary,
      probeSpacingMeters: request.samplingIntervalMeters, seedPointCount: 0, cancelled: true };
  }
}
