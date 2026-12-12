import { getHeapStatistics } from "node:v8";

// 包含坐标对象、排序、去重、调度和覆盖统计同时存在时的内存。
export const AREA_PROBE_ESTIMATED_BYTES = 1_024;

export function areaPlanningMemoryBudget(requestedBytes) {
  const heap = getHeapStatistics();
  const availableBytes = Math.max(0, Math.min(process.availableMemory(), heap.heap_size_limit - heap.used_heap_size));
  const automaticBudget = Math.floor(availableBytes * 0.4);
  if (requestedBytes === undefined) return automaticBudget;
  if (!Number.isSafeInteger(requestedBytes) || requestedBytes <= 0) throw new Error("采样规划内存预算必须是正整数。");
  return Math.min(requestedBytes, automaticBudget);
}

export function estimateAreaProbeResources(request, extent, spacingMeters, memoryBudgetBytes) {
  const { minLat, maxLat, minLng, maxLng } = extent;
  const gridCount = (latStep, lngStep, inclusive) => {
    const extra = inclusive ? 1 : 0;
    return Math.max(1, Math.ceil((maxLat - minLat) / latStep) + extra)
      * Math.max(1, Math.ceil((maxLng - minLng) / lngStep) + extra);
  };
  const denseCount = gridCount(spacingMeters / 111_320,
    spacingMeters / Math.max(1, 111_320 * Math.cos(((minLat + maxLat) / 2) * Math.PI / 180)), true);
  const legacyCount = gridCount(request.crawlingDistanceMeters / 100_000, request.crawlingDistanceMeters / 100_000, false);
  const estimatedPoints = request.seedPoints?.length > 0 ? request.seedPoints.length
    : request.usesOfficialMetadata ? denseCount
      : request.usesStreetViewDownloadCompatibility ? legacyCount
        : denseCount + (request.usesRecommendedHybrid ? legacyCount : 0);
  return { estimatedPoints, estimatedMemoryBytes: estimatedPoints * AREA_PROBE_ESTIMATED_BYTES,
    memoryBudgetBytes, estimateKind: "bounding-grid-upper-bound" };
}

export function estimateAreaRegionProbeResources(request, components, memoryBudgetBytes) {
  const estimatedPoints = components.reduce((total, component) => {
    const estimate = estimateAreaProbeResources({ ...request, seedPoints: undefined }, component.bounds,
      component.probeSpacingMeters, memoryBudgetBytes);
    return total + (component.seedPointCount > 0 ? component.seedPointCount : estimate.estimatedPoints);
  }, 0);
  const estimatedGeometryBytes = components.reduce((total, component) => total + component.summary.originalVertexCount * 512, 0);
  const estimatedCoverageBytes = components.length * 4_096 * 256;
  return {
    estimatedPoints,
    estimatedMemoryBytes: estimatedPoints * AREA_PROBE_ESTIMATED_BYTES + estimatedGeometryBytes + estimatedCoverageBytes,
    estimatedGeometryBytes,
    estimatedCoverageBytes,
    componentCount: components.length,
    memoryBudgetBytes,
    estimateKind: "component-grid-upper-bound",
  };
}

export function assertAreaProbeResources(estimate) {
  if (estimate.estimatedMemoryBytes <= estimate.memoryBudgetBytes) return;
  const mib = (bytes) => Math.ceil(bytes / 1024 ** 2).toLocaleString("en-US");
  throw Object.assign(new Error(`当前区域预计最多产生 ${estimate.estimatedPoints.toLocaleString("en-US")} 个采样点，`
    + `规划及后续统计预计需要 ${mib(estimate.estimatedMemoryBytes)} MiB 内存，当前预算为 ${mib(estimate.memoryBudgetBytes)} MiB。请增大采样间隔或缩小区域面积。`),
  { code: "AREA_PLANNING_MEMORY_LIMIT", resourceEstimate: estimate });
}
