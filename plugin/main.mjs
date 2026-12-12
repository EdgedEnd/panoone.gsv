// panoone.gsv: Google Street View discovery as a first-party plugin (design §20, M2).
//
// Its GSV collector (./collector, M5) sends HTTP through the kernel's egress
// gateway. Records keep the collector's shape ({ panoId, location, date, ... });
// the data engine imports them as "google". The controller's area jobs
// (/v1/area) also collect here: they pass their own request and keep the
// per-probe journal in the task checkpoint (M5).
//
// The plugin imports only its own files and the Node SDK, which the desktop and
// service bundles ship beside the plugins (sdk/node/src).
import { readFileSync } from "node:fs";

import { PluginError, runPlugin } from "../../sdk/node/src/index.mjs";
import { openCheckpoint } from "../../sdk/node/src/checkpoint.mjs";
import {
  areaProbeKey, collectAreaMetadata, normalizeAreaJobRequest, previewGsvCollectionPlan,
} from "./collector/index.mjs";
import { parseGsvIds } from "./parse-ids.mjs";

const BATCH = 1000;
const imagePlan = JSON.parse(readFileSync(new URL("./image-plan.json", import.meta.url), "utf8"));
// Discovery settings left out take the defaults the source declares.
const declaredSettings = JSON.parse(readFileSync(new URL("./collection-settings.json", import.meta.url), "utf8")).properties;
const declaredDefault = (name) => declaredSettings[name].default;

function geometry(region) {
  const value = region?.type === "Feature" ? region.geometry : region;
  if (!["Polygon", "MultiPolygon"].includes(value?.type)) {
    throw new PluginError("invalid_data", "region must be a GeoJSON Polygon or MultiPolygon", { code: "invalid_region" });
  }
  return value;
}

function collectionRequest(region, settings) {
  return {
    regionGeometry: geometry(region),
    collectionMode: settings.collectionMode ?? declaredDefault("collectionMode"),
    collectionPlannerVersion: settings.collectionPlannerVersion ?? declaredDefault("collectionPlannerVersion"),
    samplingIntervalMeters: settings.samplingIntervalMeters ?? declaredDefault("samplingIntervalMeters"),
    ...(settings.radiusMultiplier !== undefined ? { radiusMultiplier: settings.radiusMultiplier } : {}),
    ...(settings.searchRadiusMeters !== undefined ? { searchRadiusMeters: settings.searchRadiusMeters } : {}),
    ...(settings.includeHistory !== undefined ? { includeHistory: settings.includeHistory } : {}),
    ...(settings.includeAdjacent !== undefined ? { includeAdjacent: settings.includeAdjacent } : {}),
    ...(settings.filters ? { filters: settings.filters } : {}),
    options: { outdoorOnly: settings.outdoorOnly !== false },
  };
}

async function estimate(params, ctx) {
  const request = collectionRequest(params.region, params.settings ?? {});
  let normalized;
  try {
    normalized = normalizeAreaJobRequest(request);
  } catch (error) {
    throw new PluginError("invalid_data", error.message, { code: "invalid_collection_settings" });
  }
  const preview = await previewGsvCollectionPlan(normalized, { shouldCancel: () => ctx.signal.aborted, host: pluginHost(ctx) });
  ctx.signal.throwIfAborted();
  return { estimate: { requests: preview.totalUnits, preview } };
}

// The collector may pass an undici dispatcher for the user's proxy; the gateway routes instead.
const gatewayFetch = (ctx) => (url, { dispatcher, ...init } = {}) => ctx.fetch(String(url), init);

// The collector's host in the plugin (collector/host.mjs): failed requests go to the
// plugin log. Request routes are described from the request's own proxy setting.
function pluginHost(ctx) {
  return {
    recordEvent: async (level, event, message, data, context, cause, code) => {
      if (level === "warn" || level === "error") ctx.log(level, event, message, { ...data, ...(code ? { code } : {}) });
    },
  };
}

