// Image worker for images.jeearchive.com.
// Serves one file at a time from the private Backblaze B2 bucket (native B2 API, no
// dependencies, so it can be pasted into the Cloudflare dashboard editor as is).
// Unlike the old worker it never lists the bucket: "/" and folder paths return 404.
//
// Settings (Worker → Settings → Variables and Secrets):
//   B2_BUCKET_NAME  plain text, e.g. jeearchive-question-images
//   B2_KEY_ID       secret, a READ-ONLY application key limited to that bucket
//   B2_APP_KEY      secret
//   OLD_IMAGES_URL  plain text, optional, e.g. https://jee-archive-images.techjeearchive.workers.dev/
//                   Only while images are still being copied from the old bucket: an image
//                   that isn't in B2 yet is fetched from the old image worker instead.
//                   Delete it once the copy is finished. Read-only: nothing is written to B2.
//
// Response header x-image-source: "new" (from B2) or "old" (from the old worker), for checks.

const NOT_FOUND = "File not found in JEE Archive.";
const LONG_CACHE = "public, max-age=2592000, immutable"; // 30 days; image names never change
const CORS = { "access-control-allow-origin": "*" };
const OLD_TIMEOUT_MS = 15000;

let auth = null; // { token, downloadUrl, expires } kept while the isolate lives

async function authorize(env, force = false) {
  if (!force && auth && auth.expires > Date.now()) return auth;
  const res = await fetch("https://api.backblazeb2.com/b2api/v3/b2_authorize_account", {
    headers: { Authorization: "Basic " + btoa(`${env.B2_KEY_ID}:${env.B2_APP_KEY}`) },
  });
  if (!res.ok) throw new Error(`B2 authorize failed: ${res.status}`);
  const j = await res.json();
  // Tokens last 24 h; renew well before that.
  auth = { token: j.authorizationToken, downloadUrl: j.apiInfo.storageApi.downloadUrl, expires: Date.now() + 20 * 3600 * 1000 };
  return auth;
}

function textResponse(status, body, cache) {
  return new Response(body, { status, headers: { ...CORS, "content-type": "text/plain;charset=UTF-8", "cache-control": cache } });
}

const notFound = () => textResponse(404, NOT_FOUND, "public, max-age=60");
const unavailable = () => textResponse(502, "Image service unavailable", "no-store");

function encodePath(key) {
  return key.split("/").map(encodeURIComponent).join("/");
}

async function fromB2(env, key, method) {
  const path = encodePath(key);
  for (let attempt = 0; attempt < 2; attempt++) {
    const a = await authorize(env, attempt > 0);
    const res = await fetch(`${a.downloadUrl}/file/${env.B2_BUCKET_NAME}/${path}`, {
      method,
      headers: { Authorization: a.token },
    });
    if (res.status === 401 && attempt === 0) continue; // token expired: authorize again once
    return res;
  }
}

// OLD_IMAGES_URL as a base ending in "/", or null when unset, invalid, not https, or pointing
// back at this worker (that would loop).
function oldBase(env, url) {
  const raw = (env.OLD_IMAGES_URL || "").trim();
  if (!raw) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.host === url.host) return null;
  return u.href.endsWith("/") ? u.href : u.href + "/";
}

function fromOld(base, key) {
  return fetch(base + encodePath(key), { method: "GET", signal: AbortSignal.timeout(OLD_TIMEOUT_MS) });
}

function discard(res) {
  res.body?.cancel().catch(() => {}); // free the connection; the body isn't needed
}

function imageResponse(upstream, source) {
  const headers = new Headers(CORS);
  headers.set("content-type", upstream.headers.get("content-type") || "application/octet-stream");
  const len = upstream.headers.get("content-length");
  if (len) headers.set("content-length", len);
  const sha1 = upstream.headers.get("x-bz-content-sha1");
  const etag = upstream.headers.get("etag");
  if (sha1 && sha1 !== "none") headers.set("etag", `"${sha1}"`);
  else if (etag) headers.set("etag", etag);
  const ts = upstream.headers.get("x-bz-upload-timestamp");
  const lastModified = upstream.headers.get("last-modified");
  if (ts) headers.set("last-modified", new Date(Number(ts)).toUTCString());
  else if (lastModified) headers.set("last-modified", lastModified);
  headers.set("cache-control", LONG_CACHE);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-image-source", source);
  return new Response(upstream.body, { status: 200, headers });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-methods": "GET, HEAD, OPTIONS", "access-control-max-age": "86400" } });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return textResponse(405, "Method not allowed", "no-store");
    }

    const url = new URL(request.url);
    let key;
    try { key = decodeURIComponent(url.pathname.slice(1)); } catch { return textResponse(400, "Bad path", "no-store"); }
    if (!key || key.endsWith("/") || key.split("/").some((s) => s === "" || s === "." || s === "..")) {
      return notFound();
    }

    // Edge cache, keyed on the path only (query strings ignored). Only 200s are stored.
    const cache = caches.default;
    const cacheKey = new Request(`${url.origin}/${url.pathname.slice(1)}`, { method: "GET" });
    const hit = await cache.match(cacheKey);
    if (hit) return request.method === "HEAD" ? new Response(null, hit) : hit;

    let upstream;
    let source = "new";
    try { upstream = await fromB2(env, key, "GET"); } catch (e) {
      console.error(e);
      return unavailable();
    }

    if (upstream.status === 404) {
      discard(upstream);
      const base = oldBase(env, url);
      if (!base) return notFound();
      try { upstream = await fromOld(base, key); } catch (e) {
        console.error(`old worker failed for ${key}: ${e}`);
        return unavailable();
      }
      source = "old";
      if (upstream.status === 404) { discard(upstream); return notFound(); }
      if (!upstream.ok) {
        // 403 = the old account's daily download cap; anything else: try again later.
        console.error(`old worker ${upstream.status} for ${key}`);
        discard(upstream);
        return unavailable();
      }
    } else if (!upstream.ok) {
      console.error(`B2 ${upstream.status} for ${key}`);
      discard(upstream);
      return unavailable();
    }

    const response = imageResponse(upstream, source);
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return request.method === "HEAD" ? new Response(null, response) : response;
  },
};
