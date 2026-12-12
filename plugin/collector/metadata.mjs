import { setImmediate as yieldExecution } from "node:timers/promises";
import { normalizeBounds, sampleSpatialResults } from "../../../sdk/node/src/geo.mjs";
import { classifyAreaProbeFailure, createAreaProbeScheduler } from "../../../sdk/node/src/scheduling.mjs";
import { prepareAreaCoverageQaAccumulator } from "./coverage-qa.mjs";
import { prepareAreaProbePlan } from "./probe-plan.mjs";
import { createAreaRegion } from "./region.mjs";

import {
  AREA_RESULT_PREVIEW_LIMIT,
  AREA_STRATEGY_MODES,
  AREA_STRATEGY_VERSION,
  areaProbeKey,
  normalizeAreaFilters,
  normalizeDistance,
  strategyForSearchMode,
} from "./geo.mjs";
import { collectorHost } from "./host.mjs";
import { resolveAreaCollectionPolicy } from "./policy.mjs";
import { normalizeAreaJobRequest } from "./request.mjs";
import { collectGsvModeMetadata } from "./collection-runner.mjs";
import { describeAreaNetworkRoute } from "./request-diagnostics.mjs";
import {
  captureTypePriority,
  fetchStreetViewCandidates,
  fetchStreetViewMetadata,
  isRpcEndpointUnavailable,
  matchesDateFilter,
  parseStreetViewDate,
  waitForLegacyProbeDispatch,
} from "./streetview.mjs";

export const AREA_ERROR_SAMPLE_LIMIT = 200;
export const AREA_ERROR_BUDGET = 200;

export function createCollectorAreaProbeScheduler(options = {}) {
  return createAreaProbeScheduler({
    concurrency: options.concurrency,
    initialConcurrency: options.initialConcurrency,
    mode: options.schedulerMode,
    fallbackConcurrency: 24,
    fallbackInitialConcurrency: 32,
    minConcurrency: 4,
    maxConcurrency: 512,
  });
}

