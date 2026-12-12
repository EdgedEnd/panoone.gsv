import { GeoJSONReader, IndexedPointInAreaLocator, Coordinate, Location, OverlayOp } from "../../../sdk/node/src/vendor/jsts.bundle.mjs";
import { setImmediate as yieldExecution } from "node:timers/promises";
import { parseRegionGeometry, regionPolygons } from "../../../sdk/node/src/geo.mjs";
import { classifyAreaCoverageGaps } from "./gap-classifier.mjs";

export const AREA_COVERAGE_QA_SCHEMA_VERSION = 1;
export const AREA_COVERAGE_QA_GENERATOR_VERSION = "p6.3-probe-cell-summary-v1";

const METERS_PER_LATITUDE_DEGREE = 111_320;
const DEFAULT_MAX_CELLS = 4_096;
const MIN_BASE_CELL_SIZE_METERS = 200;
const MAX_BASE_CELL_SIZE_METERS = 1_000;

export function createAreaCoverageQaAccumulator(options) {
  const initialization = initializeAreaCoverageQa(options);
  let step = initialization.next();
  while (!step.done) step = initialization.next();
  return step.value;
}

export async function prepareAreaCoverageQaAccumulator(options, { shouldCancel, onProgress } = {}) {
  if (shouldCancel?.()) return null;
  const initialization = initializeAreaCoverageQa(options);
  let step = initialization.next();
  while (!step.done) {
    onProgress?.({ stage: "coverage", processedCandidates: step.value, totalPoints: options.probes.length });
    await yieldExecution();
    if (shouldCancel?.()) {
      initialization.return();
      return null;
    }
    step = initialization.next();
  }
  return step.value;
}

function* initializeAreaCoverageQa({
  boundsCoordinates,
  regionGeometry,
  classificationGeometry,
  probes,
  probeSpacingMeters,
  maxCells = DEFAULT_MAX_CELLS,
  outdoorOnly = false,
}) {
  if (regionGeometry) return yield* initializeRegionCoverageQa({ regionGeometry, probes, probeSpacingMeters, maxCells, outdoorOnly });
  if (!Array.isArray(probes)) throw new Error("probes must be an array");
  const plannedProbes = probes.slice();
  const extent = resolveExtent(boundsCoordinates, plannedProbes);
  const grid = createGrid(extent, probeSpacingMeters, maxCells);
  const coverageGeometry = classificationGeometry ? new GeoJSONReader().read(classificationGeometry) : null;
  const cellIntersections = new Map();
  const cells = new Map();
  const plannedProbeCells = new WeakMap();
  const completedProbeObjects = new WeakSet();
  const distinctAcceptedPanoIds = new Set();
  const totals = createCounters(plannedProbes.length);
  const coordinateKeys = new Set();

  for (let index = 0; index < plannedProbes.length; index += 1) {
    const probe = plannedProbes[index];
    if (!probe || typeof probe !== "object") throw new Error("probes contains an invalid coordinate");
    const point = normalizePoint(probe, "probe");
    const key = pointKey(point);
    if (coordinateKeys.has(key)) throw new Error(`Duplicate coverage QA probe at ${key}`);
    coordinateKeys.add(key);
    const position = coverageGeometry ? regionGridPosition(point, grid, coverageGeometry, cellIntersections) : gridPosition(point, grid);
    const cellKey = `${position.row}:${position.column}`;
    const cell = cells.get(cellKey) ?? createCell(position.row, position.column);
    cell.plannedProbes += 1;
    cells.set(cellKey, cell);
    plannedProbeCells.set(probe, cell);
    if ((index + 1) % 4096 === 0) yield index + 1;
  }
  coordinateKeys.clear();

  function recordProbe(point, observation = {}) {
    const normalizedPoint = normalizePoint(point, "probe");
    const key = pointKey(normalizedPoint);
    if (!plannedProbeCells.has(point)) throw new Error(`Coverage QA probe was not planned: ${key}`);
    if (completedProbeObjects.has(point)) throw new Error(`Coverage QA probe was recorded twice: ${key}`);

    const normalized = normalizeObservation(observation);
    const cell = plannedProbeCells.get(point);
    completedProbeObjects.add(point);
    applyObservation(totals, normalized, distinctAcceptedPanoIds);
    applyObservation(cell, normalized, cell.distinctAcceptedPanoIds);
  }

  function recordAllRemainingAsFailed() {
    for (const probe of plannedProbes) {
      if (!completedProbeObjects.has(probe)) recordProbe(probe, { status: "failed" });
    }
  }

  function recordResumedProbe(point) {
    if (!plannedProbeCells.has(point) || completedProbeObjects.has(point)) throw new Error("恢复探测点的统计状态无效。");
    completedProbeObjects.add(point);
    const cell = plannedProbeCells.get(point);
    totals.checkedProbes += 1;
    totals.completedProbes += 1;
    cell.checkedProbes += 1;
    cell.completedProbes += 1;
  }

  function snapshot() {
    const cellRecords = [...cells.values()]
      .sort((left, right) => left.row - right.row || left.column - right.column)
      .map(serializeCell);
    const cellGrid = {
      ...grid,
      populatedCells: cellRecords.length,
    };
    return {
      schemaVersion: AREA_COVERAGE_QA_SCHEMA_VERSION,
      generatorVersion: AREA_COVERAGE_QA_GENERATOR_VERSION,
      probeSummary: serializeCounters(totals, distinctAcceptedPanoIds),
      cellGrid,
      cells: cellRecords,
      gapClassification: classifyAreaCoverageGaps({
        cellGrid,
        cells: cellRecords,
        boundsCoordinates,
        ...(classificationGeometry ? { regionGeometry: classificationGeometry } : {}),
        outdoorOnly,
      }),
    };
  }

  return {
    recordProbe,
    recordResumedProbe,
    recordAllRemainingAsFailed,
    snapshot,
  };
}

