import { geographiclib } from "../vendor/geo-libs.bundle.mjs";
import { parseStreetViewDate, captureTypePriority } from "./streetview.mjs";
import { GSV_LEGACY_COLLECTION_PLANNER_VERSION } from "./collection-options.mjs";

export function gsvDistanceMeters(first, second) {
  return geographiclib.Geodesic.WGS84.Inverse(first.lat, first.lng, second.lat, second.lng).s12;
}

export function selectGsvSampleCandidates(candidates, point, request, region) {
  const root = candidates.find(item => item.capture_type === "current" && item.pano_id === item.current_pano_id);
  if (candidates.length > 0 && !root) {
    throw Object.assign(new Error("采样结果缺少主全景记录。"), { code: "GSV_RESPONSE_INVALID" });
  }
  const restrictRegion = request.collectionPlannerVersion === GSV_LEGACY_COLLECTION_PLANNER_VERSION;
  const rootAccepted = root && validLocation(root) && (!restrictRegion || region.originalContains(root.location))
    && gsvDistanceMeters(point, root.location) <= request.searchRadiusMeters;
  const selected = [];
  for (const candidate of candidates) {
    if (!validLocation(candidate)) continue;
    const distanceMeters = gsvDistanceMeters(point, candidate.location);
    const relation = candidate.capture_type;
    const accepted = relation === "historic" ? request.includeHistory && rootAccepted
      : relation === "adjacent" ? request.includeAdjacent && distanceMeters <= request.searchRadiusMeters
        && (!restrictRegion || region.originalContains(candidate.location))
        : candidate.pano_id === root?.pano_id && rootAccepted;
    if (accepted) selected.push({ candidate, match: { panoId: candidate.pano_id,
      rootPanoId: root.pano_id, relation, distanceMeters } });
  }
  return { selected, rootPanoId: root?.pano_id ?? null };
}

function validLocation(candidate) {
  return Number.isFinite(candidate.location?.lat) && Number.isFinite(candidate.location?.lng)
    && Math.abs(candidate.location.lat) <= 90 && Math.abs(candidate.location.lng) <= 180
    && candidate.location_source !== "probe";
}

export function mergeGsvResult(existing, candidate) {
  const date = parseStreetViewDate(candidate.date);
  if (!existing) return {
    panoId: candidate.pano_id, location: candidate.location, location_source: "image", date,
    adjacentPanoramas: [], historicPanoramas: [], copyright: candidate.copyright ?? "",
    captureType: candidate.capture_type ?? "current", current_pano_id: candidate.current_pano_id ?? candidate.pano_id,
    field_sources: { date: date.year ? "metadata" : "missing", copyright: candidate.copyright ? "metadata" : "missing" },
    error: false,
  };
  const improvesDate = date.year && (!existing.date.year || existing.date.year === date.year
    && (!existing.date.month && date.month || existing.date.month === date.month && !existing.date.day && date.day));
  const improvesCopyright = !existing.copyright && candidate.copyright;
  const improvesCaptureType = captureTypePriority(candidate.capture_type) > captureTypePriority(existing.captureType);
  if (!improvesDate && !improvesCopyright && !improvesCaptureType) return existing;
  return { ...existing,
    ...(improvesDate ? { date } : {}),
    ...(improvesCopyright ? { copyright: candidate.copyright } : {}),
    ...(improvesCaptureType ? { captureType: candidate.capture_type, current_pano_id: candidate.current_pano_id } : {}),
    field_sources: { ...existing.field_sources,
      ...(improvesDate ? { date: "metadata" } : {}),
      ...(improvesCopyright ? { copyright: "metadata" } : {}),
    },
  };
}

export function sampleResultsFromObservations(observations) {
  return [...observations.values()].filter(item => item.sampleId).map(item => ({
    sampleId: item.sampleId, location: item.location, searchRadiusMeters: item.searchRadiusMeters,
    rootPanoId: item.rootPanoId, matches: item.matches ?? [], requestAttempts: item.requestAttempts ?? 0,
  }));
}
