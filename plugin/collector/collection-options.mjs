import { createHash } from "node:crypto";

export const GSV_LEGACY_COLLECTION_PLANNER_VERSION = "gsv-collection-units-v1";
export const GSV_COLLECTION_PLANNER_VERSION = "gsv-collection-units-v2";
export const GSV_COLLECTION_PLANNER_VERSIONS = Object.freeze([GSV_LEGACY_COLLECTION_PLANNER_VERSION, GSV_COLLECTION_PLANNER_VERSION]);
export const GSV_REQUEST_INTERVAL_MS = 150;
export const GSV_COLLECTION_MODES = Object.freeze(["tile", "sample"]);
export const GSV_RADIUS_MULTIPLIERS = Object.freeze([0.5, 1, 2]);

export function normalizeGsvCollectionOptions(body) {
  if (body.collectionMode === undefined) return null;
  const collectionMode = body.collectionMode;
  if (!GSV_COLLECTION_MODES.includes(collectionMode)) throw new Error("collectionMode 必须是 tile 或 sample。");
  const collectionPlannerVersion = body.collectionPlannerVersion;
  if (collectionPlannerVersion === undefined || collectionPlannerVersion === null || collectionPlannerVersion === "") {
    throw new Error("collectionMode 请求必须显式提供 collectionPlannerVersion（gsv-collection-units-v1 或 gsv-collection-units-v2）。");
  }
  if (!GSV_COLLECTION_PLANNER_VERSIONS.includes(collectionPlannerVersion)) {
    throw new Error("不支持当前采集规划版本。");
  }
  const resultBoundaryPolicy = collectionPlannerVersion === GSV_LEGACY_COLLECTION_PLANNER_VERSION ? "region" : "query-unit";
  if (body.resultBoundaryPolicy !== undefined && body.resultBoundaryPolicy !== resultBoundaryPolicy) {
    throw new Error("结果边界规则与采集规划版本不一致。");
  }
  const samplingIntervalMeters = body.samplingIntervalMeters !== undefined ? body.samplingIntervalMeters : body.crawlingDistanceMeters ?? 100;
  if (!Number.isFinite(samplingIntervalMeters) || samplingIntervalMeters < 10 || samplingIntervalMeters > 5000) {
    throw new Error("采样间隔必须在 10 至 5000 米之间。");
  }
  const radiusMultiplier = body.radiusMultiplier !== undefined ? body.radiusMultiplier : 1;
  if (!GSV_RADIUS_MULTIPLIERS.includes(radiusMultiplier)) throw new Error("半径倍数必须是 0.5、1 或 2。");
  const searchRadiusMeters = collectionMode === "sample" ? samplingIntervalMeters * radiusMultiplier : null;
  if (body.searchRadiusMeters !== undefined && body.searchRadiusMeters !== searchRadiusMeters) {
    throw new Error("searchRadiusMeters 与采样间隔及半径倍数不一致。");
  }
  const booleanOption = (name) => {
    const value = Object.hasOwn(body, name) ? body[name]
      : Object.hasOwn(body.options ?? {}, name) ? body.options[name] : collectionMode === "sample";
    if (typeof value !== "boolean") throw new Error(`${name} 必须是布尔值。`);
    if (collectionMode === "tile" && value) throw new Error("瓦片采集仅支持当前覆盖记录，请在精确采集中选择历史或邻接影像。");
    return value;
  };
  return {
    collectionMode,
    collectionPlannerVersion,
    samplingIntervalMeters,
    radiusMultiplier,
    searchRadiusMeters,
    includeHistory: booleanOption("includeHistory"),
    includeAdjacent: booleanOption("includeAdjacent"),
    historySpatialPolicy: "root-linked",
    ...(collectionPlannerVersion === GSV_COLLECTION_PLANNER_VERSION ? { resultBoundaryPolicy } : {}),
  };
}

export function gsvCollectionPlanFingerprint(collection, geometryFingerprint, seedPoints) {
  return `sha256:${createHash("sha256").update(JSON.stringify({
    ...collection, geometryFingerprint, seedPoints: seedPoints ?? null,
  })).digest("hex")}`;
}