function* initializeRegionCoverageQa({ regionGeometry, probes, probeSpacingMeters, maxCells, outdoorOnly }) {
  if (!Array.isArray(probes)) throw new Error("探测点需要使用数组。");
  const geometry = parseRegionGeometry(regionGeometry);
  const polygons = regionPolygons(geometry);
  const maximumCells = normalizePositiveInteger(maxCells, DEFAULT_MAX_CELLS);
  if (polygons.length > maximumCells) throw new Error("区域数量超过覆盖统计格子的资源预算。");
  const reader = new GeoJSONReader();
  const locators = polygons.map((coordinates) => new IndexedPointInAreaLocator(reader.read({ type: "Polygon", coordinates })));
  const grouped = polygons.map(() => []);
  const assignments = new WeakMap();
  const unique = new Set();
  for (let index = 0; index < probes.length; index += 1) {
    const probe = probes[index];
    const point = normalizePoint(probe, "探测点");
    const coordinate = new Coordinate(point.lng, point.lat);
    const componentIndex = probe.componentIndex ?? locators.findIndex((locator) => locator.locate(coordinate) !== Location.EXTERIOR);
    if (!Number.isInteger(componentIndex) || !locators[componentIndex]
      || locators[componentIndex].locate(coordinate) === Location.EXTERIOR) throw new Error("探测点不属于指定的区域。");
    const key = pointKey(point);
    if (unique.has(key)) throw new Error(`覆盖统计发现重复探测点：${key}`);
    unique.add(key);
    grouped[componentIndex].push(probe);
    assignments.set(probe, componentIndex);
    if ((index + 1) % 4096 === 0) yield index + 1;
  }
  const accumulators = [];
  for (let index = 0; index < polygons.length; index += 1) {
    const initialization = initializeAreaCoverageQa({
      boundsCoordinates: polygons[index][0].map(([lng, lat]) => ({ lng, lat })),
      classificationGeometry: { type: "Polygon", coordinates: polygons[index] },
      probes: grouped[index], probeSpacingMeters,
      maxCells: Math.floor(maximumCells / polygons.length), outdoorOnly,
    });
    let step = initialization.next();
    while (!step.done) { yield step.value; step = initialization.next(); }
    accumulators.push(step.value);
    yield probes.length;
  }
  const totals = createCounters(probes.length);
  const acceptedIds = new Set();
  const completed = new WeakSet();
  function accumulatorFor(probe) {
    const index = assignments.get(probe);
    if (index === undefined) throw new Error("覆盖统计收到未规划的探测点。");
    return accumulators[index];
  }
  function recordProbe(probe, observation = {}) {
    const normalized = normalizeObservation(observation);
    accumulatorFor(probe).recordProbe(probe, normalized);
    completed.add(probe);
    applyObservation(totals, normalized, acceptedIds);
  }
  function recordResumedProbe(probe) {
    accumulatorFor(probe).recordResumedProbe(probe);
    completed.add(probe);
    totals.checkedProbes += 1;
    totals.completedProbes += 1;
  }
  function snapshot() {
    const snapshots = accumulators.map((accumulator) => accumulator.snapshot());
    const cellGrids = snapshots.map((item, index) => ({ componentId: `p${index}`, ...item.cellGrid }));
    const prefix = (cell, index) => ({ ...cell, componentId: `p${index}`, cellId: `p${index}-${cell.cellId}` });
    const cells = snapshots.flatMap((item, index) => item.cells.map((cell) => prefix(cell, index)));
    const gapCells = snapshots.flatMap((item, index) => item.gapClassification.cells.map((cell) => prefix(cell, index)));
    const summary = { inAreaCells: 0, outsideAreaCells: 0, gapCells: 0, coveredCells: 0, retryRecommendedCells: 0, byCategory: {}, byConfidence: {} };
    for (const item of snapshots) {
      const source = item.gapClassification.summary;
      for (const key of ["inAreaCells", "outsideAreaCells", "gapCells", "coveredCells", "retryRecommendedCells"]) summary[key] += source[key];
      for (const group of ["byCategory", "byConfidence"]) {
        for (const [key, value] of Object.entries(source[group])) summary[group][key] = (summary[group][key] ?? 0) + value;
      }
    }
    return {
      schemaVersion: 2, generatorVersion: "polygon-components-v2",
      probeSummary: serializeCounters(totals, acceptedIds), cellGrids,
      cellGrid: { componentCount: polygons.length, totalCells: cellGrids.reduce((sum, grid) => sum + grid.totalCells, 0), populatedCells: cells.length },
      cells,
      gapClassification: {
        schemaVersion: 2, classifierVersion: "polygon-components-v2", confidenceModel: "deterministic-evidence-v1",
        policy: snapshots[0].gapClassification.policy,
        context: { outdoorOnly: Boolean(outdoorOnly), semanticLandContext: "unavailable" },
        summary, cells: gapCells,
      },
    };
  }
  return { recordProbe, recordResumedProbe, snapshot,
    recordAllRemainingAsFailed() { for (const probe of probes) if (!completed.has(probe)) recordProbe(probe, { status: "failed" }); } };
}

