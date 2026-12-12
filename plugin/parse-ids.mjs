// ID formats accepted by the existing GSV importer, including Maps and Earth links.
const barePattern = /^(?![0-9]+$)[A-Za-z0-9_-]{10,128}$/;
const classicPattern = /^(?![0-9]+$)[A-Za-z0-9_-]{22}$/;
const familyPattern = /^(?:CI[A-Za-z0-9_-]{18,120}|AF[A-Za-z0-9_-]{30,120}|CAoS[A-Za-z0-9_+\/=.-]{20,160})$/;
const genericPattern = /^(?=.{16,160}$)(?![0-9]+=*$)[A-Za-z0-9_-]+={0,2}$/;
const panoIdKeys = new Set(["panoid", "pano_id", "panoId", "id"]);

function recognized(value) {
  return familyPattern.test(value) || classicPattern.test(value) || genericPattern.test(value);
}

function percentDecoded(value) {
  return value.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function queryValue(input, name) {
  return new RegExp(name + "=[^&#\"' \\n\\t]+", "i").exec(input)?.[0].slice(name.length + 1);
}

function earthId(data) {
  const encoded = percentDecoded(data).split("=", 1)[0];
  if (!/^[a-z0-9+\/_-]*$/i.test(encoded)) return undefined;
  const decoded = Buffer.from(encoded, "base64url").toString("latin1");
  for (const marker of decoded.matchAll(/\x16/g)) {
    const token = decoded.slice(marker.index + 1, marker.index + 101).split("\x10", 1)[0];
    if (token.length >= 20 && (barePattern.test(token.trim()) || token.startsWith("CAoS") && familyPattern.test(token))) {
      return token;
    }
  }
  for (const marker of decoded.matchAll(/,AF/g)) {
    const token = decoded.slice(marker.index + 1, marker.index + 63);
    const end = token.indexOf("\x10");
    if (end >= 40) {
      const bytes = Buffer.from(token.slice(0, end), "latin1");
      const value = bytes.toString("utf8");
      if (Buffer.from(value, "utf8").equals(bytes)) return value;
    }
  }
  return undefined;
}

function embeddedIds(input) {
  const matches = [];
  for (const { 0: token, index } of input.matchAll(/[A-Za-z0-9_-]+/g)) {
    const atBoundary = index === 0 || /[?&#=\n \t]/.test(input[index - 1]);
    if (classicPattern.test(token) || familyPattern.test(token) || atBoundary && genericPattern.test(token)) matches.push(token);
  }
  return matches;
}

function parseToken(token) {
  if (barePattern.test(token)) return { ids: [token] };
  if (/goo\.gl\/maps|\.app\.goo\.gl/i.test(token)) {
    return { ids: embeddedIds(token), reason: "SHORTENED_URL_NOT_SUPPORTED" };
  }
  if (/earth\.google\.com/i.test(token)) {
    const data = queryValue(token, "data");
    const id = data && earthId(data);
    if (id) return { ids: [id] };
  }
  if (/istreetview\.com|panoid:/i.test(token)) {
    const id = /panoid\s*[:=]\s*([a-z0-9_+\/=.-]+)/i.exec(token)?.[1];
    if (id) return { ids: [id] };
  }
  for (const key of ["panoid", "image_key", "imagekey", "pano"]) {
    const value = queryValue(token, key);
    if (!value) continue;
    if (recognized(value)) return { ids: [value] };
    const decoded = percentDecoded(value);
    if (recognized(decoded)) return { ids: [decoded] };
  }
  for (const [, value] of token.matchAll(/!\d+s([^!&# "'\n\t]+)/g)) {
    if (recognized(value)) return { ids: [value] };
  }
  const id = embeddedIds(token)[0];
  if (id) return { ids: [id] };
  return { ids: [], reason: token.includes("://") ? "INVALID_URL" : "INVALID_PANO_ID_TYPE" };
}

function collectJsonIds(value, add, idContext) {
  if (typeof value === "string") {
    if (idContext && barePattern.test(value.trim())) add(value.trim());
  } else if (Array.isArray(value)) {
    for (const item of value) collectJsonIds(item, add, idContext);
  } else if (value && typeof value === "object") {
    const canonical = [value.uniquePanoIds, value.unique_pano_ids].find((list) => Array.isArray(list) && list.length > 0);
    if (canonical) {
      for (const item of canonical) if (typeof item === "string") collectJsonIds(item, add, true);
      return;
    }
    for (const key of Object.keys(value).sort()) collectJsonIds(value[key], add, panoIdKeys.has(key));
  }
}

// IDs in order without repeats; `duplicates` counts the repeats.
export function parseGsvIds(text) {
  const ids = new Set();
  const invalid = [];
  let duplicates = 0;
  const add = (id) => {
    if (ids.has(id)) duplicates += 1;
    else ids.add(id);
  };
  if (/^\s*[\[{]/.test(text)) {
    let document;
    try { document = JSON.parse(text); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    collectJsonIds(document, add, Array.isArray(document));
    if (ids.size) return { ids: [...ids], invalid, duplicates };
  }
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const source = line.trim().replace(/^["'\x60]+|["'\x60]+$/g, "").trim();
    if (!source) continue;
    let found = false;
    let reason;
    for (const token of source.split(/\s+/)) {
      const result = parseToken(token.replace(/^["'\x60]+|["'\x60]+$/g, ""));
      for (const id of result.ids) add(id);
      found ||= result.ids.length > 0;
      reason ??= result.reason;
    }
    if (!found && !source.startsWith("#") && !source.includes(",")) {
      invalid.push({ line: index + 1, source, reason: reason ?? "INVALID_PANO_ID_TYPE" });
    }
  }
  return { ids: [...ids], invalid, duplicates };
}