export async function collectAreaMetadata(body, options = {}) {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const host = collectorHost(options.host);
  body = normalizeAreaJobRequest(body);
  if (body.collectionMode) return collectGsvModeMetadata(body, options);
  const bounds = body.regionGeometry ? undefined : normalizeBounds(body.boundsCoordinates);
  const crawlingDistanceMeters = normalizeDistance(body.crawlingDistanceMeters);
  // P7 Feature 139: consume the request policy fields instead of re-deriving
  // them here. Absent fields fall back to the shared legacy defaults.
  const policy = resolveAreaCollectionPolicy(body, { searchMode: options.searchMode });
  const requestedStrategy = policy.strategy;
  const requestOptions = {
    outdoorOnly: body.options?.outdoorOnly !== false,
    includeHistory: body.options?.includeHistory !== false,
    searchType: policy.searchType,
    legacyCompatibility: policy.legacyCompatibility,
  };
  const filters = normalizeAreaFilters(body.filters);
  const usesOfficialMetadata = policy.usesOfficialMetadata;
  const usesStreetViewDownloadCompatibility = requestOptions.legacyCompatibility && !usesOfficialMetadata;
  const searchMode = policy.searchMode;
  const networkRoute = describeAreaNetworkRoute(body.options, host);
  const usesRecommendedHybrid = requestedStrategy === "hybrid" && !usesOfficialMetadata;
  const plan = await prepareAreaProbePlan({
    bounds,
    ...(body.regionGeometry ? { regionGeometry: body.regionGeometry } : {}),
    plannerVersion: body.plannerVersion,
    geometryFingerprint: body.geometryFingerprint,
    crawlingDistanceMeters,
    seedPoints: body.seedPoints,
    usesOfficialMetadata,
    usesStreetViewDownloadCompatibility,
    usesRecommendedHybrid,
  }, { shouldCancel: options.shouldCancel, onProgress: options.onPlanningProgress,
    memoryBudgetBytes: options.planningMemoryBudgetBytes, host });
  const checkedPoints = plan.points;
  const completedProbeKeys = options.completedProbeKeys instanceof Set ? options.completedProbeKeys : new Set();
  const pendingPoints = completedProbeKeys.size ? [] : checkedPoints;
  if (completedProbeKeys.size) {
    for (let index = 0; index < checkedPoints.length; index += 1) {
      const point = checkedPoints[index];
      if (!completedProbeKeys.has(areaProbeKey(point))) pendingPoints.push(point);
      if ((index + 1) % 16384 === 0) {
        options.onPlanningProgress?.({ stage: "resuming", processedCandidates: index + 1, totalPoints: checkedPoints.length });
        await yieldExecution();
        if (options.shouldCancel?.()) { plan.cancelled = true; break; }
      }
    }
  }
  const resumedSuccessResults = Array.isArray(options.resumeSuccessResults) ? options.resumeSuccessResults : [];
  const initialCheckedLocationCount = plan.cancelled ? completedProbeKeys.size : checkedPoints.length - pendingPoints.length;
  const legacyConcurrency = Math.max(1, Math.min(64, pendingPoints.length || 1));
  const probeScheduler = createCollectorAreaProbeScheduler(usesStreetViewDownloadCompatibility
    ? {
        ...options,
        concurrency: legacyConcurrency,
        initialConcurrency: legacyConcurrency,
        schedulerMode: "fixed-concurrency",
      }
    : options);
  const concurrency = probeScheduler.concurrency;
  const executionStrategy = usesOfficialMetadata
    ? "metadata-grid"
    : usesStreetViewDownloadCompatibility
      ? "streetviewdownload-geophoto"
    : plan.seedPointCount
      ? `client-coverage-seeds-${searchMode}`
      : usesRecommendedHybrid
        ? "recommended-hybrid-geophoto"
        : strategyForSearchMode(searchMode);
  const coverage = {
    plannerVersion: plan.plannerVersion,
    geometryFingerprint: plan.geometryFingerprint,
    strategy: requestedStrategy,
    strategyVersion: AREA_STRATEGY_VERSION,
    executionStrategy,
    probeSpacingMeters: plan.probeSpacingMeters,
    rangePreparation: plan.regionSummary,
    probeDensity: plan.probeDensity ?? null,
    checkedLocations: Math.max(checkedPoints.length, initialCheckedLocationCount),
    concurrency,
    initialConcurrency: probeScheduler.initialConcurrency,
    minConcurrency: probeScheduler.minConcurrency,
    maxConcurrency: probeScheduler.maxConcurrency,
    schedulerVersion: probeScheduler.version,
    schedulerMode: probeScheduler.mode,
    outdoorOnly: requestOptions.outdoorOnly,
    searchMode,
    coveragePasses: usesStreetViewDownloadCompatibility
      ? ["streetviewdownload-multiscale-geophoto"]
      : usesRecommendedHybrid ? ["dense-geophoto", "legacy-wide-geophoto"] : [searchMode],
    serverFeatureFlags: [
      "area-strategy-contract",
      ...(body.regionGeometry ? ["area-region-geometry-v2"] : []),
      "coverage-qa-summary-v1",
      "coverage-gap-classification-v1",
      ...(usesStreetViewDownloadCompatibility ? ["streetviewdownload-compat-v1"] : []),
      ...AREA_STRATEGY_MODES.map((strategy) => `strategy:${strategy}`),
    ],
    estimateSource: "server-plan",
  };
  const input = {
    strategy: requestedStrategy,
    ...(body.regionGeometry ? { regionGeometry: body.regionGeometry } : { boundsCoordinates: bounds }),
    plannerVersion: body.plannerVersion,
    geometryFingerprint: body.geometryFingerprint,
    crawlingDistanceMeters,
    options: { ...requestOptions, searchMode },
    filters,
    seedPointCount: plan.seedPointCount,
  };
  const cancelledResult = () => ({
    successResults: resumedSuccessResults,
    errorResults: [],
    checkedLocations: initialCheckedLocationCount,
    downloadTime: now(),
    durationMillis: Math.max(0, now() - startedAt),
    input,
    uniquePanoIds: resumedSuccessResults.map((item) => item.panoId),
    errorCount: 0,
    terminationReason: "cancelled",
    coverage,
    coverageQa: null,
    filters,
  });
  if (plan.cancelled || options.shouldCancel?.()) return cancelledResult();
  const coverageQa = await prepareAreaCoverageQaAccumulator({
    ...(body.regionGeometry ? { regionGeometry: body.regionGeometry } : { boundsCoordinates: bounds }),
    probes: checkedPoints,
    probeSpacingMeters: coverage.probeSpacingMeters,
    outdoorOnly: requestOptions.outdoorOnly,
  }, { shouldCancel: options.shouldCancel, onProgress: options.onPlanningProgress });
  if (!coverageQa || options.shouldCancel?.()) return cancelledResult();
  let resumedProbesWithoutObservations = 0;
  for (let index = 0; index < checkedPoints.length; index += 1) {
    const point = checkedPoints[index];
    const key = areaProbeKey(point);
    if (completedProbeKeys.has(key)) {
      const observation = options.completedProbeObservations?.get(key);
      if (observation) coverageQa.recordProbe(point, { ...observation, status: "completed" });
      else { coverageQa.recordResumedProbe(point); resumedProbesWithoutObservations += 1; }
    }
    if ((index + 1) % 16384 === 0) {
      await yieldExecution();
      if (options.shouldCancel?.()) return cancelledResult();
    }
  }
  const region = createAreaRegion(body.regionGeometry ?? bounds, { simplify: false });

  options.onPlan?.({
    input,
    coverage,
    progress: {
      checkedLocations: initialCheckedLocationCount,
      totalLocations: checkedPoints.length,
      uniquePanoIds: resumedSuccessResults.length,
      errorCount: 0,
    },
  });

  if (options.shouldCancel?.()) return cancelledResult();

  if (usesOfficialMetadata && !options.googleMapsKey) {
    const finishedAt = now();
    coverageQa.recordAllRemainingAsFailed();
    const result = {
      successResults: [],
      errorResults: [{ message: "GOOGLE_MAPS_API_KEY or GOOGLE_MAPS_API_KEY_FILE is required on the server." }],
      checkedLocations: checkedPoints.length,
      downloadTime: finishedAt,
      durationMillis: Math.max(0, finishedAt - startedAt),
      input,
      uniquePanoIds: [],
      observationMetrics: {
        candidateObservations: 0,
        acceptedObservations: 0,
        duplicateObservations: 0,
        filteredObservations: 0,
        probesWithCandidates: 0,
        failedProbes: checkedPoints.length,
      },
      errorCount: 1,
      errorSampleLimit: AREA_ERROR_SAMPLE_LIMIT,
      errorSampleTruncated: false,
      terminationReason: "configuration-error",
      coverage,
      coverageQa: coverageQa.snapshot(),
      filters,
    };
    options.onProgress?.({ checkedLocations: checkedPoints.length, totalLocations: checkedPoints.length, uniquePanoIds: 0, errorCount: 1 });
    return result;
  }

  const unique = new Map(resumedSuccessResults
    .filter((item) => item?.panoId)
    .map((item) => [item.panoId, { ...item }]));
  const errorResults = [];
  const livePreview = sampleSpatialResults(resumedSuccessResults, AREA_RESULT_PREVIEW_LIMIT)
    .map((item) => ({ panoId: item.panoId, location: item.location, date: item.date }));
  const resumedStatistics = coverageQa.snapshot().probeSummary;
  let candidateObservationCount = resumedStatistics.candidateObservations;
  let acceptedObservationCount = resumedStatistics.acceptedObservations;
  let duplicateObservationCount = resumedStatistics.duplicateObservations;
  let filteredObservationCount = resumedStatistics.filteredObservations;
  let probesWithCandidates = resumedStatistics.probesWithCandidates;
  let failedProbeCount = 0;
  let checkedLocationCount = initialCheckedLocationCount;
  let shouldStop = false;
  let stopReason = null;
  let lastProgressAt = 0;
  const legacyDispatchStartedAt = Date.now();
  const requestedLegacyInterval = Number(options.legacyRequestIntervalMs ?? 150);
  const legacyRequestIntervalMs = Number.isFinite(requestedLegacyInterval)
    ? Math.max(0, requestedLegacyInterval)
    : 150;
  const emitProgress = (force = false) => {
    const timestamp = now();
    if (!force && checkedLocationCount % 25 !== 0 && timestamp - lastProgressAt < 500) return;
    lastProgressAt = timestamp;
    options.onProgress?.({
      checkedLocations: checkedLocationCount,
      totalLocations: checkedPoints.length,
      uniquePanoIds: unique.size,
      errorCount: failedProbeCount,
      previewLocations: livePreview,
    });
  };

  await probeScheduler.run({
    probes: pendingPoints,
    onState: options.onSchedulerState,
    getStopReason: () => stopReason,
    shouldStop: () => {
      if (options.shouldCancel?.()) {
        shouldStop = true;
        stopReason = "cancelled";
      } else if (filters.sampleSize > 0 && unique.size >= filters.sampleSize) {
        shouldStop = true;
        stopReason = "sample-limit";
      }
      return shouldStop;
    },
    execute: async (point, schedulerContext) => {
      if (usesStreetViewDownloadCompatibility) {
        const shouldDispatch = await waitForLegacyProbeDispatch({
          index: schedulerContext.index,
          intervalMs: legacyRequestIntervalMs,
          startedAt: legacyDispatchStartedAt,
          shouldStop: () => shouldStop || options.shouldCancel?.() === true,
            signal: options.signal,
        });
        if (!shouldDispatch) return { outcome: "empty", pressure: "normal" };
      }
      let schedulerFeedback = { outcome: "success", pressure: "normal" };
      let probeStatus = "completed";
      const probeObservation = {
        hasCandidates: false,
        candidateObservations: 0,
        acceptedObservations: 0,
        duplicateObservations: 0,
        filteredObservations: 0,
        outsideAreaObservations: 0,
        dateFilteredObservations: 0,
        copyrightFilteredObservations: 0,
        unattributedFilteredObservations: 0,
        newUniquePanoIds: 0,
        acceptedPanoIds: [],
      };
      try {
      const metadataOptions = {
        apiKey: options.googleMapsKey,
        fetchImpl: options.fetchImpl ?? fetch,
        outdoorOnly: requestOptions.outdoorOnly,
        radiusMeters: Math.max(20, Math.ceil(crawlingDistanceMeters / 2)),
        timeoutMs: options.fetchTimeoutMs ?? 6_000,
        signal: options.signal,
        networkRoute,
        host,
        proxyUrl: body.options?.proxyUrl,
        noProxy: body.options?.noProxy,
      };
      let panoramas;
      if (usesOfficialMetadata) {
        panoramas = [await fetchStreetViewMetadata(point, metadataOptions)];
      } else {
        try {
          panoramas = await fetchStreetViewCandidates(point, {
            fetchImpl: options.fetchImpl ?? fetch,
            radiusMeters: Number(point.searchRadiusMeters)
              || Math.max(35, Math.min(120, Math.ceil(crawlingDistanceMeters / 8))),
            timeoutMs: options.fetchTimeoutMs ?? 6_000,
            signal: options.signal,
            networkRoute,
            host,
            proxyUrl: body.options?.proxyUrl,
            noProxy: body.options?.noProxy,
            searchMode,
            searchProfile: point.searchProfile,
            outdoorOnly: requestOptions.outdoorOnly,
            // One tile cache per collector run keeps repeated probes cheap without leaking state
            // between independent runs (or tests) that reuse the same option object shape.
            coverageTileCache: (options.coverageTileCache ??= new Map()),
          });
        } catch (error) {
          if (!options.googleMapsKey || !isRpcEndpointUnavailable(error)) throw error;
          const fallback = await fetchStreetViewMetadata(point, metadataOptions);
          panoramas = fallback ? [fallback] : [];
        }
      }
      const hasCandidate = panoramas.some((metadata) => metadata?.pano_id);
      if (hasCandidate) probesWithCandidates += 1;
      probeObservation.hasCandidates = hasCandidate;
      schedulerFeedback = { outcome: hasCandidate ? "success" : "empty", pressure: "normal" };
      for (const metadata of panoramas) {
        if (options.shouldCancel?.()) {
          probeStatus = "failed";
          shouldStop = true;
          stopReason = "cancelled";
          break;
        }
        if (!metadata?.pano_id) continue;
        candidateObservationCount += 1;
        probeObservation.candidateObservations += 1;
        if (unique.has(metadata.pano_id)) {
          const existing = unique.get(metadata.pano_id);
          if (captureTypePriority(metadata.capture_type) > captureTypePriority(existing.captureType)) {
            existing.captureType = metadata.capture_type;
          }
          acceptedObservationCount += 1;
          duplicateObservationCount += 1;
          probeObservation.acceptedObservations += 1;
          probeObservation.duplicateObservations += 1;
          probeObservation.acceptedPanoIds.push(metadata.pano_id);
          continue;
        }
        const location = {
          lat: Number(metadata.location?.lat ?? point.lat),
          lng: Number(metadata.location?.lng ?? point.lng),
        };
        if (!filters.includeOutOfBounds && !region.originalContains(location)) {
          filteredObservationCount += 1;
          probeObservation.filteredObservations += 1;
          probeObservation.outsideAreaObservations += 1;
          continue;
        }
        const date = parseStreetViewDate(metadata.date);
        if (requestOptions.includeHistory === false && metadata.capture_type === "historic") continue;
        if (!matchesDateFilter(date, filters.date)) {
          filteredObservationCount += 1;
          probeObservation.filteredObservations += 1;
          probeObservation.dateFilteredObservations += 1;
          continue;
        }
        if (filters.copyright && !String(metadata.copyright ?? "").toLowerCase().includes(filters.copyright.toLowerCase())) {
          filteredObservationCount += 1;
          probeObservation.filteredObservations += 1;
          probeObservation.copyrightFilteredObservations += 1;
          continue;
        }
        acceptedObservationCount += 1;
        probeObservation.acceptedObservations += 1;
        probeObservation.newUniquePanoIds += 1;
        probeObservation.acceptedPanoIds.push(metadata.pano_id);
        const accepted = {
          panoId: metadata.pano_id,
          location,
          location_source: metadata.location_source ?? (metadata.location ? "image" : "probe"),
          date,
          adjacentPanoramas: [],
          historicPanoramas: [],
          copyright: metadata.copyright ?? "",
          captureType: metadata.capture_type ?? "current",
          field_sources: { copyright: metadata.copyright ? "metadata" : "missing", captureType: metadata.capture_type ? "metadata" : "default" },
          current_pano_id: metadata.current_pano_id ?? metadata.pano_id,
          discoveryPass: point.searchProfile ?? "dense-geophoto",
          _currentPanoId: metadata.current_pano_id ?? metadata.pano_id,
          error: false,
        };
        unique.set(metadata.pano_id, accepted);
        if (livePreview.length < AREA_RESULT_PREVIEW_LIMIT) {
          livePreview.push({ panoId: accepted.panoId, location: accepted.location, date: accepted.date });
        }
        options.onAccepted?.(accepted);
        if (filters.sampleSize > 0 && unique.size >= filters.sampleSize) {
          shouldStop = true;
          stopReason = "sample-limit";
          break;
        }
      }
      } catch (error) {
        probeStatus = "failed";
        if (options.signal?.aborted) {
          shouldStop = true;
          stopReason = "cancelled";
          return { outcome: "empty", pressure: "normal" };
        }
        schedulerFeedback = classifyAreaProbeFailure(error);
        if (options.onProbeFinished && ["rate-limit", "timeout", "server-error", "transport", "quota"].includes(schedulerFeedback.category)) {
          shouldStop = true;
          stopReason = "transport-error";
        }
        if ([400, 401, 403].includes(error?.status) || /REQUEST_DENIED|INVALID_REQUEST/i.test(String(error?.message))) {
          shouldStop = true;
          stopReason = "configuration-error";
        }
        failedProbeCount += 1;
        options.onError?.(error);
        if (errorResults.length < AREA_ERROR_SAMPLE_LIMIT) {
          errorResults.push({ location: point, message: String(error.message ?? error), error: true,
            ...(error.requestDiagnostics ? { diagnostics: error.requestDiagnostics } : {}) });
        }
        const minimumErrorSample = Math.min(1000, Math.max(500, Math.ceil(checkedPoints.length * 0.1)));
        if (unique.size === 0 && checkedLocationCount >= minimumErrorSample && failedProbeCount >= AREA_ERROR_BUDGET) {
          shouldStop = true;
          stopReason = "error-budget";
        }
      } finally {
        coverageQa.recordProbe(point, { status: probeStatus, ...probeObservation });
        checkedLocationCount += 1;
        options.onProbeFinished?.(point, probeStatus, probeObservation);
        emitProgress();
      }
      return schedulerFeedback;
    },
  });
  emitProgress(true);

  const successResults = [...unique.values()];
  for (const item of successResults) {
    if (item.captureType === "current" || !item._currentPanoId || item._currentPanoId === item.panoId) continue;
    const current = unique.get(item._currentPanoId);
    if (!current) continue;
    const relation = {
      panoId: item.panoId,
      location: item.location,
      date: item.date,
    };
    if (item.captureType === "historic") current.historicPanoramas.push(relation);
    else current.adjacentPanoramas.push(relation);
  }
  for (const item of successResults) delete item._currentPanoId;
  const finishedAt = now();
  return {
    successResults,
    errorResults,
    checkedLocations: checkedLocationCount,
    downloadTime: finishedAt,
    durationMillis: Math.max(0, finishedAt - startedAt),
    input,
    uniquePanoIds: successResults.map((item) => item.panoId),
    observationMetrics: {
      candidateObservations: candidateObservationCount,
      acceptedObservations: acceptedObservationCount,
      duplicateObservations: duplicateObservationCount,
      filteredObservations: filteredObservationCount,
      probesWithCandidates,
      failedProbes: failedProbeCount,
    },
    errorCount: failedProbeCount,
    errorSampleLimit: AREA_ERROR_SAMPLE_LIMIT,
    errorSampleTruncated: failedProbeCount > errorResults.length,
    terminationReason: stopReason,
    coverage,
    coverageQa: { ...coverageQa.snapshot(), historicalObservationStatisticsComplete: resumedProbesWithoutObservations === 0,
      resumedProbesWithoutObservations },
    filters,
  };
}