function createGrid(extent, probeSpacingMeters, maxCells) {
  const normalizedMaxCells = normalizePositiveInteger(maxCells, DEFAULT_MAX_CELLS);
  const spacing = Number(probeSpacingMeters);
  const baseCellSizeMeters = clamp(
    Number.isFinite(spacing) && spacing > 0 ? spacing * 4 : MIN_BASE_CELL_SIZE_METERS,
    MIN_BASE_CELL_SIZE_METERS,
    MAX_BASE_CELL_SIZE_METERS,
  );
  const midLatitude = (extent.south + extent.north) / 2;
  const longitudeMetersPerDegree = Math.max(
    1,
    METERS_PER_LATITUDE_DEGREE * Math.cos((midLatitude * Math.PI) / 180),
  );
  const widthMeters = Math.max(0, (extent.east - extent.west) * longitudeMetersPerDegree);
  const heightMeters = Math.max(0, (extent.north - extent.south) * METERS_PER_LATITUDE_DEGREE);
  let targetCellSizeMeters = baseCellSizeMeters;
  let columns = Math.max(1, Math.ceil(widthMeters / targetCellSizeMeters));
  let rows = Math.max(1, Math.ceil(heightMeters / targetCellSizeMeters));

  while (rows * columns > normalizedMaxCells) {
    targetCellSizeMeters *= Math.max(1.01, Math.sqrt((rows * columns) / normalizedMaxCells));
    columns = Math.max(1, Math.ceil(widthMeters / targetCellSizeMeters));
    rows = Math.max(1, Math.ceil(heightMeters / targetCellSizeMeters));
  }

  return {
    rowOrigin: "south",
    columnOrigin: "west",
    rows,
    columns,
    totalCells: rows * columns,
    maxCells: normalizedMaxCells,
    targetCellSizeMeters: round(targetCellSizeMeters, 3),
    cellWidthMeters: round(columns > 0 ? widthMeters / columns : 0, 3),
    cellHeightMeters: round(rows > 0 ? heightMeters / rows : 0, 3),
    cellWidthDegrees: round((extent.east - extent.west) / columns, 10),
    cellHeightDegrees: round((extent.north - extent.south) / rows, 10),
    extent,
  };
}

