// Image worker for images.jeearchive.com.
// Serves one file at a time from the private Backblaze B2 bucket (native B2 API, no
// dependencies, so it can be pasted into the Cloudflare dashboard editor as is).
// Unlike the old worker it never lists the bucket: "/" and folder paths return 404.
//
// Settings (Worker → Settings → Variables and Secrets):
//   B2_BUCKET_NAME  plain text, e.g. jeearchive-question-images
//   B2_KEY_ID       secret, a READ-ONLY application key limited to that bucket
//   B2_APP_KEY      secret

const NOT_FOUND = "File not found in JEE Archive.";
const LONG_CACHE = "public, max-age=2592000, immutable"; // 30 days; image names never change
const CORS = { "access-control-allow-origin": "*" };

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

async function fromB2(env, key, method) {
  const path = key.split("/").map(encodeURIComponent).join("/");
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
      return textResponse(404, NOT_FOUND, "public, max-age=60");
    }

    // Edge cache, keyed on the path only (query strings ignored).
    const cache = caches.default;
    const cacheKey = new Request(`${url.origin}/${url.pathname.slice(1)}`, { method: "GET" });
    const hit = await cache.match(cacheKey);
    if (hit) return request.method === "HEAD" ? new Response(null, hit) : hit;

    let upstream;
    try { upstream = await fromB2(env, key, "GET"); } catch (e) {
      console.error(e);
      return textResponse(502, "Image service unavailable", "no-store");
    }
    if (upstream.status === 404) return textResponse(404, NOT_FOUND, "public, max-age=60");
    if (!upstream.ok) {
      console.error(`B2 ${upstream.status} for ${key}`);
      return textResponse(502, "Image service unavailable", "no-store");
    }

    const headers = new Headers(CORS);
    headers.set("content-type", upstream.headers.get("content-type") || "application/octet-stream");
    const len = upstream.headers.get("content-length");
    if (len) headers.set("content-length", len);
    const sha1 = upstream.headers.get("x-bz-content-sha1");
    if (sha1 && sha1 !== "none") headers.set("etag", `"${sha1}"`);
    const ts = upstream.headers.get("x-bz-upload-timestamp");
    if (ts) headers.set("last-modified", new Date(Number(ts)).toUTCString());
    headers.set("cache-control", LONG_CACHE);
    headers.set("x-content-type-options", "nosniff");

    const response = new Response(upstream.body, { status: 200, headers });
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return request.method === "HEAD" ? new Response(null, response) : response;
  },
};
