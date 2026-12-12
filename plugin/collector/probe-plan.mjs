import { setImmediate as yieldImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { tilebelt } from "../vendor/geo-libs.bundle.mjs";
import { createAreaRegion } from "./region.mjs";
import { AREA_PROBE_ESTIMATED_BYTES, areaPlanningMemoryBudget, assertAreaProbeResources, estimateAreaProbeResources, estimateAreaRegionProbeResources } from "./probe-resources.mjs";
import { AREA_LEGACY_PLANNER_VERSION, areaJobPlanIdentity } from "./request.mjs";
import { buildGsvCollectionPlan } from "./collection-plan.mjs";
import { collectorHost } from "./host.mjs";

const { tileToBBOX } = tilebelt;

const POINT_STRIDE = 4;
const CHECK_INTERVAL = 4_096;
const MATERIALIZE_BATCH_SIZE = 16_384;
const SEARCH_PROFILES = [undefined, "dense-geophoto", "legacy-wide-geophoto"];

class AreaProbePlanCancelledError extends Error {}

export async function prepareAreaProbePlan(request, { shouldCancel, onProgress, memoryBudgetBytes, host } = {}) {
  if (shouldCancel?.()) return cancelledPlan();
  const cancelBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const cancelFlag = new Int32Array(cancelBuffer);
  let settled = false;
  const worker = new Worker(new URL("./probe-plan-worker.mjs", import.meta.url), {
    workerData: { request, cancelBuffer, memoryBudgetBytes: areaPlanningMemoryBudget(memoryBudgetBytes) },
  });
  collectorHost(host).observeWorker(worker, "area-probe-plan", () => settled);
  return await new Promise((resolve, reject) => {
    let receivedResult = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(cancelTimer);
      resolve(result);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearInterval(cancelTimer);
      void worker.terminate();
      const failure = error instanceof Error ? error : new Error(String(error));
      failure.code ??= "AREA_PLANNING_FAILED";
      reject(failure);
    };
    const cancellationRequested = () => {
      if (settled || shouldCancel?.()) Atomics.store(cancelFlag, 0, 1);
      return Atomics.load(cancelFlag, 0) === 1;
    };
    const cancelTimer = setInterval(() => {
      try {
        cancellationRequested();
      } catch (error) {
        fail(error);
      }
    }, 25);
    const receive = async (message) => {
      if (settled) return;
      if (message.type === "error") {
        const error = Object.assign(new Error(message.message), { name: message.name ?? "Error" });
        if (typeof message.stack === "string") error.stack = message.stack;
        fail(Object.assign(error, { code: message.code, resourceEstimate: message.resourceEstimate }));
        return;
      }
      if (message.type === "progress") {
        onProgress?.(message.progress);
        cancellationRequested();
        return;
      }
      if (message.type !== "result") throw new Error("Unknown area planning worker message.");
      receivedResult = true;
      const plan = message.plan;
      if (plan.cancelled || cancellationRequested()) {
        finish(cancelledPlan(plan));
        return;
      }
      const encoded = plan.encodedPoints;
      if (!(encoded instanceof Float64Array) || encoded.length % POINT_STRIDE !== 0) {
        throw new Error("Area planning worker returned invalid coordinates.");
      }
      const totalPoints = encoded.length / POINT_STRIDE;
      const componentIndices = plan.componentIndices;
      if (componentIndices !== undefined && (!(componentIndices instanceof Uint32Array) || componentIndices.length !== totalPoints)) {
        throw new Error("Area planning worker returned invalid component indices.");
      }
      const points = new Array(totalPoints);
      for (let start = 0; start < totalPoints; start += MATERIALIZE_BATCH_SIZE) {
        if (cancellationRequested()) {
          finish(cancelledPlan(plan));
          return;
        }
        const end = Math.min(totalPoints, start + MATERIALIZE_BATCH_SIZE);
        for (let index = start; index < end; index += 1) {
          const offset = index * POINT_STRIDE;
          const point = { lat: encoded[offset], lng: encoded[offset + 1] };
          const profile = encoded[offset + 2];
          if (!Number.isInteger(profile) || profile < 0 || profile >= SEARCH_PROFILES.length) {
            throw new Error("Area planning worker returned an invalid search profile.");
          }
          if (profile) point.searchProfile = SEARCH_PROFILES[profile];
          if (encoded[offset + 3]) point.searchRadiusMeters = encoded[offset + 3];
          if (componentIndices) point.componentIndex = componentIndices[index];
          if (plan.unitIds) point.unitId = plan.unitIds[index];
          if (plan.tileCoordinates) {
            point.tileX = plan.tileCoordinates[index * 2];
            point.tileY = plan.tileCoordinates[index * 2 + 1];
          }
          points[index] = point;
        }
        onProgress?.({ stage: "materializing", processedCandidates: end, acceptedPoints: end, totalPoints });
        await yieldImmediate();
      }
      if (cancellationRequested()) {
        finish(cancelledPlan(plan));
        return;
      }
      finish({
        points,
        regionSummary: plan.regionSummary,
        probeSpacingMeters: plan.probeSpacingMeters,
        seedPointCount: plan.seedPointCount,
        probeDensity: plan.probeDensity,
        plannerVersion: plan.plannerVersion,
        geometryFingerprint: plan.geometryFingerprint,
        resourceEstimate: plan.resourceEstimate,
        collectionSummary: plan.collectionSummary,
        collectionPlannerVersion: plan.collectionPlannerVersion,
        collectionPlanFingerprint: plan.collectionPlanFingerprint,
        cancelled: false,
      });
    };
    worker.on("message", (message) => { void receive(message).catch(fail); });
    worker.once("error", fail);
    worker.once("exit", (code) => {
      if (code !== 0 || !receivedResult) fail(new Error(`Area planning worker exited without a complete plan (code ${code}).`));
    });
  });
}

