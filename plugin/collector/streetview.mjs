import { createAreaProbeHttpError } from "../../../sdk/node/src/scheduling.mjs";

import { normalizeAreaSearchMode } from "./geo.mjs";
import { wait } from "./host.mjs";
import { diagnoseStreetViewRequest, fetchDiagnosed } from "./request-diagnostics.mjs";

export async function waitForLegacyProbeDispatch({ index, intervalMs, startedAt, shouldStop, signal }) {
  const targetElapsed = Math.max(0, index * intervalMs);
  while (true) {
    if (shouldStop()) return false;
    const remaining = targetElapsed - (Date.now() - startedAt);
    if (remaining <= 0) return true;
    await wait(Math.min(50, remaining), signal);
  }
}

export function requestTimeoutSignal(timeoutMs, signal) {
  const value = Number(timeoutMs);
  if (!Number.isFinite(value) || value <= 0) throw new Error("请求超时必须为正数。");
  const timeout = AbortSignal.timeout(Math.trunc(value));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function fetchStreetViewMetadata(point, options) {
  const url = new URL("https://maps.googleapis.com/maps/api/streetview/metadata");
  url.searchParams.set("location", `${point.lat},${point.lng}`);
  url.searchParams.set("radius", String(options.radiusMeters));
  if (options.outdoorOnly) url.searchParams.set("source", "outdoor");
  url.searchParams.set("key", options.apiKey);
  return diagnoseStreetViewRequest(point, options, { url, label: "Google metadata" }, async (diagnostics) => {
    const response = await fetchDiagnosed(diagnostics, options.fetchImpl, url, { signal: requestTimeoutSignal(options.timeoutMs ?? 6_000, options.signal) });
    diagnostics.status = response.status;
    if (!response.ok) {
      const error = createAreaProbeHttpError("Google metadata", response);
      await response.body?.cancel();
      throw error;
    }
    diagnostics.phase = "读取或解析 JSON 响应";
    const data = await response.json();
    if (data.status === "ZERO_RESULTS" || data.status === "NOT_FOUND") return null;
    if (data.status !== "OK") {
      const error = new Error(`Google metadata API status ${String(data.status ?? "UNKNOWN")}`);
      error.apiStatus = data.status;
      throw error;
    }
    return data;
  });
}

export async function fetchStreetViewCandidates(point, options) {
  const timeoutMs = options.timeoutMs ?? 6_000;
  const searchMode = normalizeAreaSearchMode(options.searchMode);
  if (searchMode === "geophoto") {
    return fetchStreetViewCandidatesGeoPhoto(point, { ...options, timeoutMs });
  }
  if (searchMode === "rpc") {
    return fetchStreetViewCandidatesRpc(point, { ...options, timeoutMs });
  }
  const raceController = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, raceController.signal]) : raceController.signal;
  const geoPhoto = nonEmptyCandidateResult(fetchStreetViewCandidatesGeoPhoto(point, { ...options, signal, timeoutMs: Math.min(timeoutMs, 2_500) }));
  const rpc = nonEmptyCandidateResult(fetchStreetViewCandidatesRpc(point, { ...options, signal, timeoutMs }));
  try {
    return await Promise.any([geoPhoto, rpc]);
  } catch (error) {
    const settled = await Promise.allSettled([geoPhoto, rpc]);
    const emptyResult = settled.find((item) => item.status === "rejected" && Array.isArray(item.reason?.emptyResult));
    if (emptyResult) return [];
    const failures = settled
      .filter((item) => item.status === "rejected")
      .map((item) => item.reason);
    const messages = failures
      .map((reason) => String(reason?.message ?? reason))
      .filter(Boolean);
    const combinedError = new Error(messages.length ? "Street View search failed: " + [...new Set(messages)].join("; ") : String(error?.message ?? error), { cause: new AggregateError(failures) });
    combinedError.requestDiagnostics = {
      error: failures.map((reason) => reason?.requestDiagnostics?.error ?? String(reason?.message ?? reason)).join("; "),
      requests: failures.map((reason) => reason?.requestDiagnostics).filter(Boolean),
    };
    const retryAfterValues = failures
      .map((reason) => Number(reason?.retryAfterMs))
      .filter((value) => Number.isFinite(value) && value >= 0);
    if (retryAfterValues.length) combinedError.retryAfterMs = Math.max(...retryAfterValues);
    throw combinedError;
  } finally {
    raceController.abort();
    await Promise.allSettled([geoPhoto, rpc]);
  }
}

