// Request-parsing hardening.
//
// The JSON parser must never run before the cheap IP budget, and compressed
// request bodies must be rejected without decompression. These tests assert the
// behaviour, not just the middleware order in a comment: with a two-request
// pre-parse budget, three malformed unauthenticated requests must produce
// 400, 400, 429. If parsing happened first, all three would be 400.

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const zlib = require("node:zlib");
const { mkTmp, rm } = require("./_support");

const DIR = mkTmp("recall-parse-");
process.env.DATA_DIR = DIR;
process.env.STORAGE_BACKEND = "sqlite";
process.env.EMBEDDINGS_PROVIDER = "tfidf";
process.env.EXTRACTION_PROVIDER = "regex";
process.env.AUTH_MODE = "required";
process.env.RATE_LIMIT_PER_MIN = "1000";
process.env.RATE_LIMIT_EXPENSIVE_PER_MIN = "1000";
process.env.PRE_PARSE_RATE_LIMIT_PER_MIN = "1000";

const { app, createApp } = require("../server");
const db = require("../lib/db");
const { issueApiKey } = require("../lib/auth");

let server;
let base;
let KEY;

function listen(application) {
  return new Promise((resolve) => {
    const srv = application.listen(0, () => resolve(srv));
  });
}

function url(srv, pathname) {
  return `http://127.0.0.1:${srv.address().port}${pathname}`;
}

before(async () => {
  ({ key: KEY } = issueApiKey(db, { tenantId: "parse", containerTag: "parse" }));
  server = await listen(app);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rm(DIR);
});

test("valid authenticated JSON still works", async () => {
  const res = await fetch(base + "/v1/add", {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ content: "I work at Globex Inc." }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.document && body.document.id);
  assert.equal(body.document.containerTag, "parse");
});

test("compressed JSON is rejected before decompression", async () => {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ content: "gzip payload" })));
  const res = await fetch(base + "/v1/add", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
    },
    body: gz,
  });
  assert.equal(res.status, 415);
  assert.deepEqual(await res.json(), { error: "unsupported media type" });
});

test("oversized JSON is rejected with 413", async () => {
  const body = JSON.stringify({ content: "x".repeat(2 * 1024 * 1024) });
  const res = await fetch(base + "/v1/add", {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body,
  });
  assert.equal(res.status, 413);
});

test("raw uploads still use their own authenticated body parser", async () => {
  const res = await fetch(base + "/v1/documents/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "text/plain",
      "X-Recall-Filename": "hardening-note.txt",
    },
    body: "Alpha note about zebras.",
  });
  assert.ok([200, 201].includes(res.status), `unexpected status ${res.status}`);
  const body = await res.json();
  assert.ok(body.document && body.document.id);
  assert.ok(body.chunkCount >= 1);
});

test("the IP budget runs before JSON parsing (400, 400, 429)", async () => {
  const limited = createApp({
    authMode: "required",
    host: "127.0.0.1",
    port: 0,
    devTenant: "dev",
    devContainer: "dev",
    generalMax: 1000,
    expensiveMax: 1000,
    preParseMax: 2,
    trustProxy: false,
    corsOrigins: [],
  });
  const srv = await listen(limited);
  try {
    const statuses = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(url(srv, "/v1/add"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not valid json",
      });
      statuses.push(res.status);
      if (i === 0) assert.equal(res.headers.get("x-ratelimit-limit"), "2");
    }
    assert.deepEqual(statuses, [400, 400, 429]);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("health and readiness are outside the pre-parse IP budget", async () => {
  const limited = createApp({
    authMode: "required",
    host: "127.0.0.1",
    port: 0,
    devTenant: "dev",
    devContainer: "dev",
    generalMax: 1000,
    expensiveMax: 1000,
    preParseMax: 1,
    trustProxy: false,
    corsOrigins: [],
  });
  const srv = await listen(limited);
  try {
    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(url(srv, "/readyz"));
      assert.equal(res.status, 200);
    }
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("X-Forwarded-For is ignored unless the proxy hop is explicitly trusted", async () => {
  async function twoRequests(trustProxy) {
    const limited = createApp({
      authMode: "required",
      host: "127.0.0.1",
      port: 0,
      devTenant: "dev",
      devContainer: "dev",
      generalMax: 1000,
      expensiveMax: 1000,
      preParseMax: 1,
      trustProxy,
      corsOrigins: [],
    });
    const srv = await listen(limited);
    try {
      const statuses = [];
      for (const forwarded of ["203.0.113.10", "203.0.113.11"]) {
        const res = await fetch(url(srv, "/v1/add"), {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": forwarded },
          body: "{bad",
        });
        statuses.push(res.status);
      }
      return statuses;
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  }

  // Untrusted: both requests share the socket IP, so the second is limited.
  assert.deepEqual(await twoRequests(false), [400, 429]);
  // Trusted loopback proxy: the forwarded client IPs get separate buckets.
  assert.deepEqual(await twoRequests("loopback"), [400, 400]);
});