export async function previewGsvCollectionPlan(request, { shouldCancel, host } = {}) {
  if (!request.collectionMode) throw new Error("预览需要明确的采集模式。");
  const plan = await prepareAreaProbePlan(request, { shouldCancel, host });
  if (plan.cancelled || shouldCancel?.()) return null;
  return {
    collectionMode: request.collectionMode,
    totalUnits: plan.points.length,
    collectionPlanFingerprint: request.collectionPlanFingerprint,
    summary: plan.collectionSummary,
    previewUnits: plan.points.slice(0, 1000).map((point) => ({
      unitId: point.unitId, lat: point.lat, lng: point.lng,
      ...(request.collectionMode === "tile" ? { bounds: tileToBBOX([point.tileX, point.tileY, 17]) } : {}),
    })),
  };
}

export function buildAreaProbePlan(request, { shouldCancel, onProgress, memoryBudgetBytes } = {}) {
  if (request.collectionMode) return buildGsvCollectionPlan(request, { shouldCancel, onProgress, memoryBudgetBytes });
  if (request.regionGeometry !== undefined) return buildRegionProbePlan(request, { shouldCancel, onProgress, memoryBudgetBytes });
  if (request.plannerVersion !== undefined && request.plannerVersion !== AREA_LEGACY_PLANNER_VERSION) {
    throw new Error(`不支持区域规划版本：${request.plannerVersion}`);
  }
  const { bounds, crawlingDistanceMeters, usesOfficialMetadata, usesStreetViewDownloadCompatibility, usesRecommendedHybrid } = request;
  if (!Number.isFinite(crawlingDistanceMeters) || crawlingDistanceMeters < 10) {
    throw new Error("crawlingDistanceMeters must be at least 10.");
  }
  const extent = coordinateExtents(bounds);
  const probeSpacingMeters = usesOfficialMetadata || usesStreetViewDownloadCompatibility
    ? crawlingDistanceMeters
    : coverageProbeSpacing(crawlingDistanceMeters, extent);
  const resourceEstimate = estimateAreaProbeResources(request, extent, probeSpacingMeters, areaPlanningMemoryBudget(memoryBudgetBytes));
  let regionSummary = null;
  let seedPointCount = 0;
  let processedCandidates = 0;
  let acceptedPoints = 0;
  let lastProgressAt = 0;
  const checkpoint = (stage, force = false) => {
    if (shouldCancel?.()) throw new AreaProbePlanCancelledError();
    const timestamp = Date.now();
    if (force || timestamp - lastProgressAt >= 250) {
      onProgress?.({ stage, processedCandidates, acceptedPoints, regionSummary, resourceEstimate });
      lastProgressAt = timestamp;
    }
  };
  const examined = (count) => {
    if ((count + 1) * AREA_PROBE_ESTIMATED_BYTES > resourceEstimate.memoryBudgetBytes) {
      assertAreaProbeResources({ ...resourceEstimate, estimatedPoints: count + 1,
        estimatedMemoryBytes: (count + 1) * AREA_PROBE_ESTIMATED_BYTES });
    }
    processedCandidates += 1;
    acceptedPoints = count;
    if (processedCandidates % CHECK_INTERVAL === 0) checkpoint("sampling");
  };
  try {
    checkpoint("estimating", true);
    assertAreaProbeResources(resourceEstimate);
    checkpoint("geometry", true);
    const region = createAreaRegion(bounds, { simplify: true });
    regionSummary = region.summary;
    checkpoint("sampling", true);
    let points = normalizeSeedPoints(request.seedPoints, region.originalContains, examined);
    seedPointCount = points.length;
    if (seedPointCount === 0) {
      if (request.seedPoints?.length) {
        Object.assign(resourceEstimate, estimateAreaProbeResources({ ...request, seedPoints: undefined }, extent,
          probeSpacingMeters, resourceEstimate.memoryBudgetBytes));
        checkpoint("estimating", true);
        assertAreaProbeResources(resourceEstimate);
      }
      if (usesOfficialMetadata) {
        points = buildAreaSamplePoints(bounds, extent, crawlingDistanceMeters, region.workingContains, examined);
      } else if (usesStreetViewDownloadCompatibility) {
        points = buildLegacyCoverageProbePoints(extent, crawlingDistanceMeters, region.workingContains, examined);
      } else {
        points = buildAreaSamplePoints(bounds, extent, probeSpacingMeters, region.workingContains, examined);
        if (usesRecommendedHybrid) {
          addRecommendedHybridProbes(points, extent, crawlingDistanceMeters, region.workingContains, examined, checkpoint);
        }
        checkpoint("ordering", true);
        points = spatiallyInterleavePoints(points, extent, checkpoint);
      }
    }
    acceptedPoints = points.length;
    checkpoint("ordering", true);
    const tileGroundMeters = (40_075_016.68557849 / 2 ** 17) * Math.cos(((extent.minLat + extent.maxLat) / 2) * Math.PI / 180);
    const estimatedCoverageTiles = Math.max(1, Math.ceil(regionSummary.originalAreaSquareMeters / tileGroundMeters ** 2));
    const probeDensity = { probeCount: points.length, estimatedCoverageTiles, warningMultiple: 4, excessive: points.length > estimatedCoverageTiles * 4 };
    return { encodedPoints: points.values(), regionSummary, probeSpacingMeters, seedPointCount, probeDensity, resourceEstimate,
      plannerVersion: AREA_LEGACY_PLANNER_VERSION, geometryFingerprint: request.geometryFingerprint, cancelled: false };
  } catch (error) {
    if (!(error instanceof AreaProbePlanCancelledError)) throw error;
    return { encodedPoints: new Float64Array(), regionSummary, probeSpacingMeters, seedPointCount, cancelled: true };
  }
}

