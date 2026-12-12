// Diagnostics of the collector's Street View requests. The process that runs the
// collector records them and resolves each request's route (`options.host`, host.mjs).
import { DEFAULT_COLLECTOR_HOST, networkRouteText } from "./host.mjs";

export async function fetchDiagnosed(diagnostics, fetchImpl, input, init) {
  const response = await fetchImpl(input, init);
  if (response.body === null) { diagnostics.bytesRead = 0; return response; }
  if (response.body === undefined) {
    diagnostics.bytesRead = null;
    diagnostics.bytesReadUnavailableReason = "请求适配器没有提供响应字节流";
    return response;
  }
  diagnostics.bytesRead = 0;
  const body = response.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
    diagnostics.bytesRead += chunk.byteLength;
    controller.enqueue(chunk);
  } }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function describeAreaNetworkRoute(options = {}, host = DEFAULT_COLLECTOR_HOST) {
  return networkRouteText(host.resolveNetwork(options?.proxyUrl, { noProxy: options?.noProxy }));
}

function describeError(error, seen = new Set(), depth = 0) {
  if (error === null || typeof error !== "object") return String(error);
  if (seen.has(error) || depth >= 8) return "[cause 层数限制]";
  seen.add(error);
  const fields = ["code", "errno", "syscall", "hostname", "address", "port"]
    .filter((key) => error[key] !== undefined)
    .map((key) => `${key}=${error[key]}`);
  const parts = [`${error.name ?? "Error"}: ${String(error.message ?? error)}${fields.length ? ` (${fields.join(", ")})` : ""}`];
  if (error.cause !== undefined) parts.push(`cause: ${describeError(error.cause, seen, depth + 1)}`);
  if (Array.isArray(error.errors)) {
    for (const [index, nested] of error.errors.slice(0, 8).entries()) {
      parts.push(`errors[${index}]: ${describeError(nested, seen, depth + 1)}`);
    }
  }
  return parts.join("; ");
}

export async function diagnoseStreetViewRequest(point, options, request, operation) {
  const host = options.host ?? DEFAULT_COLLECTOR_HOST;
  return host.withRequestContext(() => diagnoseRequest(point, options, request, operation, host));
}

async function diagnoseRequest(point, options, request, operation, host) {
  host.registerSecret(options.apiKey);
  host.registerSecret(options.proxyUrl);
  const url = new URL(request.url);
  const network = host.resolveNetwork(options.proxyUrl, { noProxy: options.noProxy, targetUrl: url });
  if (network.proxyUrl) host.registerSecret(network.proxyUrl);
  const startedAt = performance.now();
  const diagnostics = {
    endpoint: url.origin + url.pathname,
    method: request.method ?? "GET",
    phase: "等待响应",
    timeoutMs: options.timeoutMs ?? 6_000,
    location: { lat: point.lat, lng: point.lng },
    network: networkRouteText(network),
    networkSource: network.source,
    ...(network.bypass ? { networkBypass: network.bypass } : {}),
    ...(request.tile ? { tile: request.tile } : {}),
    ...(request.attempt ? { attempt: request.attempt } : {}),
  };
  const data = { provider: "google", method: diagnostics.method, endpointName: request.label,
    attempt: request.attempt ?? 1, timeoutMs: diagnostics.timeoutMs, networkRoute: network.route,
    requestDiagnostics: { networkSource: network.source, ...(network.bypass ? { networkBypass: network.bypass } : {}) } };
  await host.recordEvent("info", "network.request.started", "请求开始", data);
  try {
    const result = await operation(diagnostics);
    await host.recordEvent("info", "network.request.finished", "请求完成", { ...data, durationMs: performance.now() - startedAt,
      statusCode: diagnostics.status ?? null, bytesRead: diagnostics.bytesRead ?? null, outcome: "completed" });
    return result;
  } catch (cause) {
    diagnostics.elapsedMs = Math.round(performance.now() - startedAt);
    diagnostics.error = describeError(cause);
    // 请求地址只记录 origin 和 pathname，并隐藏已知密钥及完整代理地址。
    const secrets = [options.apiKey, options.proxyUrl, network.proxyUrl, url.searchParams.get("key")].filter(Boolean);
    for (const secret of secrets) diagnostics.error = diagnostics.error.replaceAll(String(secret), "[已隐藏]");
    diagnostics.error = diagnostics.error.replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/g, "$1[已隐藏]@");
    const context = Object.entries(diagnostics)
      .filter(([key]) => key !== "error")
      .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : value}`)
      .join(", ");
    const error = new Error(`${request.label} 请求失败（${context}）：${diagnostics.error}`, { cause });
    error.name = cause?.name ?? "Error";
    for (const key of ["code", "status", "statusCode", "retryAfterMs", "apiStatus"]) {
      if (cause?.[key] !== undefined) error[key] = cause[key];
    }
    error.requestDiagnostics = diagnostics;
    await host.recordEvent(options.signal?.aborted ? "info" : "warn", "network.request.failed", "请求结束", {
      ...data, durationMs: performance.now() - startedAt, requestDiagnostics: diagnostics,
      outcome: options.signal?.aborted ? "cancelled" : "retryableFailure" }, {}, cause, "NETWORK_REQUEST_FAILED");
    throw error;
  }
}
