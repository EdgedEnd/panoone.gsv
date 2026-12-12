import { InteriorPointArea, IndexedPointInAreaLocator, Coordinate, Location, GeoJSONReader, GeoJSONWriter, IsValidOp, TopologyPreservingSimplifier } from "../../../sdk/node/src/vendor/jsts.bundle.mjs";
import { parseRegionGeometry, regionPolygons } from "../../../sdk/node/src/geo.mjs";
import { proj4 } from "../vendor/geo-libs.bundle.mjs";

const AREA_REGION_VERSION = 1;

export function createAreaRegion(bounds, { simplify = true } = {}) {
  if (Array.isArray(bounds)) return createPolygonRegion(bounds, { simplify });
  const geometry = parseRegionGeometry(bounds);
  const components = regionPolygons(geometry).map((coordinates, componentIndex) => {
    const region = createPolygonRegion(null, { simplify }, coordinates);
    return { ...region, componentIndex, geometry: { type: "Polygon", coordinates } };
  });
  return {
    geometry,
    components,
    originalContains: (point) => components.some((component) => component.originalContains(point)),
    workingContains: (point) => components.some((component) => component.workingContains(point)),
    summary: {
      version: 2,
      polygonCount: components.length,
      holeCount: regionPolygons(geometry).reduce((count, coordinates) => count + coordinates.length - 1, 0),
      toleranceMeters: components.reduce((maximum, component) => Math.max(maximum, component.summary.toleranceMeters), 0),
      originalVertexCount: components.reduce((count, component) => count + component.summary.originalVertexCount, 0),
      workingVertexCount: components.reduce((count, component) => count + component.summary.workingVertexCount, 0),
      originalAreaSquareMeters: components.reduce((area, component) => area + component.summary.originalAreaSquareMeters, 0),
      workingAreaSquareMeters: components.reduce((area, component) => area + component.summary.workingAreaSquareMeters, 0),
      components: components.map((component) => ({ componentIndex: component.componentIndex, ...component.summary })),
    },
  };
}

