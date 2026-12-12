import { GeoJSONReader, OverlayOp } from "../../../sdk/node/src/vendor/jsts.bundle.mjs";
import { parseRegionGeometry } from "../../../sdk/node/src/geo.mjs";

export const AREA_GAP_CLASSIFICATION_SCHEMA_VERSION = 1;
export const AREA_GAP_CLASSIFIER_VERSION = "p6.3-gap-classifier-v1";

export const AREA_GAP_CATEGORIES = Object.freeze([
  "covered",
  "no-probes-planned",
  "unprocessed",
  "probes-failed",
  "no-street-view",
  "filtered-out",
  "duplicate-only",
  "low-confidence-gap",
  "expected-empty",
]);

const CLASSIFIER_POLICY = Object.freeze({
  highFailureRate: 0.5,
  sparseRelativeDensity: 0.25,
  sparseMinimumCheckedProbes: 4,
  sparseMinimumCoveredNeighbors: 2,
  coveredNeighborConnectivity: 8,
  emptyComponentConnectivity: 4,
  expectedEmptyMinimumCells: "max(3, ceil(sqrt(inAreaCells) / 2))",
});

const FOUR_NEIGHBORS = Object.freeze([
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
]);

const EIGHT_NEIGHBORS = Object.freeze([
  ...FOUR_NEIGHBORS,
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
]);

export function classifyAreaCoverageGaps({
  cellGrid,
  cells,
  boundsCoordinates,
  regionGeometry,
  outdoorOnly = false,
}) {
  const grid = normalizeGrid(cellGrid);
  const polygon = regionGeometry ? new GeoJSONReader().read(parseRegionGeometry(regionGeometry)) : normalizePolygon(boundsCoordinates);
  const rawCells = normalizeRawCells(cells, grid);
  const inAreaCells = buildInAreaCells(grid, polygon, rawCells);
  const inAreaById = new Map(inAreaCells.map((cell) => [cell.cellId, cell]));
  const emptyComponents = indexEmptyComponents(inAreaCells, inAreaById);
  const expectedEmptyMinimumCells = Math.max(3, Math.ceil(Math.sqrt(inAreaCells.length) / 2));

  const records = inAreaCells.map((cell) => classifyCell(cell, {
    inAreaById,
    emptyComponents,
    expectedEmptyMinimumCells,
    outdoorOnly: Boolean(outdoorOnly),
  }));
  const byCategory = Object.fromEntries(AREA_GAP_CATEGORIES.map((category) => [category, 0]));
  const byConfidence = { high: 0, medium: 0, low: 0 };
  let gapCells = 0;
  let retryRecommendedCells = 0;
  for (const record of records) {
    byCategory[record.category] += 1;
    byConfidence[record.confidenceLevel] += 1;
    if (record.isGap) gapCells += 1;
    if (record.retryRecommended) retryRecommendedCells += 1;
  }

  return {
    schemaVersion: AREA_GAP_CLASSIFICATION_SCHEMA_VERSION,
    classifierVersion: AREA_GAP_CLASSIFIER_VERSION,
    confidenceModel: "deterministic-evidence-v1",
    policy: {
      ...CLASSIFIER_POLICY,
      expectedEmptyMinimumCellsResolved: expectedEmptyMinimumCells,
    },
    context: {
      outdoorOnly: Boolean(outdoorOnly),
      semanticLandContext: "unavailable",
    },
    summary: {
      inAreaCells: records.length,
      outsideAreaCells: Math.max(0, grid.totalCells - records.length),
      gapCells,
      coveredCells: byCategory.covered,
      retryRecommendedCells,
      byCategory,
      byConfidence,
    },
    cells: records,
  };
}