async function emitResults(ctx, items) {
  const records = items.map((item) => ({ ...item, provider: "google" }));
  for (let start = 0; start < records.length; start += BATCH) {
    const batch = records.slice(start, start + BATCH);
    await ctx.emitRecords(batch, { cursor: String(start + batch.length) });
  }
  return records.length;
}

function summaryOf(result, records) {
  const { errorCount, terminationReason } = result;
  let completeness = "complete";
  if (errorCount > 0 || (terminationReason && terminationReason !== "sample-limit")) completeness = "partial";
  else if (terminationReason === "sample-limit") completeness = "truncated";
  return { records, completeness, failedLocations: errorCount };
}

const COLLECTOR_OPTIONS = ["concurrency", "initialConcurrency", "schedulerMode", "fetchTimeoutMs", "searchMode",
  "legacyRequestIntervalMs", "planningMemoryBudgetBytes"];
// Progress kinds that describe a state: only the latest value matters, at most every 200 ms.
const STATE_INTERVAL_MS = 200;

// An area job of the controller. `params.request` is the job's request and
// `params.collector` its collector settings. With `params.checkpoint` the task
// checkpoint is the job's journal: the collection resumes from the results and
// probes it holds, and appends new ones in order before it reports progress.
// Progress is `{ area: kind, value }` for the collector's callbacks. The reply
// leaves out the large lists (successes, their IDs and sample results): the
// records carry the successes, and the controller rebuilds the rest.
async function discoverArea(params, ctx) {
  const checkpoint = params.checkpoint ? openCheckpoint(ctx, params.taskId) : null;
  const successByPanoId = new Map();
  const completedProbeKeys = new Set();
  const completedProbeObservations = new Map();
  let requestAttempts = 0;
  if (checkpoint) {
    for await (const entry of checkpoint.entries()) {
      if (entry?.type === "result" && typeof entry.item?.panoId === "string") successByPanoId.set(entry.item.panoId, entry.item);
      else if ((entry?.type === "probe" || entry?.type === "probe-failed") && typeof entry.key === "string") {
        requestAttempts += entry.observation?.requestAttempts ?? 0;
        if (entry.type === "probe") {
          completedProbeKeys.add(entry.key);
          if (entry.observation) completedProbeObservations.set(entry.key, entry.observation);
        }
      }
    }
  }

  // Journal entries and progress leave in the order they happened, entries first.
  const entries = [];
  const events = [];
  const latest = new Map();
  let failure = null;
  let draining = null;
  const drain = async () => {
    while (!failure && (entries.length || events.length)) {
      const batch = entries.splice(0);
      const sent = events.splice(0);
      if (batch.length && checkpoint) await checkpoint.append(batch);
      for (const { kind, value } of sent) ctx.progress({ area: kind, value });
    }
  };
  const kick = () => {
    draining ??= drain().catch((error) => { failure ??= error; }).finally(() => {
      draining = null;
      if (!failure && (entries.length || events.length)) kick();
    });
  };
  const push = (kind, value) => {
    if (failure) return;
    events.push({ kind, value });
    kick();
  };
  const pushState = (kind, value) => {
    let slot = latest.get(kind);
    if (!slot) latest.set(kind, slot = { value, timer: null, sentAt: 0 });
    slot.value = value;
    const wait = slot.sentAt + STATE_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      clearTimeout(slot.timer);
      slot.timer = null;
      slot.sentAt = Date.now();
      push(kind, value);
      return;
    }
    slot.timer ??= setTimeout(() => {
      slot.timer = null;
      slot.sentAt = Date.now();
      push(kind, slot.value);
    }, wait);
  };
  const settle = async () => {
    for (const [kind, slot] of latest) {
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = null;
        push(kind, slot.value);
      }
    }
    kick();
    while (draining) await draining;
  };

  const collector = params.collector ?? {};
  let result;
  try {
    result = await collectAreaMetadata(params.request, {
      ...Object.fromEntries(COLLECTOR_OPTIONS.filter((name) => collector[name] !== undefined).map((name) => [name, collector[name]])),
      signal: ctx.signal,
      shouldCancel: () => ctx.signal.aborted || failure !== null,
      fetchImpl: gatewayFetch(ctx),
      host: pluginHost(ctx),
      resumeSuccessResults: [...successByPanoId.values()],
      completedProbeKeys,
      completedProbeObservations,
      resumeRequestAttempts: requestAttempts,
      onAccepted: (item) => entries.push({ type: "result", item }),
      onProbeFinished: (point, status, observation) => {
        entries.push({ type: status === "completed" ? "probe" : "probe-failed", key: areaProbeKey(point), observation });
      },
      onPlan: (plan) => push("plan", plan),
      onPlanningProgress: (progress) => pushState("planning", progress),
      onSchedulerState: (state) => pushState("scheduler", state),
      onProgress: (progress) => pushState("progress", progress),
      onError: (error) => push("error", { name: error?.name, message: String(error?.message ?? error), status: error?.status,
        code: error?.code ?? error?.cause?.code, retryAfterMs: error?.retryAfterMs }),
    });
  } finally {
    await settle();
  }
  if (failure) throw failure;
  const records = await emitResults(ctx, result.successResults ?? []);
  const collection = { ...result };
  for (const name of ["successResults", "uniquePanoIds", "sampleResults"]) if (name in collection) collection[name] = null;
  return { summary: summaryOf(result, records), collection };
}

