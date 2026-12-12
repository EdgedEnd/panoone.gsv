import {
  normalizeAreaSearchMode,
  normalizeAreaStrategy,
  resolveAreaStrategy,
  strategyFromLegacyOptions,
} from "./geo.mjs";

/**
 * Unified legacy area collection policy (P7 Feature 139).
 *
 * Mirrors `mapillary-runtime/area_policy.py` and the Rust `AreaMetadataOptions`
 * defaults so an absent policy field resolves the same way on every launch path.
 */
export const AREA_LEGACY_STRATEGY = "fast-geophoto";
export const AREA_LEGACY_SEARCH_MODE = "geophoto";
export const AREA_LEGACY_SEARCH_TYPE = "SVV_TILE_RPC_PHOTO";

function optionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalSearchMode(value) {
  const mode = optionalString(value);
  return mode ? normalizeAreaSearchMode(mode) : undefined;
}

function optionalBoolean(value) {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * Resolve the collector policy from explicit request fields.
 *
 * Explicit `searchMode` / `legacyCompatibility` win over strategy-derived
 * defaults. The service keeps accepting older requests that predate the policy
 * fields: an absent `legacyCompatibility` resolves to the legacy grid only when
 * the request names no policy at all, while requests that already name a
 * strategy/searchMode/searchType keep their historical non-legacy scheduler.
 */
export function resolveAreaCollectionPolicy(body = {}, defaults = {}) {
  if (body.collectionMode) return {
    strategy: body.collectionMode === "tile" ? "fast-geophoto" : "dense-rpc-grid",
    searchType: AREA_LEGACY_SEARCH_TYPE,
    searchMode: body.collectionMode === "tile" ? "geophoto" : "rpc",
    legacyCompatibility: false,
    usesOfficialMetadata: false,
  };
  const options = body?.options && typeof body.options === "object" ? body.options : {};
  const defaultSearchMode = defaults.searchMode ?? AREA_LEGACY_SEARCH_MODE;
  const explicitStrategy = optionalString(body.strategy ?? options.strategy);
  const explicitSearchMode = optionalSearchMode(options.searchMode ?? options.search_mode);
  const explicitLegacyCompatibility = optionalBoolean(
    options.legacyCompatibility ?? options.legacy_compatibility,
  );
  const requestedStrategy = explicitStrategy
    ? normalizeAreaStrategy(explicitStrategy)
    : strategyFromLegacyOptions(options, defaultSearchMode);
  const strategyContract = resolveAreaStrategy(requestedStrategy, options, defaultSearchMode);
  const usesOfficialMetadata = strategyContract.searchType === "METADATA_GRID";
  const searchMode = usesOfficialMetadata
    ? "metadata"
    : explicitSearchMode ?? strategyContract.searchMode;
  const namesPolicy = Boolean(
    explicitStrategy
      || explicitSearchMode
      || optionalString(options.searchType)
      || optionalString(options.strategy),
  );
  const legacyCompatibility = explicitLegacyCompatibility ?? !namesPolicy;
  return {
    strategy: requestedStrategy,
    searchType: strategyContract.searchType,
    searchMode,
    legacyCompatibility,
    usesOfficialMetadata,
  };
}