function classifyCell(cell, context) {
  const metrics = cell.metrics;
  const neighbors = neighboringCells(cell, context.inAreaById, EIGHT_NEIGHBORS);
  const coveredNeighbors = neighbors.filter((neighbor) => neighbor.metrics.distinctAcceptedPanoIds > 0);
  const neighborDensities = coveredNeighbors
    .filter((neighbor) => neighbor.metrics.checkedProbes > 0)
    .map((neighbor) => neighbor.metrics.distinctAcceptedPanoIds / neighbor.metrics.checkedProbes);
  const localDensity = metrics.checkedProbes > 0
    ? metrics.distinctAcceptedPanoIds / metrics.checkedProbes
    : 0;
  const neighborMedianDensity = median(neighborDensities);
  const failureRate = metrics.checkedProbes > 0 ? metrics.failedProbes / metrics.checkedProbes : 0;
  const componentSize = context.emptyComponents.get(cell.cellId) ?? 0;
  const base = {
    cellId: cell.cellId,
    row: cell.row,
    column: cell.column,
    bounds: cell.bounds,
    center: cell.center,
  };

  if (metrics.plannedProbes === 0) {
    return result(base, "no-probes-planned", "high", 1, ["inside-area", "planned-probes-zero"], true);
  }

  if (metrics.checkedProbes === 0) {
    return result(base, "unprocessed", "high", 1, ["planned-probes-present", "all-probes-unprocessed"], true);
  }

  if (metrics.unprocessedProbes > 0) {
    return result(base, "unprocessed", "high", 1, ["planned-probes-present", "partial-probes-unprocessed"], true);
  }

  if (metrics.failedProbes === metrics.checkedProbes) {
    return result(base, "probes-failed", "high", 1, ["all-checked-probes-failed"], true);
  }

  if (metrics.failedProbes > 0 && metrics.distinctAcceptedPanoIds === 0) {
    if (failureRate >= CLASSIFIER_POLICY.highFailureRate) {
      return result(base, "probes-failed", "medium", 0.8, ["majority-checked-probes-failed"], true);
    }
    return result(base, "low-confidence-gap", "medium", 0.72, ["partial-probe-failures", "no-distinct-panoids"], true);
  }

  if (metrics.newUniquePanoIds === 0 && metrics.filteredObservations > 0) {
    const reasons = filterReasonCodes(metrics);
    if (metrics.duplicateObservations > 0) reasons.push("filtered-and-duplicate-observations");
    reasons.push("no-new-unique-panoids");
    return result(base, "filtered-out", metrics.filteredObservations === metrics.candidateObservations ? "high" : "medium", metrics.filteredObservations === metrics.candidateObservations ? 0.95 : 0.78, reasons, false);
  }

  if (
    metrics.newUniquePanoIds === 0
    && metrics.duplicateObservations > 0
    && metrics.filteredObservations === 0
  ) {
    return result(base, "duplicate-only", "high", 0.95, ["accepted-observations-all-duplicates", "no-new-unique-panoids"], false);
  }

  if (isFullyEmpty(metrics)) {
    if (coveredNeighbors.length > 0) {
      return result(base, "low-confidence-gap", "medium", 0.76, ["all-planned-probes-empty", "adjacent-cells-have-coverage"], true);
    }
    if (componentSize >= context.expectedEmptyMinimumCells) {
      const reasons = ["all-planned-probes-empty", "large-contiguous-empty-component", "semantic-land-context-unavailable"];
      if (context.outdoorOnly) reasons.push("outdoor-only-query-active");
      return result(base, "expected-empty", "low", 0.55, reasons, false);
    }
    const reasons = ["all-planned-probes-empty", "no-candidate-observations"];
    if (context.outdoorOnly) reasons.push("outdoor-only-query-active");
    return result(base, "no-street-view", "high", 0.95, reasons, false);
  }

  if (metrics.failedProbes > 0 && failureRate >= 0.25) {
    return result(base, "low-confidence-gap", "medium", 0.7, ["partial-probe-failures", "accepted-panoids-present"], true);
  }

  if (
    metrics.distinctAcceptedPanoIds > 0
    && metrics.checkedProbes >= CLASSIFIER_POLICY.sparseMinimumCheckedProbes
    && neighborDensities.length >= CLASSIFIER_POLICY.sparseMinimumCoveredNeighbors
    && neighborMedianDensity > 0
    && localDensity < neighborMedianDensity * CLASSIFIER_POLICY.sparseRelativeDensity
  ) {
    return result(base, "low-confidence-gap", "medium", 0.68, ["accepted-panoids-present", "sparse-relative-to-covered-neighbors"], true);
  }

  if (metrics.distinctAcceptedPanoIds > 0) {
    return result(base, "covered", "high", metrics.failedProbes > 0 ? 0.9 : 1, ["distinct-panoids-observed"], false);
  }

  if (metrics.candidateObservations === 0) {
    const reasons = ["no-candidate-observations"];
    if (context.outdoorOnly) reasons.push("outdoor-only-query-active");
    return result(base, "no-street-view", "medium", 0.8, reasons, false);
  }

  return result(base, "low-confidence-gap", "low", 0.5, ["candidate-outcome-inconclusive"], true);
}

function result(base, category, confidenceLevel, confidenceScore, reasonCodes, retryRecommended) {
  return {
    ...base,
    category,
    isGap: category !== "covered",
    retryRecommended,
    confidenceLevel,
    confidenceScore,
    reasonCodes,
  };
}

