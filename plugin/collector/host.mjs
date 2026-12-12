// What the GSV collector needs from the process that runs it (M5). The plugin
// (main.mjs) and the service's in-process path (service-runtime/area/gsv-collector.js)
// each pass theirs as `options.host`:
//
// - recordEvent(level, event, message, data, context, cause, code): records one
//   request diagnostic;
// - withRequestContext(run): runs one request's diagnostics in a context of their own;
// - registerSecret(value): a value (an API key, a proxy address) to hide in diagnostics;
// - resolveNetwork(proxyUrl, { noProxy, targetUrl }): the route of a request,
//   `{ proxyUrl, source, route, bypass }`, where route is "proxy", "direct" or the
//   name of a route the host chooses;
// - observeWorker(worker, action, expectedExit): watches the planning worker.
//
// Without a host the collector records nothing and describes a request's route from
// its own proxy setting only.
import { setTimeout as delay } from "node:timers/promises";

export function wait(ms, signal) {
  return delay(ms, undefined, { signal });
}

/** A request's route from its own proxy setting: a URL is that proxy, anything else is direct. */
export function explicitNetworkRoute(proxyUrl) {
  const configured = typeof proxyUrl === "string" && proxyUrl.trim() !== "";
  return {
    proxyUrl: configured ? proxyUrl.trim() : null,
    source: proxyUrl === undefined ? "none" : "explicit",
    route: configured ? "proxy" : "direct",
    bypass: null,
  };
}

export const DEFAULT_COLLECTOR_HOST = Object.freeze({
  recordEvent: async () => {},
  withRequestContext: (run) => run(),
  registerSecret: () => {},
  resolveNetwork: (proxyUrl) => explicitNetworkRoute(proxyUrl),
  observeWorker: (worker) => worker,
});

/** The host with defaults for what it leaves out. */
export function collectorHost(host) {
  return host ? { ...DEFAULT_COLLECTOR_HOST, ...host } : DEFAULT_COLLECTOR_HOST;
}

export function redactProxyAddress(value) {
  if (!value) return null;
  const url = new URL(value);
  url.username = "";
  url.password = "";
  return url.toString().replace(/\/$/, "");
}

/** How diagnostics name a resolved route: "proxy <address>", "direct", "direct (loopback)" or the host's route name. */
export function networkRouteText(network) {
  if (network.route === "proxy") return `proxy ${redactProxyAddress(network.proxyUrl)}`;
  if (network.route === "direct") return `direct${network.bypass ? ` (${network.bypass})` : ""}`;
  return String(network.route);
}