function createCounters(plannedProbes = 0) {
  return {
    plannedProbes,
    checkedProbes: 0,
    completedProbes: 0,
    failedProbes: 0,
    probesWithCandidates: 0,
    emptyProbes: 0,
    candidateObservations: 0,
    acceptedObservations: 0,
    duplicateObservations: 0,
    filteredObservations: 0,
    outsideAreaObservations: 0,
    dateFilteredObservations: 0,
    copyrightFilteredObservations: 0,
    unattributedFilteredObservations: 0,
    newUniquePanoIds: 0,
  };
}

function createCell(row, column) {
  return {
    row,
    column,
    ...createCounters(),
    distinctAcceptedPanoIds: new Set(),
  };
}

function normalizeObservation(value) {
  const status = value.status ?? "completed";
  if (status !== "completed" && status !== "failed") {
    throw new Error(`Unsupported coverage QA probe status: ${status}`);
  }
  const candidateObservations = normalizeNonNegativeInteger(value.candidateObservations);
  const acceptedObservations = normalizeNonNegativeInteger(value.acceptedObservations);
  const duplicateObservations = normalizeNonNegativeInteger(value.duplicateObservations);
  const filteredObservations = normalizeNonNegativeInteger(value.filteredObservations);
  const outsideAreaObservations = normalizeNonNegativeInteger(value.outsideAreaObservations);
  const dateFilteredObservations = normalizeNonNegativeInteger(value.dateFilteredObservations);
  const copyrightFilteredObservations = normalizeNonNegativeInteger(value.copyrightFilteredObservations);
  const attributedFilteredObservations = outsideAreaObservations + dateFilteredObservations + copyrightFilteredObservations;
  if (attributedFilteredObservations > filteredObservations) {
    throw new Error("Coverage QA attributed filtered observations exceed filtered observations");
  }
  const unattributedFilteredObservations = value.unattributedFilteredObservations === undefined
    ? filteredObservations - attributedFilteredObservations
    : normalizeNonNegativeInteger(value.unattributedFilteredObservations);
  if (attributedFilteredObservations + unattributedFilteredObservations !== filteredObservations) {
    throw new Error("Coverage QA filter breakdown must equal filtered observations");
  }
  const newUniquePanoIds = normalizeNonNegativeInteger(value.newUniquePanoIds);
  if (acceptedObservations + filteredObservations > candidateObservations) {
    throw new Error("Coverage QA accepted and filtered observations exceed candidates");
  }
  if (duplicateObservations > acceptedObservations) {
    throw new Error("Coverage QA duplicate observations exceed accepted observations");
  }
  if (newUniquePanoIds > acceptedObservations) {
    throw new Error("Coverage QA new PanoIDs exceed accepted observations");
  }
  if (newUniquePanoIds + duplicateObservations !== acceptedObservations) {
    throw new Error("Coverage QA accepted observations must equal new plus duplicate observations");
  }
  return {
    status,
    hasCandidates: value.hasCandidates === undefined ? candidateObservations > 0 : Boolean(value.hasCandidates),
    candidateObservations,
    acceptedObservations,
    duplicateObservations,
    filteredObservations,
    outsideAreaObservations,
    dateFilteredObservations,
    copyrightFilteredObservations,
    unattributedFilteredObservations,
    newUniquePanoIds,
    acceptedPanoIds: [...new Set(
      Array.isArray(value.acceptedPanoIds)
        ? value.acceptedPanoIds.map((item) => String(item).trim()).filter(Boolean)
        : [],
    )],
  };
}

function applyObservation(counters, observation, acceptedPanoIds) {
  counters.checkedProbes += 1;
  if (observation.status === "failed") counters.failedProbes += 1;
  else counters.completedProbes += 1;
  if (observation.hasCandidates) counters.probesWithCandidates += 1;
  else if (observation.status === "completed") counters.emptyProbes += 1;
  counters.candidateObservations += observation.candidateObservations;
  counters.acceptedObservations += observation.acceptedObservations;
  counters.duplicateObservations += observation.duplicateObservations;
  counters.filteredObservations += observation.filteredObservations;
  counters.outsideAreaObservations += observation.outsideAreaObservations;
  counters.dateFilteredObservations += observation.dateFilteredObservations;
  counters.copyrightFilteredObservations += observation.copyrightFilteredObservations;
  counters.unattributedFilteredObservations += observation.unattributedFilteredObservations;
  counters.newUniquePanoIds += observation.newUniquePanoIds;
  for (const panoId of observation.acceptedPanoIds) acceptedPanoIds.add(panoId);
}