function createPolygonRegion(bounds, { simplify }, polygonCoordinates = null) {
  if (!polygonCoordinates && (!Array.isArray(bounds) || bounds.length < 3)) {
    throw new Error("boundsCoordinates 必须至少包含三个坐标。");
  }
  const ring = polygonCoordinates ? polygonCoordinates[0] : bounds.map((point) => {
    if (!isGeographicCoordinate(point?.lng, point?.lat)) {
      throw new Error("boundsCoordinates 包含无效的经纬度坐标。");
    }
    return [point.lng, point.lat];
  });
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) ring.push([...first]);
  if (ring.length < 4) throw new Error("boundsCoordinates 必须构成有效的闭合多边形。");

  const reader = new GeoJSONReader();
  const coordinates = polygonCoordinates ?? [ring];
  const originalGeometry = reader.read({ type: "Polygon", coordinates });
  validatePolygon(originalGeometry, "原始范围");
  const envelope = originalGeometry.getEnvelopeInternal();
  const centerLongitude = (envelope.getMinX() + envelope.getMaxX()) / 2;
  const centerLatitude = (envelope.getMinY() + envelope.getMaxY()) / 2;
  const projection = proj4(
    "EPSG:4326",
    `+proj=aeqd +lat_0=${centerLatitude} +lon_0=${centerLongitude} +datum=WGS84 +units=m +no_defs`,
  );
  const projectedCoordinates = coordinates.map((coordinates) => coordinates.map((coordinate) => {
    const projected = projection.forward(coordinate);
    if (!Number.isFinite(projected[0]) || !Number.isFinite(projected[1])) {
      throw new Error("下载范围无法转换为有效的米制投影坐标。");
    }
    return projected;
  }));
  const projectedGeometry = reader.read({ type: "Polygon", coordinates: projectedCoordinates });
  validatePolygon(projectedGeometry, "投影范围");
  const originalAreaSquareMeters = projectedGeometry.getArea();
  if (!Number.isFinite(originalAreaSquareMeters) || originalAreaSquareMeters <= 0) {
    throw new Error("下载范围的投影面积必须为有限的正数。");
  }

  const proposedTolerance = simplify ? Math.min(50, Math.sqrt(originalAreaSquareMeters) / 1000) : 0;
  const toleranceMeters = proposedTolerance >= 1 ? proposedTolerance : 0;
  const workingProjectedGeometry = toleranceMeters > 0
    ? TopologyPreservingSimplifier.simplify(projectedGeometry, toleranceMeters)
    : projectedGeometry;
  validatePolygon(workingProjectedGeometry, "化简范围");
  const workingAreaSquareMeters = workingProjectedGeometry.getArea();
  if (!Number.isFinite(workingAreaSquareMeters) || workingAreaSquareMeters <= 0) {
    throw new Error("化简范围的投影面积必须为有限的正数。");
  }

  let workingGeometry = originalGeometry;
  if (workingProjectedGeometry.getNumPoints() < projectedGeometry.getNumPoints()) {
    const workingGeoJSON = new GeoJSONWriter().write(workingProjectedGeometry);
    workingGeoJSON.coordinates = workingGeoJSON.coordinates.map((coordinates) => coordinates.map((coordinate) => {
      const geographic = projection.inverse(coordinate);
      if (!isGeographicCoordinate(geographic[0], geographic[1])) {
        throw new Error("化简范围无法转换为有效的经纬度坐标。");
      }
      return geographic;
    }));
    workingGeometry = reader.read(workingGeoJSON);
    validatePolygon(workingGeometry, "化简后的经纬度范围");
  }

  return {
    bounds: { minLat: envelope.getMinY(), maxLat: envelope.getMaxY(), minLng: envelope.getMinX(), maxLng: envelope.getMaxX() },
    interiorPoint: (() => {
      const coordinate = InteriorPointArea.getInteriorPoint(originalGeometry);
      if (!coordinate || !Number.isFinite(coordinate.x) || !Number.isFinite(coordinate.y)) throw new Error("下载范围没有有效的内部坐标。");
      return { lat: coordinate.y, lng: coordinate.x };
    })(),
    originalContains: createContains(originalGeometry),
    workingContains: createContains(workingGeometry),
    summary: {
      version: AREA_REGION_VERSION,
      toleranceMeters,
      originalVertexCount: originalGeometry.getNumPoints(),
      workingVertexCount: workingGeometry.getNumPoints(),
      originalAreaSquareMeters,
      workingAreaSquareMeters,
    },
  };
}

function validatePolygon(geometry, description) {
  const validation = new IsValidOp(geometry);
  const error = validation.getValidationError();
  if (geometry.isEmpty() || error) {
    throw new Error(`${description}包含无效的多边形${error ? `：${error}` : "。"}`);
  }
}

function createContains(geometry) {
  const locator = new IndexedPointInAreaLocator(geometry);
  const envelope = geometry.getEnvelopeInternal();
  const minLongitude = envelope.getMinX();
  const maxLongitude = envelope.getMaxX();
  const minLatitude = envelope.getMinY();
  const maxLatitude = envelope.getMaxY();
  return (point) => {
    if (!isGeographicCoordinate(point?.lng, point?.lat)) {
      throw new Error("范围查询必须提供有效的经纬度坐标。");
    }
    if (point.lng < minLongitude || point.lng > maxLongitude || point.lat < minLatitude || point.lat > maxLatitude) {
      return false;
    }
    return locator.locate(new Coordinate(point.lng, point.lat)) !== Location.EXTERIOR;
  };
}

function isGeographicCoordinate(longitude, latitude) {
  return Number.isFinite(longitude) && Number.isFinite(latitude)
    && longitude >= -180 && longitude <= 180 && latitude >= -90 && latitude <= 90;
}