function buildInAreaCells(grid, polygon, rawCells) {
  const result = [];
  for (let row = 0; row < grid.rows; row += 1) {
    for (let column = 0; column < grid.columns; column += 1) {
      const cellId = cellIdFor(row, column);
      const bounds = boundsForCell(grid, row, column);
      const raw = rawCells.get(cellId);
      if ((!raw || !Array.isArray(polygon)) && !rectangleIntersectsPolygon(bounds, polygon)) continue;
      result.push({
        cellId,
        row,
        column,
        bounds: roundBounds(bounds),
        center: {
          lat: round((bounds.south + bounds.north) / 2, 7),
          lng: round((bounds.west + bounds.east) / 2, 7),
        },
        metrics: raw ?? emptyMetrics(),
      });
    }
  }
  return result;
}

function indexEmptyComponents(cells, cellsById) {
  const componentSizeById = new Map();
  const visited = new Set();
  for (const cell of cells) {
    if (visited.has(cell.cellId) || !isFullyEmpty(cell.metrics)) continue;
    const component = [];
    const queue = [cell];
    let queueIndex = 0;
    visited.add(cell.cellId);
    while (queueIndex < queue.length) {
      const current = queue[queueIndex];
      queueIndex += 1;
      component.push(current);
      for (const neighbor of neighboringCells(current, cellsById, FOUR_NEIGHBORS)) {
        if (visited.has(neighbor.cellId) || !isFullyEmpty(neighbor.metrics)) continue;
        visited.add(neighbor.cellId);
        queue.push(neighbor);
      }
    }
    for (const item of component) componentSizeById.set(item.cellId, component.length);
  }
  return componentSizeById;
}

function neighboringCells(cell, cellsById, offsets) {
  const result = [];
  for (const [rowOffset, columnOffset] of offsets) {
    const neighbor = cellsById.get(cellIdFor(cell.row + rowOffset, cell.column + columnOffset));
    if (neighbor) result.push(neighbor);
  }
  return result;
}

function isFullyEmpty(metrics) {
  return metrics.plannedProbes > 0
    && metrics.checkedProbes === metrics.plannedProbes
    && metrics.unprocessedProbes === 0
    && metrics.failedProbes === 0
    && metrics.candidateObservations === 0
    && metrics.distinctAcceptedPanoIds === 0;
}

function normalizeGrid(value) {
  const rows = positiveInteger(value?.rows, "cellGrid.rows");
  const columns = positiveInteger(value?.columns, "cellGrid.columns");
  const totalCells = positiveInteger(value?.totalCells, "cellGrid.totalCells");
  if (rows * columns !== totalCells) throw new Error("cellGrid.totalCells must equal rows * columns");
  const extent = {
    south: finiteNumber(value?.extent?.south, "cellGrid.extent.south"),
    west: finiteNumber(value?.extent?.west, "cellGrid.extent.west"),
    north: finiteNumber(value?.extent?.north, "cellGrid.extent.north"),
    east: finiteNumber(value?.extent?.east, "cellGrid.extent.east"),
  };
  if (extent.north < extent.south || extent.east < extent.west) throw new Error("cellGrid.extent is inverted");
  return { rows, columns, totalCells, extent };
}