function buildRegionProbePlan(request, { shouldCancel, onProgress, memoryBudgetBytes }) {
  const { crawlingDistanceMeters, usesOfficialMetadata, usesStreetViewDownloadCompatibility, usesRecommendedHybrid } = request;
  if (!Number.isFinite(crawlingDistanceMeters) || crawlingDistanceMeters < 10) throw new Error("crawlingDistanceMeters must be at least 10.");
  const identity = areaJobPlanIdentity(request);
  const memoryBudget = areaPlanningMemoryBudget(memoryBudgetBytes);
  let regionSummary = null;
  let resourceEstimate = null;
  let processedCandidates = 0;
  let acceptedPoints = 0;
  let retainedPoints = 0;
  let lastProgressAt = 0;
  let componentIndex = 0;
  const checkpoint = (stage, force = false) => {
    if (shouldCancel?.()) throw new AreaProbePlanCancelledError();
    const timestamp = Date.now();
    if (force || timestamp - lastProgressAt >= 250) {
      onProgress?.({ stage, processedCandidates, acceptedPoints, componentIndex, regionSummary, resourceEstimate });
      lastProgressAt = timestamp;
    }
  };
  const examined = (count) => {
    const estimatedMemoryBytes = (retainedPoints + count + 1) * AREA_PROBE_ESTIMATED_BYTES
      + (resourceEstimate?.estimatedGeometryBytes ?? 0) + (resourceEstimate?.estimatedCoverageBytes ?? 0);
    if (estimatedMemoryBytes > memoryBudget) assertAreaProbeResources({ estimatedPoints: retainedPoints + count + 1, estimatedMemoryBytes, memoryBudgetBytes: memoryBudget });
    processedCandidates += 1;
    acceptedPoints = retainedPoints + count;
    if (processedCandidates % CHECK_INTERVAL === 0) checkpoint("sampling");
  };
  try {
    checkpoint("geometry", true);
    const region = createAreaRegion(identity.regionGeometry, { simplify: false });
    regionSummary = region.summary;
    const components = region.components.map((component) => ({
      ...component,
      probeSpacingMeters: usesOfficialMetadata || usesStreetViewDownloadCompatibility
        ? crawlingDistanceMeters : coverageProbeSpacing(crawlingDistanceMeters, component.bounds),
      seeds: new ProbeCoordinates(),
      seedPointCount: 0,
    }));
    const seeds = normalizeSeedPoints(request.seedPoints, region.originalContains, examined);
    for (let index = 0; index < seeds.length; index += 1) {
      if (index % CHECK_INTERVAL === 0) checkpoint("seeds");
      const offset = index * POINT_STRIDE;
      const point = { lat: seeds.buffer[offset], lng: seeds.buffer[offset + 1] };
      const component = components.find((component) => component.originalContains(point));
      if (!component) throw new Error("种子坐标没有对应的有效区域。");
      component.seeds.push(point);
      component.seedPointCount += 1;
    }
    resourceEstimate = estimateAreaRegionProbeResources(request, components, memoryBudget);
    checkpoint("estimating", true);
    assertAreaProbeResources(resourceEstimate);
    const points = new ProbeCoordinates();
    const indices = [];
    const unique = new Set();
    let estimatedCoverageTiles = 0;
    let seedPointCount = 0;
    for (const component of components) {
      componentIndex = component.componentIndex;
      checkpoint("sampling", true);
      let componentPoints = component.seeds;
      seedPointCount += component.seedPointCount;
      if (!component.seedPointCount) {
        const outerBounds = component.geometry.coordinates[0].slice(0, -1).map(([lng, lat]) => ({ lat, lng }));
        componentPoints = usesStreetViewDownloadCompatibility
          ? buildLegacyCoverageProbePoints(component.bounds, crawlingDistanceMeters, component.originalContains, examined)
          : buildAreaSamplePoints(outerBounds, component.bounds, component.probeSpacingMeters, component.originalContains, examined, component.interiorPoint);
        if (!usesOfficialMetadata && !usesStreetViewDownloadCompatibility && usesRecommendedHybrid) {
          addRecommendedHybridProbes(componentPoints, component.bounds, crawlingDistanceMeters, component.originalContains, examined, checkpoint);
        }
        if (!componentPoints.length) componentPoints.push(component.interiorPoint, usesStreetViewDownloadCompatibility ? 2 : 0,
          usesStreetViewDownloadCompatibility ? Math.max(35, Math.round(crawlingDistanceMeters * 4)) : 0);
        if (!usesOfficialMetadata && !usesStreetViewDownloadCompatibility) {
          checkpoint("ordering", true);
          componentPoints = spatiallyInterleavePoints(componentPoints, component.bounds, checkpoint);
        }
      }
      for (let index = 0; index < componentPoints.length; index += 1) {
        if (index % CHECK_INTERVAL === 0) checkpoint("merging");
        const offset = index * POINT_STRIDE;
        const point = { lat: componentPoints.buffer[offset], lng: componentPoints.buffer[offset + 1] };
        if (!component.originalContains(point)) throw new Error("采样坐标超出原始区域。");
        const key = `${point.lat.toFixed(7)},${point.lng.toFixed(7)}`;
        if (unique.has(key)) continue;
        unique.add(key);
        points.push(point, componentPoints.buffer[offset + 2], componentPoints.buffer[offset + 3]);
        indices.push(componentIndex);
      }
      retainedPoints = points.length;
      acceptedPoints = retainedPoints;
      const tileGroundMeters = (40_075_016.68557849 / 2 ** 17)
        * Math.cos(((component.bounds.minLat + component.bounds.maxLat) / 2) * Math.PI / 180);
      estimatedCoverageTiles += Math.max(1, Math.ceil(component.summary.originalAreaSquareMeters / tileGroundMeters ** 2));
    }
    checkpoint("ordering", true);
    const probeSpacingMeters = components.reduce((spacing, component) => Math.min(spacing, component.probeSpacingMeters), Infinity);
    const probeDensity = { probeCount: points.length, estimatedCoverageTiles, warningMultiple: 4, excessive: points.length > estimatedCoverageTiles * 4 };
    return { encodedPoints: points.values(), componentIndices: Uint32Array.from(indices), regionSummary, probeSpacingMeters,
      seedPointCount, probeDensity, resourceEstimate, plannerVersion: identity.plannerVersion,
      geometryFingerprint: identity.geometryFingerprint, cancelled: false };
  } catch (error) {
    if (!(error instanceof AreaProbePlanCancelledError)) throw error;
    return { encodedPoints: new Float64Array(), componentIndices: new Uint32Array(), regionSummary,
      probeSpacingMeters: 0, seedPointCount: 0, plannerVersion: identity.plannerVersion,
      geometryFingerprint: identity.geometryFingerprint, cancelled: true };
  }
}