function serializeCell(cell) {
  const { distinctAcceptedPanoIds, ...counters } = cell;
  return {
    cellId: `r${cell.row}-c${cell.column}`,
    ...counters,
    unprocessedProbes: Math.max(0, cell.plannedProbes - cell.checkedProbes),
    distinctAcceptedPanoIds: distinctAcceptedPanoIds.size,
  };
}

function serializeCounters(counters, acceptedPanoIds) {
  return {
    ...counters,
    unprocessedProbes: Math.max(0, counters.plannedProbes - counters.checkedProbes),
    distinctAcceptedPanoIds: acceptedPanoIds.size,
    complete: counters.checkedProbes === counters.plannedProbes,
  };
}

function gridPosition(point, grid) {
  const latitudeSpan = grid.extent.north - grid.extent.south;
  const longitudeSpan = grid.extent.east - grid.extent.west;
  const row = latitudeSpan <= 0
    ? 0
    : Math.min(grid.rows - 1, Math.max(0, Math.floor(((point.lat - grid.extent.south) / latitudeSpan) * grid.rows)));
  const column = longitudeSpan <= 0
    ? 0
    : Math.min(grid.columns - 1, Math.max(0, Math.floor(((point.lng - grid.extent.west) / longitudeSpan) * grid.columns)));
  return { row, column };
}

function regionGridPosition(point, grid, geometry, intersections) {
  const position = gridPosition(point, grid);
  for (const rowOffset of [0, -1, 1]) {
    for (const columnOffset of [0, -1, 1]) {
      const row = position.row + rowOffset;
      const column = position.column + columnOffset;
      if (row < 0 || column < 0 || row >= grid.rows || column >= grid.columns) continue;
      const { west, south, east, north } = grid.extent;
      const bounds = { west: west + (east - west) * column / grid.columns,
        east: west + (east - west) * (column + 1) / grid.columns,
        south: south + (north - south) * row / grid.rows,
        north: south + (north - south) * (row + 1) / grid.rows };
      if (point.lng < bounds.west - 1e-12 || point.lng > bounds.east + 1e-12
        || point.lat < bounds.south - 1e-12 || point.lat > bounds.north + 1e-12) continue;
      const key = `${row}:${column}`;
      if (!intersections.has(key)) {
        const cell = new GeoJSONReader().read({ type: "Polygon", coordinates: [
          [[bounds.west, bounds.south], [bounds.east, bounds.south], [bounds.east, bounds.north], [bounds.west, bounds.north], [bounds.west, bounds.south]],
        ] });
        intersections.set(key, OverlayOp.intersection(cell, geometry).getArea() > 0);
      }
      if (intersections.get(key)) return { row, column };
    }
  }
  throw new Error("探测点无法分配到具有有效区域面积的统计格子。");
}

function resolveExtent(boundsCoordinates, probes) {
  const bounds = normalizePoints(boundsCoordinates, "boundsCoordinates");
  const source = bounds.length > 0 ? bounds : probes;
  if (source.length === 0) throw new Error("Coverage QA requires bounds or probes");
  let south = Number.POSITIVE_INFINITY;
  let west = Number.POSITIVE_INFINITY;
  let north = Number.NEGATIVE_INFINITY;
  let east = Number.NEGATIVE_INFINITY;
  for (const value of source) {
    const point = normalizePoint(value, "coverage QA extent");
    south = Math.min(south, point.lat);
    west = Math.min(west, point.lng);
    north = Math.max(north, point.lat);
    east = Math.max(east, point.lng);
  }
  return {
    south: round(south, 7),
    west: round(west, 7),
    north: round(north, 7),
    east: round(east, 7),
  };
}

function normalizePoints(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((point) => normalizePoint(point, label));
}

function normalizePoint(value, label) {
  const lat = Number(value?.lat);
  const lng = Number(value?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error(`${label} contains an invalid coordinate`);
  return { lat: round(lat, 7), lng: round(lng, 7) };
}

function pointKey(point) {
  return `${point.lat.toFixed(7)},${point.lng.toFixed(7)}`;
}

function normalizeNonNegativeInteger(value) {
  const number = Number(value ?? 0);
  if (!Number.isInteger(number) || number < 0) throw new Error("Coverage QA counters must be non-negative integers");
  return number;
}

function normalizePositiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}
