import { classifyAreaProbeFailure, createAreaProbeScheduler } from "../../../sdk/node/src/scheduling.mjs";
import { prepareAreaProbePlan } from "./probe-plan.mjs";
import { createAreaRegion } from "./region.mjs";
import { collectorHost, wait } from "./host.mjs";
import { normalizeAreaFilters, AREA_RESULT_PREVIEW_LIMIT } from "./geo.mjs";
import { fetchStreetViewCandidatesCoverageTile, fetchStreetViewCandidatesRpc, matchesDateFilter } from "./streetview.mjs";
import { mergeGsvResult, selectGsvSampleCandidates, sampleResultsFromObservations } from "./collection-results.mjs";
import { GSV_LEGACY_COLLECTION_PLANNER_VERSION, GSV_REQUEST_INTERVAL_MS } from "./collection-options.mjs";

const dispatchByRoute = new Map();

export async function collectGsvModeMetadata(body, options = {}) {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const host = collectorHost(options.host);
  const plan = await prepareAreaProbePlan(body, { shouldCancel: options.shouldCancel,
    onProgress: options.onPlanningProgress, memoryBudgetBytes: options.planningMemoryBudgetBytes, host });
  const region = createAreaRegion(body.regionGeometry ?? body.boundsCoordinates, { simplify: false });
  const filters = normalizeAreaFilters(body.filters);
  filters.includeOutOfBounds = body.collectionPlannerVersion !== GSV_LEGACY_COLLECTION_PLANNER_VERSION;
  const outdoorOnly = body.options?.outdoorOnly !== false;
  const completed = options.completedProbeKeys ?? new Set();
  const observations = new Map(options.completedProbeObservations ?? []);
  const pending = plan.points.filter(point => !completed.has(point.unitId));
  if (!plan.cancelled && plan.points.length - pending.length !== completed.size) throw new Error("journal 中的已完成任务与当前采集规划不一致。");
  const unique = new Map((options.resumeSuccessResults ?? []).map(item => [item.panoId, {
    ...item, historicPanoramas: [...(item.historicPanoramas ?? [])], adjacentPanoramas: [...(item.adjacentPanoramas ?? [])],
  }]));
  if (filters.sampleSize > 0 && unique.size > filters.sampleSize) {
    throw new Error("已保存的记录数量超过 sampleSize，请创建新的采集任务。");
  }
  const preview = [...unique.values()].slice(0, AREA_RESULT_PREVIEW_LIMIT).map(({ panoId, location, date }) => ({ panoId, location, date }));
  const errorResults = [];
  const scheduler = createAreaProbeScheduler({ concurrency: options.concurrency ?? 512,
    initialConcurrency: options.initialConcurrency ?? 32, minConcurrency: 1, maxConcurrency: 512,
    mode: options.schedulerMode ?? "adaptive-concurrency" });
  const coverage = { strategy: body.collectionMode === "tile" ? "fast-geophoto" : "dense-rpc-grid",
    executionStrategy: `gsv-${body.collectionMode}-units`, collectionMode: body.collectionMode,
    probeSpacingMeters: body.samplingIntervalMeters, searchRadiusMeters: body.searchRadiusMeters,
    requestedSpacingMeters: body.samplingIntervalMeters, probeSpacingMeaning: "target",
    resultBoundaryPolicy: body.collectionPlannerVersion === GSV_LEGACY_COLLECTION_PLANNER_VERSION ? "region" : "query-unit",
    outdoorOnly,
    checkedLocations: plan.points.length, collectionPlan: plan.collectionSummary,
    plannerVersion: body.plannerVersion, geometryFingerprint: body.geometryFingerprint,
    collectionPlannerVersion: body.collectionPlannerVersion, collectionPlanFingerprint: body.collectionPlanFingerprint,
    concurrency: scheduler.concurrency, initialConcurrency: scheduler.initialConcurrency,
    minConcurrency: scheduler.minConcurrency, maxConcurrency: scheduler.maxConcurrency,
    requestIntervalMs: GSV_REQUEST_INTERVAL_MS, requestIntervalScope: "process-route",
    schedulerVersion: scheduler.version, schedulerMode: scheduler.mode };
  let checked = plan.points.length - pending.length;
  let failed = 0;
  let requestAttempts = options.resumeRequestAttempts ?? 0;
  let candidateObservations = 0;
  let acceptedObservations = 0;
  let filteredObservations = 0;
  let duplicateObservations = 0;
  for (const observation of observations.values()) {
    candidateObservations += Number(observation.candidateObservations ?? 0);
    acceptedObservations += Number(observation.acceptedObservations ?? 0);
    filteredObservations += Number(observation.filteredObservations ?? 0);
    duplicateObservations += Number(observation.duplicateObservations ?? 0);
  }
  let stopReason = plan.cancelled ? "cancelled" : filters.sampleSize > 0 && unique.size >= filters.sampleSize ? "sample-limit" : null;
  const cancelled = () => options.shouldCancel?.() === true || options.signal?.aborted === true;
  let lastProgressAt = now();
  let lastProgressChecked = checked;
  const progress = (force = false) => {
    const timestamp = now();
    if (!force && checked - lastProgressChecked < 25 && timestamp - lastProgressAt < 500) return;
    lastProgressAt = timestamp;
    lastProgressChecked = checked;
    options.onProgress?.({ checkedLocations: checked, totalLocations: plan.points.length,
      uniquePanoIds: unique.size, errorCount: failed, requestAttempts, previewLocations: preview });
  };
  const result = () => ({ successResults: [...unique.values()], errorResults,
    checkedLocations: checked, requestAttempts, downloadTime: now(), durationMillis: Math.max(0, now() - startedAt),
    input: body, uniquePanoIds: [...unique.keys()], coverage, coverageQa: null, filters,
    sampleResults: sampleResultsFromObservations(observations), errorCount: failed,
    errorSampleLimit: 200, errorSampleTruncated: failed > errorResults.length,
    terminationReason: cancelled() ? "cancelled" : stopReason,
    observationMetrics: { candidateObservations, acceptedObservations, filteredObservations,
      duplicateObservations, failedProbes: failed } });
  options.onPlan?.({ input: body, coverage, progress: { checkedLocations: checked,
    totalLocations: plan.points.length, uniquePanoIds: unique.size, errorCount: 0 } });
  if (plan.cancelled || cancelled() || stopReason === "sample-limit") return result();
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolvedRoute = host.resolveNetwork(body.options?.proxyUrl, { noProxy: body.options?.noProxy,
    targetUrl: "https://www.google.com/maps/photometa/ac/v1" });
  const route = resolvedRoute.route === "proxy" ? resolvedRoute.proxyUrl : "direct";
  const dispatch = dispatchByRoute.get(route) ?? { tail: Promise.resolve(), next: 0 };
  dispatchByRoute.set(route, dispatch);
  const beforeDispatch = async () => {
    const previous = dispatch.tail;
    let release;
    dispatch.tail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      while (Date.now() < dispatch.next) {
        if (cancelled() || stopReason !== null) throw new DOMException("采集已停止。", "AbortError");
        await wait(Math.min(50, dispatch.next - Date.now()), options.signal);
      }
      if (cancelled() || stopReason !== null) throw new DOMException("采集已停止。", "AbortError");
      dispatch.next = Date.now() + GSV_REQUEST_INTERVAL_MS;
    } finally {
      release();
    }
  };
  await scheduler.run({ probes: pending, onState: options.onSchedulerState,
    shouldStop: () => cancelled() || stopReason !== null,
    getStopReason: () => cancelled() ? "cancelled" : stopReason,
    execute: async point => {
      let status = "completed";
      const observation = { unitKind: body.collectionMode, hasCandidates: false,
        candidateObservations: 0, acceptedObservations: 0, duplicateObservations: 0,
        filteredObservations: 0, newUniquePanoIds: 0, acceptedPanoIds: [], requestAttempts: 0,
        ...(body.collectionMode === "sample" ? { sampleId: point.unitId, location: { lat: point.lat, lng: point.lng },
          searchRadiusMeters: body.searchRadiusMeters, rootPanoId: null, matches: [] } : {}),
      };
      try {
        const requestOptions = { beforeDispatch, fetchImpl: (url, init) => {
          requestAttempts += 1;
          observation.requestAttempts += 1;
          return fetchImpl(url, init);
        }, timeoutMs: options.fetchTimeoutMs ?? 6000,
          signal: options.signal, host, proxyUrl: body.options?.proxyUrl, noProxy: body.options?.noProxy, strictSearch: true, outdoorOnly,
          radiusMeters: body.searchRadiusMeters, includeHistory: body.includeHistory,
          includeAdjacent: body.includeAdjacent, tileX: point.tileX, tileY: point.tileY };
        const candidates = body.collectionMode === "tile"
          ? await fetchStreetViewCandidatesCoverageTile(point, requestOptions)
          : await fetchStreetViewCandidatesRpc(point, requestOptions);
        observation.hasCandidates = candidates.length > 0;
        observation.candidateObservations = candidates.length;
        candidateObservations += candidates.length;
        const selection = body.collectionMode === "sample" ? selectGsvSampleCandidates(candidates, point, body, region)
          : { selected: candidates.filter(candidate => body.collectionPlannerVersion !== GSV_LEGACY_COLLECTION_PLANNER_VERSION
            || region.originalContains(candidate.location)).map(candidate => ({ candidate })), rootPanoId: null };
        if (body.collectionMode === "sample") observation.rootPanoId = selection.rootPanoId;
        const changed = new Set();
        for (const { candidate, match } of selection.selected) {
          if (!unique.has(candidate.pano_id) && filters.sampleSize > 0 && unique.size >= filters.sampleSize) continue;
          const existing = unique.get(candidate.pano_id);
          const item = mergeGsvResult(existing, candidate);
          if (!matchesDateFilter(item.date, filters.date)
            || filters.copyright && !String(item.copyright).toLowerCase().includes(filters.copyright.toLowerCase())) continue;
          if (unique.has(item.panoId)) {
            observation.duplicateObservations += 1;
            duplicateObservations += 1;
          } else {
            observation.newUniquePanoIds += 1;
            if (preview.length < AREA_RESULT_PREVIEW_LIMIT) preview.push({ panoId: item.panoId, location: item.location, date: item.date });
          }
          unique.set(item.panoId, item);
          if (item !== existing) changed.add(item.panoId);
          observation.acceptedPanoIds.push(item.panoId);
          observation.acceptedObservations += 1;
          acceptedObservations += 1;
          if (match) observation.matches.push(match);
        }
        observation.filteredObservations = candidates.length - observation.acceptedObservations;
        filteredObservations += observation.filteredObservations;
        const root = unique.get(selection.rootPanoId);
        if (root && body.collectionMode === "sample") {
          for (const match of observation.matches) {
            if (match.relation === "current") continue;
            const child = unique.get(match.panoId);
            const relations = match.relation === "historic" ? root.historicPanoramas : root.adjacentPanoramas;
            const relation = relations.find(item => item.panoId === child.panoId);
            if (!relation) {
              relations.push({ panoId: child.panoId, location: child.location, date: child.date });
              changed.add(root.panoId);
            } else if (relation.date.year !== child.date.year || relation.date.month !== child.date.month || relation.date.day !== child.date.day) {
              relation.date = child.date;
              changed.add(root.panoId);
            }
          }
        }
        for (const panoId of changed) options.onAccepted?.(unique.get(panoId));
        observations.set(point.unitId, observation);
        if (filters.sampleSize > 0 && unique.size >= filters.sampleSize) stopReason = "sample-limit";
        return { outcome: candidates.length ? "success" : "empty", pressure: "normal" };
      } catch (error) {
        status = "failed";
        if (cancelled() || stopReason === "sample-limit" || stopReason !== null && observation.requestAttempts === 0) return { outcome: "empty", pressure: "normal" };
        if (error.code === "GSV_RESPONSE_INVALID" || error.name === "SyntaxError") {
          stopReason = "configuration-error";
          throw error;
        }
        if ([400, 401, 403].includes(error.status)) stopReason = "configuration-error";
        failed += 1;
        if (errorResults.length < 200) errorResults.push({ location: point, message: error.message, error: true });
        options.onError?.(error);
        return { outcome: "failure", ...classifyAreaProbeFailure(error) };
      } finally {
        checked += 1;
        options.onProbeFinished?.(point, status, observation);
        progress();
      }
    },
  });
  progress(true);
  return result();
}