function cancelledPlan(plan = {}) {
  return {
    points: [],
    regionSummary: plan.regionSummary ?? null,
    probeSpacingMeters: plan.probeSpacingMeters ?? 0,
    seedPointCount: plan.seedPointCount ?? 0,
    plannerVersion: plan.plannerVersion,
    geometryFingerprint: plan.geometryFingerprint,
    cancelled: true,
  };
}

class ProbeCoordinates {
  constructor(capacity = 4_096) {
    this.buffer = new Float64Array(capacity * POINT_STRIDE);
    this.length = 0;
  }

  push(point, profile = 0, radius = 0) {
    if ((this.length + 1) * POINT_STRIDE > this.buffer.length) {
      const expanded = new Float64Array(Math.max(POINT_STRIDE, this.buffer.length * 2));
      expanded.set(this.buffer);
      this.buffer = expanded;
    }
    const offset = this.length * POINT_STRIDE;
    this.buffer[offset] = point.lat;
    this.buffer[offset + 1] = point.lng;
    this.buffer[offset + 2] = profile;
    this.buffer[offset + 3] = radius;
    this.length += 1;
  }

  key(index) {
    const offset = index * POINT_STRIDE;
    return `${this.buffer[offset]},${this.buffer[offset + 1]}`;
  }

  values() {
    return this.buffer.subarray(0, this.length * POINT_STRIDE);
  }
}