function normalizeRawCells(value, grid) {
  if (!Array.isArray(value)) throw new Error("coverage QA cells must be an array");
  const result = new Map();
  for (const item of value) {
    const row = nonNegativeInteger(item?.row, "cell.row");
    const column = nonNegativeInteger(item?.column, "cell.column");
    if (row >= grid.rows || column >= grid.columns) throw new Error("coverage QA cell is outside cellGrid");
    const cellId = cellIdFor(row, column);
    if (item.cellId !== cellId) throw new Error(`coverage QA cellId must be ${cellId}`);
    if (result.has(cellId)) throw new Error(`duplicate coverage QA cell: ${cellId}`);
    const plannedProbes = nonNegativeInteger(item.plannedProbes, "cell.plannedProbes");
    const checkedProbes = nonNegativeInteger(item.checkedProbes, "cell.checkedProbes");
    if (checkedProbes > plannedProbes) throw new Error("cell.checkedProbes exceeds plannedProbes");
    const metrics = {
      plannedProbes,
      checkedProbes,
      completedProbes: nonNegativeInteger(item.completedProbes, "cell.completedProbes"),
      failedProbes: nonNegativeInteger(item.failedProbes, "cell.failedProbes"),
      unprocessedProbes: plannedProbes - checkedProbes,
      candidateObservations: nonNegativeInteger(item.candidateObservations, "cell.candidateObservations"),
      acceptedObservations: nonNegativeInteger(item.acceptedObservations, "cell.acceptedObservations"),
      duplicateObservations: nonNegativeInteger(item.duplicateObservations, "cell.duplicateObservations"),
      filteredObservations: nonNegativeInteger(item.filteredObservations, "cell.filteredObservations"),
      outsideAreaObservations: nonNegativeInteger(item.outsideAreaObservations, "cell.outsideAreaObservations"),
      dateFilteredObservations: nonNegativeInteger(item.dateFilteredObservations, "cell.dateFilteredObservations"),
      copyrightFilteredObservations: nonNegativeInteger(item.copyrightFilteredObservations, "cell.copyrightFilteredObservations"),
      unattributedFilteredObservations: 0,
      newUniquePanoIds: nonNegativeInteger(item.newUniquePanoIds, "cell.newUniquePanoIds"),
      distinctAcceptedPanoIds: nonNegativeInteger(item.distinctAcceptedPanoIds, "cell.distinctAcceptedPanoIds"),
    };
    const attributedFilteredObservations = metrics.outsideAreaObservations
      + metrics.dateFilteredObservations
      + metrics.copyrightFilteredObservations;
    if (attributedFilteredObservations > metrics.filteredObservations) {
      throw new Error("cell attributed filtered observations exceed filteredObservations");
    }
    metrics.unattributedFilteredObservations = item.unattributedFilteredObservations === undefined
      ? metrics.filteredObservations - attributedFilteredObservations
      : nonNegativeInteger(item.unattributedFilteredObservations, "cell.unattributedFilteredObservations");
    if (metrics.completedProbes + metrics.failedProbes !== metrics.checkedProbes) {
      throw new Error("cell completedProbes + failedProbes must equal checkedProbes");
    }
    if (metrics.acceptedObservations + metrics.filteredObservations > metrics.candidateObservations) {
      throw new Error("cell accepted and filtered observations exceed candidates");
    }
    if (attributedFilteredObservations + metrics.unattributedFilteredObservations !== metrics.filteredObservations) {
      throw new Error("cell filter breakdown must equal filteredObservations");
    }
    if (metrics.newUniquePanoIds + metrics.duplicateObservations !== metrics.acceptedObservations) {
      throw new Error("cell accepted observations must equal new plus duplicate observations");
    }
    if (metrics.distinctAcceptedPanoIds > metrics.acceptedObservations) {
      throw new Error("cell distinct accepted PanoIDs exceed accepted observations");
    }
    result.set(cellId, metrics);
  }
  return result;
}

function emptyMetrics() {
  return {
    plannedProbes: 0,
    checkedProbes: 0,
    completedProbes: 0,
    failedProbes: 0,
    unprocessedProbes: 0,
    candidateObservations: 0,
    acceptedObservations: 0,
    duplicateObservations: 0,
    filteredObservations: 0,
    outsideAreaObservations: 0,
    dateFilteredObservations: 0,
    copyrightFilteredObservations: 0,
    unattributedFilteredObservations: 0,
    newUniquePanoIds: 0,
    distinctAcceptedPanoIds: 0,
  };
}

function normalizePolygon(value) {
  if (!Array.isArray(value) || value.length < 3) throw new Error("boundsCoordinates must contain at least three points");
  return value.map((point) => ({
    lat: finiteNumber(point?.lat, "boundsCoordinates.lat"),
    lng: finiteNumber(point?.lng, "boundsCoordinates.lng"),
  }));
}

function boundsForCell(grid, row, column) {
  const latitudeSpan = grid.extent.north - grid.extent.south;
  const longitudeSpan = grid.extent.east - grid.extent.west;
  return {
    south: grid.extent.south + (latitudeSpan * row) / grid.rows,
    west: grid.extent.west + (longitudeSpan * column) / grid.columns,
    north: grid.extent.south + (latitudeSpan * (row + 1)) / grid.rows,
    east: grid.extent.west + (longitudeSpan * (column + 1)) / grid.columns,
  };
}

