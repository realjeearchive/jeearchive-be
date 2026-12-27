// Tests for worker.js with B2, the old image worker and the edge cache mocked.
// Run: node --test image-worker/worker.test.mjs   (Node 22, no dependencies)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const SOURCE = await readFile(new URL("./worker.js", import.meta.url), "utf8");
let loads = 0;
// worker.js is an ES module inside a CommonJS package, so load it from its text. A fresh copy
// per test keeps its B2 token cache apart.
async function loadWorker() {
  const code = `${SOURCE}\n// copy ${++loads}`;
  return (await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"))).default;
}

const ORIGIN = "https://images.jeearchive.com";
const OLD = "https://old-images.test/";
const B2_DOWNLOAD = "https://b2-download.test";
const PNG = (s) => new TextEncoder().encode(`png:${s}`);

// One fake world per test: files in B2 and in the old worker, plus what was called.
function world({ inNew = {}, inOld = {}, oldStatus = null, oldThrows = false, b2Status = null } = {}) {
  const calls = { b2: [], old: [] };
  const store = new Map();
  globalThis.caches = {
    default: {
      match: async (req) => store.get(req.url)?.clone(),
      put: async (req, res) => { store.set(req.url, res); },
    },
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://api.backblazeb2.com/")) {
      return Response.json({ authorizationToken: "token", apiInfo: { storageApi: { downloadUrl: B2_DOWNLOAD } } });
    }
    if (url.startsWith(`${B2_DOWNLOAD}/file/bucket/`)) {
      const key = decodeURIComponent(url.slice(`${B2_DOWNLOAD}/file/bucket/`.length));
      calls.b2.push(key);
      if (b2Status) return new Response("b2 error", { status: b2Status });
      if (!(key in inNew)) return new Response("not found", { status: 404 });
      return new Response(inNew[key], {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(inNew[key].length), "x-bz-content-sha1": "abc123", "x-bz-upload-timestamp": "1766000000000" },
      });
    }
    if (url.startsWith("https://old-images.test/")) {
      const key = decodeURIComponent(url.slice("https://old-images.test/".length));
      calls.old.push(key);
      assert.equal(init.method, "GET");
      if (oldThrows) throw new Error("timed out");
      if (oldStatus) return new Response(oldStatus === 403 ? "download cap exceeded" : "error", { status: oldStatus });
      if (!(key in inOld)) return new Response("File not found", { status: 404 });
      return new Response(inOld[key], {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(inOld[key].length), etag: '"old-etag"', "last-modified": "Tue, 01 Dec 2026 00:00:00 GMT" },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { calls, store };
}

const ENV = { B2_BUCKET_NAME: "bucket", B2_KEY_ID: "id", B2_APP_KEY: "key" };

async function get(worker, path, env, method = "GET") {
  const waits = [];
  const res = await worker.fetch(new Request(ORIGIN + path, { method }), env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  return res;
}

const bytes = async (res) => new Uint8Array(await res.arrayBuffer());

test("image in the new bucket: served from B2, cached, old worker not asked", async () => {
  const w = world({ inNew: { "jee-main/a.png": PNG("new") }, inOld: { "jee-main/a.png": PNG("old") } });
  const worker = await loadWorker();
  const res = await get(worker, "/jee-main/a.png", { ...ENV, OLD_IMAGES_URL: OLD });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-image-source"), "new");
  assert.equal(res.headers.get("etag"), '"abc123"');
  assert.deepEqual(await bytes(res), PNG("new"));
  assert.deepEqual(w.calls.old, []);
  assert.ok(w.store.has(`${ORIGIN}/jee-main/a.png`));
});

test("image only in the old bucket: served from the old worker with long cache, then from cache", async () => {
  const w = world({ inOld: { "jee-main/b.png": PNG("old") } });
  const worker = await loadWorker();
  const env = { ...ENV, OLD_IMAGES_URL: OLD };
  const res = await get(worker, "/jee-main/b.png", env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-image-source"), "old");
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("cache-control"), "public, max-age=2592000, immutable");
  assert.equal(res.headers.get("etag"), '"old-etag"');
  assert.equal(res.headers.get("last-modified"), "Tue, 01 Dec 2026 00:00:00 GMT");
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await bytes(res), PNG("old"));

  const again = await get(worker, "/jee-main/b.png", env);
  assert.equal(again.status, 200);
  assert.equal(again.headers.get("x-image-source"), "old");
  assert.deepEqual(await bytes(again), PNG("old"));
  assert.deepEqual(w.calls.old, ["jee-main/b.png"], "second request came from the cache");
  assert.deepEqual(w.calls.b2, ["jee-main/b.png"]);
});

test("image in neither: 404 with a short cache, nothing stored", async () => {
  const w = world();
  const worker = await loadWorker();
  const res = await get(worker, "/jee-main/missing.png", { ...ENV, OLD_IMAGES_URL: OLD });
  assert.equal(res.status, 404);
  assert.equal(res.headers.get("cache-control"), "public, max-age=60");
  assert.deepEqual(w.calls.old, ["jee-main/missing.png"]);
  assert.equal(w.store.size, 0);
});

test("old account over its daily cap (403): 502 no-store, not cached, tried again next time", async () => {
  const w = world({ oldStatus: 403 });
  const worker = await loadWorker();
  const env = { ...ENV, OLD_IMAGES_URL: OLD };
  for (let i = 0; i < 2; i++) {
    const res = await get(worker, "/jee-main/c.png", env);
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  assert.equal(w.calls.old.length, 2);
  assert.equal(w.store.size, 0);
});

test("old worker error or timeout: 502 no-store", async () => {
  for (const opts of [{ oldStatus: 500 }, { oldThrows: true }]) {
    const w = world(opts);
    const worker = await loadWorker();
    const res = await get(worker, "/jee-main/d.png", { ...ENV, OLD_IMAGES_URL: OLD });
    assert.equal(res.status, 502, JSON.stringify(opts));
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(w.store.size, 0);
  }
});

test("no OLD_IMAGES_URL: plain 404, old worker never asked", async () => {
  const w = world({ inOld: { "jee-main/e.png": PNG("old") } });
  const worker = await loadWorker();
  for (const env of [ENV, { ...ENV, OLD_IMAGES_URL: "" }, { ...ENV, OLD_IMAGES_URL: "  " }]) {
    const res = await get(worker, "/jee-main/e.png", env);
    assert.equal(res.status, 404);
  }
  assert.deepEqual(w.calls.old, []);
});

test("OLD_IMAGES_URL that is not https, not a URL, or this worker itself: ignored", async () => {
  const w = world({ inOld: { "jee-main/f.png": PNG("old") } });
  const worker = await loadWorker();
  for (const bad of ["http://old-images.test/", "not a url", `${ORIGIN}/`]) {
    const res = await get(worker, "/jee-main/f.png", { ...ENV, OLD_IMAGES_URL: bad });
    assert.equal(res.status, 404, bad);
  }
  assert.deepEqual(w.calls.old, []);
});

test("OLD_IMAGES_URL without the trailing slash still works", async () => {
  const w = world({ inOld: { "jee-main/g.png": PNG("old") } });
  const worker = await loadWorker();
  const res = await get(worker, "/jee-main/g.png", { ...ENV, OLD_IMAGES_URL: OLD.slice(0, -1) });
  assert.equal(res.status, 200);
  assert.deepEqual(w.calls.old, ["jee-main/g.png"]);
});

test("HEAD for an old image: 200, headers, no body", async () => {
  world({ inOld: { "jee-main/h.png": PNG("old") } });
  const worker = await loadWorker();
  const res = await get(worker, "/jee-main/h.png", { ...ENV, OLD_IMAGES_URL: OLD }, "HEAD");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-image-source"), "old");
  assert.equal(res.body, null);
});

test("B2 error other than 404: 502, old worker not asked", async () => {
  const w = world({ b2Status: 500, inOld: { "jee-main/i.png": PNG("old") } });
  const worker = await loadWorker();
  const res = await get(worker, "/jee-main/i.png", { ...ENV, OLD_IMAGES_URL: OLD });
  assert.equal(res.status, 502);
  assert.deepEqual(w.calls.old, []);
});

test("root and folder paths: 404 without asking anyone", async () => {
  const w = world();
  const worker = await loadWorker();
  for (const path of ["/", "/jee-main/", "/jee-main//x.png"]) {
    const res = await get(worker, path, { ...ENV, OLD_IMAGES_URL: OLD });
    assert.equal(res.status, 404, path);
  }
  assert.deepEqual(w.calls.b2, []);
  assert.deepEqual(w.calls.old, []);
});