function normalizeSeedPoints(value, contains, examined) {
  const points = new ProbeCoordinates();
  if (!Array.isArray(value)) return points;
  const unique = new Set();
  for (const item of value) {
    examined(points.length);
    const lat = Number(item.lat);
    const lng = Number(item.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const point = { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
    if (!contains(point)) continue;
    const key = `${point.lat},${point.lng}`;
    if (unique.has(key)) continue;
    unique.add(key);
    points.push(point);
  }
  return points;
}

function coverageProbeSpacing(distanceMeters, { minLat, maxLat }) {
  const midLat = (minLat + maxLat) / 2;
  const tileGroundMeters = 305.7 * Math.cos((midLat * Math.PI) / 180);
  const spacing = Math.max(25, Math.min(240, distanceMeters / 13));
  return Math.max(20, Math.min(spacing, tileGroundMeters * 0.6));
}

function addRecommendedHybridProbes(points, extent, distanceMeters, contains, examined, checkpoint) {
  const unique = new Set();
  for (let index = 0; index < points.length; index += 1) {
    points.buffer[index * POINT_STRIDE + 2] = 1;
    unique.add(points.key(index));
    if (index % CHECK_INTERVAL === 0) checkpoint("sampling");
  }
  const supplemental = buildLegacyCoverageProbePoints(extent, distanceMeters, contains, examined);
  for (let index = 0; index < supplemental.length; index += 1) {
    if (index % CHECK_INTERVAL === 0) checkpoint("sampling");
    const key = supplemental.key(index);
    if (unique.has(key)) continue;
    unique.add(key);
    const offset = index * POINT_STRIDE;
    points.push({ lat: supplemental.buffer[offset], lng: supplemental.buffer[offset + 1] },
      supplemental.buffer[offset + 2], supplemental.buffer[offset + 3]);
  }
}

function buildLegacyCoverageProbePoints({ minLat, maxLat, minLng, maxLng }, distanceMeters, contains, examined) {
  const baseStep = distanceMeters / 100_000;
  const unique = new Set();
  const points = new ProbeCoordinates();
  for (const multiplier of [256, 128, 64, 32, 16, 8, 4, 2, 1]) {
    const step = baseStep * multiplier;
    for (let lat = minLat; lat < maxLat; lat += step) {
      for (let lng = minLng; lng < maxLng; lng += step) {
        examined(points.length);
        const point = { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
        const key = `${point.lat},${point.lng}`;
        if (!contains(point) || unique.has(key)) continue;
        unique.add(key);
        points.push(point, 2, Math.max(35, Math.round(distanceMeters * 4)));
      }
    }
  }
  return points;
}

function buildAreaSamplePoints(bounds, { minLat, maxLat, minLng, maxLng }, distanceMeters, contains, examined, interiorPoint) {
  const midLat = (minLat + maxLat) / 2;
  const latStep = distanceMeters / 111_320;
  const lngStep = distanceMeters / Math.max(1, 111_320 * Math.cos((midLat * Math.PI) / 180));
  const points = new ProbeCoordinates();
  // 网格始终从原始范围起点累计坐标，保持已有 checkpoint 的坐标键。
  for (let lat = minLat; lat <= maxLat + latStep / 2; lat += latStep) {
    for (let lng = minLng; lng <= maxLng + lngStep / 2; lng += lngStep) {
      examined(points.length);
      const point = { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
      if (point.lat < minLat || point.lat > maxLat || point.lng < minLng || point.lng > maxLng) continue;
      if (contains(point)) points.push(point);
    }
  }
  if (points.length === 0) {
    points.push(interiorPoint ?? bounds.reduce((acc, point) => ({
      lat: acc.lat + point.lat / bounds.length,
      lng: acc.lng + point.lng / bounds.length,
    }), { lat: 0, lng: 0 }));
  }
  return points;
}

function spatiallyInterleavePoints(points, { minLat, maxLat, minLng, maxLng }, checkpoint) {
  if (points.length <= 2) return points;
  const latSpan = Math.max(1e-9, maxLat - minLat);
  const lngSpan = Math.max(1e-9, maxLng - minLng);
  const keys = new Uint32Array(points.length);
  const order = new Uint32Array(points.length);
  for (let index = 0; index < points.length; index += 1) {
    if (index % CHECK_INTERVAL === 0) checkpoint("ordering");
    const offset = index * POINT_STRIDE;
    const y = Math.max(0, Math.min(65535, Math.floor(((points.buffer[offset] - minLat) / latSpan) * 65535)));
    const x = Math.max(0, Math.min(65535, Math.floor(((points.buffer[offset + 1] - minLng) / lngSpan) * 65535)));
    keys[index] = spatialHash(x, y, index);
    order[index] = index;
  }
  let comparisons = 0;
  order.sort((left, right) => {
    comparisons += 1;
    if (comparisons % CHECK_INTERVAL === 0) checkpoint("ordering");
    return keys[left] - keys[right] || left - right;
  });
  const sorted = new ProbeCoordinates(points.length);
  for (let index = 0; index < order.length; index += 1) {
    if (index % CHECK_INTERVAL === 0) checkpoint("ordering");
    const offset = order[index] * POINT_STRIDE;
    sorted.push({ lat: points.buffer[offset], lng: points.buffer[offset + 1] },
      points.buffer[offset + 2], points.buffer[offset + 3]);
  }
  return sorted;
}

function spatialHash(x, y, salt = 0) {
  let value = ((x * 73856093) ^ (y * 19349663) ^ (salt * 83492791)) >>> 0;
  value ^= value >>> 16;
  value = Math.imul(value, 2246822507) >>> 0;
  value ^= value >>> 13;
  value = Math.imul(value, 3266489909) >>> 0;
  return (value ^ (value >>> 16)) >>> 0;
}

function coordinateExtents(points) {
  if (!Array.isArray(points) || points.length < 3) throw new Error("boundsCoordinates must contain at least three points.");
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let minLng = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    const lat = Number(point?.lat);
    const lng = Number(point?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error("boundsCoordinates contains an invalid coordinate.");
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
    minLng = Math.min(minLng, lng);
    maxLng = Math.max(maxLng, lng);
  }
  return { minLat, maxLat, minLng, maxLng };
}