function rectangleIntersectsPolygon(rectangle, polygon) {
  if (!Array.isArray(polygon)) {
    const { west, south, east, north } = rectangle;
    const cell = new GeoJSONReader().read({ type: "Polygon", coordinates: [
      [[west, south], [east, south], [east, north], [west, north], [west, south]],
    ] });
    return OverlayOp.intersection(cell, polygon).getArea() > 0;
  }
  const corners = [
    { lat: rectangle.south, lng: rectangle.west },
    { lat: rectangle.south, lng: rectangle.east },
    { lat: rectangle.north, lng: rectangle.east },
    { lat: rectangle.north, lng: rectangle.west },
  ];
  const center = {
    lat: (rectangle.south + rectangle.north) / 2,
    lng: (rectangle.west + rectangle.east) / 2,
  };
  if (pointStrictlyInPolygon(center, polygon)) return true;
  if (corners.some((point) => pointStrictlyInPolygon(point, polygon))) return true;
  if (polygon.some((point) => pointStrictlyInRectangle(point, rectangle))) return true;
  for (let polygonIndex = 0; polygonIndex < polygon.length; polygonIndex += 1) {
    const polygonStart = polygon[polygonIndex];
    const polygonEnd = polygon[(polygonIndex + 1) % polygon.length];
    const polygonEdgeMidpoint = {
      lat: (polygonStart.lat + polygonEnd.lat) / 2,
      lng: (polygonStart.lng + polygonEnd.lng) / 2,
    };
    if (pointStrictlyInRectangle(polygonEdgeMidpoint, rectangle)) return true;
    for (let edgeIndex = 0; edgeIndex < corners.length; edgeIndex += 1) {
      const edgeStart = corners[edgeIndex];
      const edgeEnd = corners[(edgeIndex + 1) % corners.length];
      if (segmentsProperlyIntersect(polygonStart, polygonEnd, edgeStart, edgeEnd)) return true;
    }
  }
  return false;
}

function pointStrictlyInPolygon(point, polygon) {
  let inside = false;
  for (let current = 0, previous = polygon.length - 1; current < polygon.length; previous = current, current += 1) {
    const left = polygon[current];
    const right = polygon[previous];
    if (pointOnSegment(point, left, right)) return false;
    const intersects = ((left.lat > point.lat) !== (right.lat > point.lat))
      && point.lng < ((right.lng - left.lng) * (point.lat - left.lat)) / (right.lat - left.lat) + left.lng;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointStrictlyInRectangle(point, rectangle) {
  return point.lat > rectangle.south
    && point.lat < rectangle.north
    && point.lng > rectangle.west
    && point.lng < rectangle.east;
}

function segmentsProperlyIntersect(a, b, c, d) {
  const first = orientation(a, b, c);
  const second = orientation(a, b, d);
  const third = orientation(c, d, a);
  const fourth = orientation(c, d, b);
  return first !== 0 && second !== 0 && third !== 0 && fourth !== 0
    && first !== second
    && third !== fourth;
}

function orientation(a, b, c) {
  const value = (b.lng - a.lng) * (c.lat - b.lat) - (b.lat - a.lat) * (c.lng - b.lng);
  if (Math.abs(value) < 1e-12) return 0;
  return value > 0 ? 1 : 2;
}

function pointOnSegment(point, start, end) {
  const cross = (point.lat - start.lat) * (end.lng - start.lng) - (point.lng - start.lng) * (end.lat - start.lat);
  if (Math.abs(cross) > 1e-12) return false;
  return point.lat >= Math.min(start.lat, end.lat) - 1e-12
    && point.lat <= Math.max(start.lat, end.lat) + 1e-12
    && point.lng >= Math.min(start.lng, end.lng) - 1e-12
    && point.lng <= Math.max(start.lng, end.lng) + 1e-12;
}

function cellIdFor(row, column) {
  return `r${row}-c${column}`;
}

function filterReasonCodes(metrics) {
  const reasons = [];
  if (metrics.outsideAreaObservations > 0) reasons.push("outside-area-observations-filtered");
  if (metrics.dateFilteredObservations > 0) reasons.push("date-filtered-observations");
  if (metrics.copyrightFilteredObservations > 0) reasons.push("copyright-filtered-observations");
  if (metrics.unattributedFilteredObservations > 0 || reasons.length === 0) reasons.push("filter-cause-unattributed");
  return reasons;
}

function roundBounds(value) {
  return {
    south: round(value.south, 7),
    west: round(value.west, 7),
    north: round(value.north, 7),
    east: round(value.east, 7),
  };
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function finiteNumber(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${label} must be finite`);
  return number;
}

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`${label} must be a positive integer`);
  return number;
}

function nonNegativeInteger(value, label) {
  const number = Number(value ?? 0);
  if (!Number.isInteger(number) || number < 0) throw new Error(`${label} must be a non-negative integer`);
  return number;
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}