async function discover(params, ctx) {
  if (params.request) return discoverArea(params, ctx);
  const settings = params.settings ?? {};
  let last = 0;
  const result = await collectAreaMetadata(collectionRequest(params.region, settings), {
    signal: ctx.signal,
    shouldCancel: () => ctx.signal.aborted,
    concurrency: settings.concurrency ?? declaredDefault("concurrency"),
    fetchImpl: gatewayFetch(ctx),
    host: pluginHost(ctx),
    onProgress: (progress) => {
      const now = Date.now();
      if (now - last < 250) return;
      last = now;
      ctx.progress({ stage: "discover", done: progress?.checkedLocations ?? 0, total: progress?.totalLocations ?? null,
        unit: "locations", records: progress?.uniquePanoIds ?? null });
    },
  });
  const records = await emitResults(ctx, result.successResults ?? []);
  return { summary: summaryOf(result, records) };
}

function resolve(params) {
  const assets = params.assets ?? [{ kind: "image" }];
  const settings = params.acquireSettings ?? {};
  const plan = structuredClone(imagePlan);
  if (settings.metadataRetries == null) plan.stages[0].retries.attempts = 6;
  if (settings.tileRetries == null) plan.fetch.retries.attempts = 4;
  const templates = [];
  if (assets.some(({ kind }) => !["image", "image/equirect", "depth/gsv"].includes(kind))) {
    throw new PluginError("invalid_data", "Unsupported GSV asset kind", { code: "unsupported_asset" });
  }
  if (assets.some(({ kind }) => kind === "image" || kind === "image/equirect")) {
    templates.push(plan);
  }
  if (assets.some(({ kind }) => kind === "depth/gsv")) {
    templates.push({
      ...plan,
      asset: { kind: "depth/gsv" },
      fetch: { strategy: "multi", parts: [{ name: "depth.raw", fromVar: "depthPayload", contentType: "text/plain" }] },
      postprocess: [{ op: "invoke", postprocessor: "panoone.gsv-depth:decode", where: "controller" }],
      existing: "index",
    });
  }
  return { templates };
}

function parseIds(params) {
  if (typeof params.text !== "string") {
    throw new PluginError("unsupported", "GSV requires inline ID text", { code: "id_files_unsupported" });
  }
  return parseGsvIds(params.text);
}

runPlugin({ methods: {
  "source.discover": discover, "source.estimate": estimate, "source.parseIds": parseIds, "source.resolve": resolve,
} });