export async function nonEmptyCandidateResult(promise) {
  const result = await promise;
  if (Array.isArray(result) && result.length > 0) return result;
  const error = new Error("Street View search returned no candidates");
  error.emptyResult = Array.isArray(result) ? result : [];
  throw error;
}

export async function fetchStreetViewCandidatesGeoPhoto(point, options) {
  // Google retired the legacy GeoPhotoService endpoints (SingleImageSearch is decommissioned,
  // the $rpc path returns 404). The current way Google Maps itself enumerates panoramas over an
  // area is the photometa coverage tile at zoom 17: one small request returns every panorama of
  // that tile. We keep the function name/contract so all strategies keep working; the tile cache
  // makes the per-probe calls collapse into roughly one request per covered tile.
  return fetchStreetViewCandidatesCoverageTile(point, options);
}

export const COVERAGE_TILE_CACHE_LIMIT = 50_000;

export function coverageTileCoordinate(lat, lng, zoom = 17) {
  const scale = 2 ** zoom;
  const x = Math.floor(((lng + 180) / 360) * scale);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * scale);
  return { x, y };
}

export async function fetchStreetViewCandidatesCoverageTile(point, options) {
  const { x, y } = options.tileX !== undefined
    ? { x: options.tileX, y: options.tileY } : coverageTileCoordinate(point.lat, point.lng, 17);
  if (![x, y].every(value => Number.isInteger(value) && value >= 0 && value < 2 ** 17)) {
    throw new Error("coverage tile 坐标无效。");
  }
  const cacheKey = `17/${x}/${y}`;
  const tileCache = options.coverageTileCache instanceof Map ? options.coverageTileCache : null;
  let rows = tileCache?.get(cacheKey);
  if (!rows) {
    const url = "https://www.google.com/maps/photometa/ac/v1?pb=!1m1!1smaps_sv.tactile!6m3!1i"
      + x + "!2i" + y + "!3i17!8b1";
    rows = await diagnoseStreetViewRequest(point, options, {
      url, label: "Google coverage tile", tile: cacheKey,
    }, async (diagnostics) => {
      await options.beforeDispatch?.();
      const response = await fetchDiagnosed(diagnostics, options.fetchImpl, url, {
        headers: {
          "user-agent": "Mozilla/5.0 (Windows NT 11.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0",
          "referer": "https://www.google.com/",
          "origin": "https://www.google.com",
        },
        signal: requestTimeoutSignal(options.timeoutMs ?? 6_000, options.signal),
      });
      diagnostics.status = response.status;
      if (!response.ok) {
        const error = createAreaProbeHttpError("Google coverage tile", response);
        await response.body?.cancel();
        throw error;
      }
      diagnostics.phase = "读取响应内容";
      const text = await response.text();
      diagnostics.phase = "解析 JSON 响应";
      const payload = JSON.parse(text.replace(/^[^[{]*/, ""));
      return Array.isArray(payload?.[1]?.[1]) ? payload[1][1] : [];
    });
    if (tileCache) {
      // Keep the cross-job tile cache bounded; entries are cheap and coverage changes rarely.
      if (tileCache.size >= COVERAGE_TILE_CACHE_LIMIT) tileCache.clear();
      tileCache.set(cacheKey, rows);
    }
  }
  return rows
    .filter((row) => row?.[0]?.[0] !== 1)
    .map((row) => {
      const panoid = String(row?.[0]?.[0]?.[1] ?? "");
      const lat = Number(row?.[0]?.[2]?.[0]?.[2]);
      const lng = Number(row?.[0]?.[2]?.[0]?.[3]);
      return {
        pano_id: panoid,
        location: { lat, lng },
        date: "",
        copyright: "Google",
        capture_type: "current",
        current_pano_id: panoid,
      };
    })
    .filter((candidate) => candidate.pano_id
      && Number.isFinite(candidate.location.lat)
      && Number.isFinite(candidate.location.lng));
}

export async function fetchStreetViewCandidatesRpc(point, options) {
  // SingleImageSearch 使用同一组开关返回历史和邻接记录，采集流程分别筛选两类记录。
  const associations = !options.strictSearch || options.includeHistory || options.includeAdjacent;
  const toggles = associations ? [1, 2, 3, 4, 6, 8, 12] : [1, 2, 3, 4, 12];
  const body = [
    ["apiv3", null, null, null, "US"],
    [[null, null, point.lat, point.lng], options.radiusMeters],
    [options.outdoorOnly ? [null, null, 1] : null, ["en", "US"], null, null, null, null, null, null, [2], null,
      [[[2, 1, 2], [3, 1, 2], [10, 1, 2]]]],
    [toggles, null, null, null, [], []],
  ];
  let lastError = null;
  const attemptErrors = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    options.signal?.throwIfAborted();
    try {
      const url = "https://maps.googleapis.com/$rpc/google.internal.maps.mapsjs.v1.MapsJsInternalService/SingleImageSearch";
      return await diagnoseStreetViewRequest(point, options, {
        url, label: "Google Street View RPC", method: "POST", attempt: `${attempt + 1}/2`,
      }, async (diagnostics) => {
        await options.beforeDispatch?.();
        const response = await fetchDiagnosed(diagnostics, options.fetchImpl, url, {
          method: "POST",
          signal: requestTimeoutSignal(options.timeoutMs ?? 6_000, options.signal),
          headers: { "content-type": "application/json+protobuf" },
          body: JSON.stringify(body),
        });
        diagnostics.status = response.status;
        if (!response.ok) {
          const error = createAreaProbeHttpError("Google Street View RPC", response);
          await response.body?.cancel();
          throw error;
        }
        diagnostics.phase = "读取或解析 JSON 响应";
        const data = await response.json();
        return options.strictSearch ? parseGsvSampleResponse(data) : parseStreetViewCandidates(data, point);
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error.code === "GSV_RESPONSE_INVALID" || error.name === "SyntaxError") throw error;
      lastError = error;
      attemptErrors.push(error.requestDiagnostics);
    }
    await wait(160 * (attempt + 1), options.signal);
  }
  if (!options.strictSearch && isRpcEndpointUnavailable(lastError)) {
    try {
      return await fetchStreetViewCandidatesCoverageTile(point, options);
    } catch (error) {
      if (error.requestDiagnostics) error.requestDiagnostics.previousAttempts = attemptErrors;
      throw error;
    }
  }
  if (lastError?.requestDiagnostics) lastError.requestDiagnostics.previousAttempts = attemptErrors.slice(0, -1);
  throw lastError ?? new Error("Google Street View RPC failed");
}

export function parseGsvSampleResponse(data) {
  if (data?.[0]?.[0] === 5) return [];
  const rootPanoId = data?.[1]?.[1]?.[1];
  if (data?.[0]?.[0] !== 0 || typeof rootPanoId !== "string" || !rootPanoId) {
    throw Object.assign(new Error("SingleImageSearch 返回了无效的主全景记录。"), { code: "GSV_RESPONSE_INVALID" });
  }
  const message = data[1];
  const location = message?.[5]?.[0]?.[1]?.[0];
  const date = message?.[6]?.[7];
  const root = {
    pano_id: rootPanoId,
    location: { lat: Number(location?.[2] ?? NaN), lng: Number(location?.[3] ?? NaN) },
    location_source: "image",
    date: Array.isArray(date) ? date.slice(0, 3).join("-") : "",
    copyright: String(message?.[4]?.[0]?.[0]?.[0]?.[0] ?? ""),
    capture_type: "current", current_pano_id: rootPanoId,
  };
  return [root, ...parseStreetViewCandidates(data, { lat: NaN, lng: NaN }).filter(item => item.pano_id !== rootPanoId)];
}

export function extractCallbackJson(text) {
  const marker = text.includes("callbackfunc(") ? "callbackfunc(" : "_xdc_._null(";
  const start = text.indexOf(marker);
  const end = text.lastIndexOf(")");
  if (start < 0 || end < 0 || end <= start) throw new Error("Unexpected Street View GeoPhoto response");
  return JSON.parse(text.slice(start + marker.length, end).trim());
}
export function isRpcEndpointUnavailable(error) {
  const message = String(error?.message ?? error);
  return message.includes("HTTP 404")
    || message.includes("HTTP 403")
    || message.includes("HTTP 429")
    || message.includes("fetch failed")
    || message.includes("timed out")
    || message.includes("GeoPhoto")
    || message.includes("Unexpected Street View");
}

export function parseStreetViewCandidates(data, fallbackPoint) {
  const subset = data?.[1]?.[5]?.[0];
  const rawRows = subset?.[3]?.[0];
  if (!Array.isArray(rawRows)) return [];
  const isGeoPhotoResponse = Array.isArray(subset?.[8]);
  const currentPanoId = String(data?.[1]?.[1]?.[1] ?? "");
  const dates = isGeoPhotoResponse ? parseGeoPhotoDates(subset?.[8]) : new Map();
  // The RPC response carries the current panorama's capture date at
  // data[1][6][7]; it is not repeated in the candidate row.
  const currentDateCell = data?.[1]?.[6]?.[7];
  const currentDate = Array.isArray(currentDateCell)
    ? currentDateCell.slice(0, 3).filter((value) => value !== undefined).join("-")
    : "";
  return rawRows.map((row, index) => {
    const panoId = String(row?.[0]?.[1] ?? "");
    const captureType = currentPanoId
      ? panoId === currentPanoId ? "current" : dates.has(index) ? "historic" : "adjacent"
      : index === 0 ? "current" : dates.has(index) ? "historic" : "adjacent";
    const dateOverride = dates.get(index) || (panoId === currentPanoId ? currentDate : "");
    return parseStreetViewCandidate(row, fallbackPoint, dateOverride, captureType, currentPanoId || panoId);
  }).filter(Boolean);
}

export function parseGeoPhotoDates(rawDates) {
  const dates = new Map();
  if (!Array.isArray(rawDates)) return dates;
  for (const [fallbackIndex, value] of rawDates.entries()) {
    const candidateIndex = Number(value?.[0]);
    const index = Number.isInteger(candidateIndex) && candidateIndex >= 0 ? candidateIndex : fallbackIndex;
    const year = Number(value?.[1]?.[0]);
    const month = Number(value?.[1]?.[1]);
    if (!Number.isFinite(year) || !Number.isFinite(month)) continue;
    dates.set(index, String(Math.trunc(year)).padStart(4, "0") + "-" + String(Math.trunc(month)).padStart(2, "0"));
  }
  return dates;
}

export function parseStreetViewCandidate(row, fallbackPoint, dateOverride = "", captureType = "current", currentPanoId = "") {
  const panoId = row?.[0]?.[1];
  if (!panoId) return null;
  const locationCell = row?.[2]?.[0];
  const dateCell = row?.[6]?.[7]?.[0] ?? row?.[6]?.[0] ?? row?.[8]?.[0];
  const date = dateOverride || (Array.isArray(dateCell)
    ? [dateCell[0], dateCell[1], dateCell[2]].filter((value) => value !== undefined).join("-")
    : "");
  return {
    pano_id: String(panoId),
    location: {
      lat: Number(locationCell?.[2] ?? fallbackPoint.lat),
      lng: Number(locationCell?.[3] ?? fallbackPoint.lng),
    },
    location_source: locationCell?.[2] != null && locationCell?.[3] != null ? "image" : "probe",
    date,
    copyright: String(row?.[4]?.[0] ?? ""),
    capture_type: captureType,
    current_pano_id: currentPanoId,
  };
}

export function captureTypePriority(value) {
  if (value === "current") return 3;
  if (value === "historic") return 2;
  if (value === "adjacent") return 1;
  return 0;
}
export function parseStreetViewDate(value) {
  const [year = "0", month = "0", day = "0"] = String(value ?? "").split("-");
  return {
    year: Number(year) || 0,
    month: Number(month) || 0,
    day: Number(day) || 0,
  };
}

export function matchesDateFilter(date, filter) {
  const value = date.year ? `${date.year.toString().padStart(4, "0")}-${String(date.month || 1).padStart(2, "0")}` : "";
  if (filter.from && value && value < filter.from) return false;
  if (filter.to && value && value > filter.to) return false;
  return true;
}
