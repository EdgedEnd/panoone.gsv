// The GSV area collector (M5): what main.mjs and the service's in-process path
// (service-runtime/area/gsv-collector.js) use. Collection and planning take the
// running process's services as `options.host` (host.mjs).
export { AREA_ERROR_BUDGET, AREA_ERROR_SAMPLE_LIMIT, collectAreaMetadata, createCollectorAreaProbeScheduler } from "./metadata.mjs";
export { previewGsvCollectionPlan } from "./probe-plan.mjs";
export {
  AREA_LEGACY_PLANNER_VERSION, AREA_REGION_GEOMETRY_SCHEMA_VERSION, AREA_REGION_PLANNER_VERSION,
  areaJobPlanIdentity, normalizeAreaJobRequest, updateAreaJobRequest,
} from "./request.mjs";
export { AREA_STRATEGY_MODES, AREA_STRATEGY_VERSION, areaProbeKey, normalizeAreaSearchMode } from "./geo.mjs";
export { sampleResultsFromObservations } from "./collection-results.mjs";
export { AREA_COVERAGE_QA_SCHEMA_VERSION } from "./coverage-qa.mjs";
export { AREA_GAP_CATEGORIES, AREA_GAP_CLASSIFICATION_SCHEMA_VERSION, AREA_GAP_CLASSIFIER_VERSION } from "./gap-classifier.mjs";
