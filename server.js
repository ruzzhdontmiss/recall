const express = require("express");
const crypto = require("crypto");
const path = require("path");
const db = require("./lib/db");
const { classifyContent, persistFacts, effectiveStatus } = require("./lib/extract");
const embeddings = require("./lib/embeddings");
const { issueApiKey, createAuthMiddleware, authorizeContainer } = require("./lib/auth");
const { createLimiter, createRateLimitMiddleware } = require("./lib/ratelimit");
const {
  validateContent,
  validateQuery,
  validateMinScore,
  isValidContainerTag,
  isValidId,
  isValidSearchMode,
} = require("./lib/validate");
const {
  embedIngestTexts,
  searchMemories,
  searchHybrid,
  searchProfile,
  searchDocumentsWithChunks,
  createRankingState,
  rankingMode,
} = require("./lib/search");
const { ingestUpload } = require("./lib/documents/ingest");
const memoryService = require("./lib/memory-service");
const { MCP_TOOLS } = require("./lib/mcp/catalog");
const fileStore = require("./lib/documents/storage");
const { shutdownPdfWorkers } = require("./lib/documents/pdf");
const { readConfig: readDocConfig } = require("./lib/documents/config");
// Configuration is read per createApp() call so tests can build isolated apps
// with different auth/limit settings. Validation lives in lib/config.js.
const { readServerConfig: readConfig } = require("./lib/config");

const VERSION = pkgVersion();

function pkgVersion() {
  try {
    return require("./package.json").version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// The dashboard loads its fonts from Google Fonts; everything else is same-origin.
// `style-src` therefore allows that stylesheet origin and `font-src` its files.
function contentSecurityPolicy() {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function asyncRoute(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function createApp(config = readConfig()) {
  const app = express();

  // -------------------------------------------------------- hardening -----
  // Do not advertise the framework, and send a strict, self-only policy so a
  // future XSS in the dashboard cannot exfiltrate the API key or load remote
  // code. No cookies or ambient credentials are ever used, so CORS/CSRF is a
  // browser-read concern only (a cross-site <form> cannot send Authorization).
  app.disable("x-powered-by");
  if (config.trustProxy) {
    // Only a proxy on a trusted hop may supply the client address. With the
    // default (false), req.ip is the socket address and X-Forwarded-For is
    // ignored, so a direct client cannot pick its own rate-limit bucket.
    app.set("trust proxy", config.trustProxy);
  }
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", contentSecurityPolicy());
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  });

  // CORS is off by default (same-origin dashboard). An explicit allowlist can be
  // opted into with CORS_ORIGINS; there is never a wildcard with credentials.
  if (config.corsOrigins.length) {
    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (origin && config.corsOrigins.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type");
        res.setHeader("Access-Control-Max-Age", "600");
      }
      if (req.method === "OPTIONS") return res.sendStatus(204);
      next();
    });
  }

  // A cheap IP budget runs BEFORE any body parser. Without it, an
  // unauthenticated client could force JSON parsing (including compressed
  // bodies) on every request, before the authenticated per-key limiter ever
  // runs. Health/readiness and static assets are deliberately outside /v1 and
  // therefore unaffected by this limiter.
  const preParseLimiter = createRateLimitMiddleware({
    limiter: createLimiter({ max: config.preParseMax || 600 }),
    identify: (req) => `ip:${req.ip || "unknown"}`,
  });
  app.use("/v1", preParseLimiter);

  // `inflate: false` keeps compressed request bodies out of the JSON parser:
  // the API contract is uncompressed JSON, and rejecting gzip removes the
  // decompression-amplification path entirely. Clients that need compression
  // should compress responses, not requests.
  app.use(express.json({ limit: "2mb", inflate: false }));
  app.use(express.static(path.join(__dirname, "public")));

  // ---------------------------------------------------------- health --------
  // Liveness and readiness for orchestrators. Both are unauthenticated (a probe
  // cannot hold a key) and expose only coarse, non-secret detail — versions,
  // booleans, provider names and error codes, never paths, content or tenants.
  let draining = false;
  // Called on shutdown so a load balancer stops routing here before we exit.
  app.beginDraining = () => {
    draining = true;
  };

  // Liveness: the process is up and serving HTTP. Deliberately does not touch any
  // dependency, so a transient outage cannot trigger a restart loop.
  app.get("/healthz", (req, res) => {
    res.json({
      status: "ok",
      service: "recall",
      version: VERSION,
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  // Readiness: whether this instance can serve requests, with per-dependency
  // detail. 503 while draining or when a hard dependency is unusable.
  app.get("/readyz", (req, res) => {
    const report = readinessReport();
    res.status(report.ready ? 200 : 503).json(report);
  });

  function readinessReport() {
    const dependencies = {};

    try {
      db.ping();
      dependencies.database = { ok: true, backend: db.backend };
    } catch (err) {
      dependencies.database = { ok: false, code: (err && err.code) || "EUNKNOWN" };
    }

    const storage = fileStore.probe();
    dependencies.storage = storage.ok ? { ok: true } : { ok: false, code: storage.code };

    // Embeddings are advisory: a lexical fallback still serves search, so an
    // unusable provider must not make the instance unready (that would
    // restart-loop a healthy service during a provider outage). It is reported
    // so an operator can still see the degradation.
    let provider = "uninitialized";
    let configured = "uninitialized";
    let dense = false;
    let space = "uninitialized";
    try {
      provider = embeddings.getProviderName();
      configured = embeddings.describe().provider;
      dense = embeddings.isDense();
      space = embeddings.activeSpace();
    } catch {
      /* keep the conservative defaults */
    }
    dependencies.embeddings = { ok: true, provider, configured, dense, space };

    const ready = !draining && dependencies.database.ok && dependencies.storage.ok;
    // "degraded" = a dense provider was requested but search is running lexically.
    const degraded = configured !== "tfidf" && !dense;
    return {
      status: !ready ? "unavailable" : degraded ? "degraded" : "ready",
      ready,
      degraded,
      draining,
      version: VERSION,
      dependencies,
    };
  }

  // ----------------------------------------------------------- auth ------
  if (config.authMode === "dev") {
    // Provision the dev container so local reads work without an explicit add.
    db.claimContainer(config.devContainer, config.devTenant);
    console.warn(
      `[auth] WARNING: AUTH_MODE=dev — all /v1 requests are treated as tenant ` +
        `"${config.devTenant}" container "${config.devContainer}". Never use this in production.`
    );
  }

  const auth = createAuthMiddleware({
    db,
    mode: config.authMode,
    devTenant: config.devTenant,
    devContainer: config.devContainer,
  });

  const identify = (req) =>
    req.auth && req.auth.keyId ? `key:${req.auth.keyId}` : `ip:${req.ip || "unknown"}`;
  const generalLimiter = createRateLimitMiddleware({
    limiter: createLimiter({ max: config.generalMax }),
    identify,
  });
  const expensiveLimiter = createRateLimitMiddleware({
    limiter: createLimiter({ max: config.expensiveMax }),
    identify,
  });
  // /v1/profile only embeds (an expensive operation) when `q` is present, so it
  // is charged to the expensive budget only then.
  const expensiveIfQuery = (req, res, next) =>
    req.query && req.query.q ? expensiveLimiter(req, res, next) : next();
  // A memory revision embeds new content; a metadata-only patch does not.
  const expensiveIfContent = (req, res, next) =>
    req.body && req.body.content !== undefined ? expensiveLimiter(req, res, next) : next();

  const docConfig = readDocConfig();
  // Raw-body uploads only: the global JSON parser ignores these content types,
  // so this route reads the file bytes itself under a strict size limit.
  const rawUpload = express.raw({ type: () => true, limit: docConfig.maxUploadBytes });

  // Remove any temp files left behind by a crash mid-upload.
  fileStore.sweepTemps();

  // Embedding-space bookkeeping. Run AFTER warmup (see the listen callback) so it
  // reflects the provider that actually loaded: if no provider is usable (the
  // local provider failed over to lexical, or a hosted provider failed to
  // initialize) we must not record a dense space. Per-row detection still
  // prevents mixed scoring (foreign vectors are re-embedded before use); this is
  // the operator-facing signal that a full offline reindex is due.
  //
  // The recorded space is only (re)written for a store that holds NO stored
  // vectors. A store that already holds vectors but names no space (a pre-Phase-A
  // store, or one whose reindex never completed) is reported as a legacy/unknown
  // space and deliberately left unrecorded, so the warning keeps firing until a
  // verified `embeddings:reindex -- --apply` records the space. This never
  // overwrites existing evidence of an incomplete migration.
  function checkEmbeddingSpace() {
    try {
      const currentSpace = embeddings.activeSpace();
      const providerReady =
        typeof embeddings.isInitialized === "function" ? embeddings.isInitialized() : true;
      const recordedSpace = typeof db.getMeta === "function" ? db.getMeta("embedding_space") : null;
      const hasVectors =
        typeof db.hasStoredVectors === "function" ? db.hasStoredVectors() : false;

      if (hasVectors && recordedSpace && recordedSpace !== currentSpace) {
        console.warn(
          `[embeddings] stored vectors are from a different space (recorded=${recordedSpace}, ` +
            `current=${currentSpace}); run "npm run embeddings:reindex" (dry-run) then ` +
            `"npm run embeddings:reindex -- --apply" to re-embed the whole corpus.`
        );
      } else if (hasVectors && !recordedSpace) {
        console.warn(
          `[embeddings] stored vectors exist but no embedding space is recorded; treating them ` +
            `as a legacy/unknown space. Run "npm run embeddings:reindex" (dry-run) then ` +
            `"npm run embeddings:reindex -- --apply" to verify and record the space.`
        );
      } else if (!hasVectors && providerReady && recordedSpace !== currentSpace) {
        // A genuinely empty store: (re)record the current space so a later change
        // is detected. Skipped when no provider is available — there is nothing
        // meaningful to record yet, and recording the configured (unloaded)
        // provider would be misleading.
        if (typeof db.setMeta === "function") db.setMeta("embedding_space", currentSpace);
      }
    } catch (err) {
      console.warn(`[embeddings] space check failed: ${err.message}`);
    }
  }
  app.checkEmbeddingSpace = checkEmbeddingSpace;

  // Authentication and the per-key limits run after the cheap pre-parse IP
  // budget above, so only bounded work happens before a credential is checked.
  app.use("/v1", auth, generalLimiter);

  // Resolve and authorize the request's container against the authenticated
  // tenant. Returns the container tag, or null after sending 400/403.
  function resolveTag(req, res, { claim = false } = {}) {
    const requested =
      (req.query && req.query.containerTag) ||
      (req.body && req.body.containerTag) ||
      null;
    const result = authorizeContainer(db, req.auth, requested, { claim });
    if (!result.ok) {
      if (result.reason === "invalid") {
        res.status(400).json({ error: "invalid containerTag" });
      } else {
        res.status(403).json({ error: "forbidden" });
      }
      return null;
    }
    return result.tag;
  }

  // -------------------------------------------------------------- add -----
  // POST /v1/add  { content, containerTag? }
  app.post(
    "/v1/add",
    expensiveLimiter,
    asyncRoute(async (req, res) => {
      const { content } = req.body || {};
      const invalid = validateContent(content);
      if (invalid) return res.status(invalid.status).json({ error: invalid.error });

      const tag = resolveTag(req, res, { claim: true });
      if (!tag) return;
      const now = new Date();

      const draft = {
        id: crypto.randomUUID(),
        containerTag: tag,
        content: content.trim(),
        createdAt: now.toISOString(),
        embedding: null,
      };

      // Extract first (async, may call an LLM), then persist the document,
      // its memories and their embeddings in a single transaction.
      const { facts, provider } = await classifyContent(draft.content);
      const vectors = await embedIngestTexts([draft.content, ...facts.map((f) => f.text)]);

      const { doc, memories } = db.transaction(() => {
        const savedDoc = db.addDocument({
          ...draft,
          embedding: vectors ? vectors[0] || null : null,
        });
        const savedMemories = persistFacts({
          documentId: savedDoc.id,
          containerTag: tag,
          facts,
          db,
          now,
          extractedBy: provider,
          embeddings: vectors ? vectors.slice(1) : null,
        });
        return { doc: savedDoc, memories: savedMemories };
      });

      res.json({
        document: db.publicDocument(doc),
        memoriesExtracted: memories.filter((m) => m.type !== "note").length,
        memories: memories.map(db.publicMemory),
        extractionProvider: (memories[0] && memories[0].extractedBy) || provider,
      });
    })
  );

  // ---------------------------------------------------- documents:upload --
  // POST /v1/documents/upload
  // Raw file body. Media type comes from Content-Type; the original name comes
  // from `X-Recall-Filename` (or `?filename=`) and is stored as metadata only —
  // it is never used to build a filesystem path.
  app.post(
    "/v1/documents/upload",
    expensiveLimiter,
    rawUpload,
    asyncRoute(async (req, res) => {
      const tag = resolveTag(req, res, { claim: true });
      if (!tag) return;

      const filename = req.get("x-recall-filename") || req.query.filename || null;
      const declaredMime = req.get("content-type") || null;
      const extractFacts = String(req.query.extractFacts || "").toLowerCase() === "true";
      // A body this route can't interpret as raw bytes (e.g. a JSON content
      // type already consumed upstream) is treated as empty and rejected.
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

      try {
        const result = await ingestUpload({
          db,
          containerTag: tag,
          filename,
          declaredMime,
          buffer,
          extractFacts,
        });
        return res.status(result.duplicate ? 200 : 201).json({
          duplicate: result.duplicate,
          document: db.publicDocument(result.document),
          chunkCount: result.chunks.length,
          memoriesExtracted: result.derivedMemories.length,
        });
      } catch (err) {
        const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
        const body = { error: status >= 500 ? "internal error" : err.message };
        if (err.document && err.document.id) {
          body.documentId = err.document.id;
          body.status = "failed";
        }
        return res.status(status).json(body);
      }
    })
  );

  // ------------------------------------------------------------ search ----
  // GET /v1/search?q=...&containerTag=...&searchMode=hybrid|memories|documents
  app.get(
    "/v1/search",
    expensiveLimiter,
    asyncRoute(async (req, res) => {
      const { q, searchMode } = req.query;
      const qError = validateQuery(q);
      if (qError) return res.status(qError.status).json({ error: qError.error });
      const minScoreError = validateMinScore(req.query.minScore);
      if (minScoreError) {
        return res.status(minScoreError.status).json({ error: minScoreError.error });
      }
      const minScore = req.query.minScore === undefined ? 0 : Number(req.query.minScore);

      const mode = searchMode || "hybrid";
      if (!isValidSearchMode(mode)) {
        return res.status(400).json({ error: "invalid searchMode" });
      }

      const tag = resolveTag(req, res, { claim: false });
      if (!tag) return;

      const now = new Date();
      const docs = db.listDocuments(tag);
      const mems = db.listMemories(tag).filter((m) => effectiveStatus(m, now) === "active");

      // Records how ranking was actually produced so the response can report the
      // truth (dense/hybrid vs lexical) rather than only the configured provider.
      const rankingState = createRankingState();
      let results = [];
      if (mode === "memories") {
        results = await searchMemories(q, mems, rankingState);
      } else {
        // Uploaded files are searchable at chunk granularity; raw-text documents
        // (which have no chunks) keep the original document-level ranking. Failed
        // uploads are never ranked or embedded (they have empty content and would
        // otherwise surface as empty hits, or break a provider that rejects empty
        // input).
        const chunks = db.listChunks(tag);
        const docById = new Map(docs.map((d) => [d.id, d]));
        // `source: "mcp"` documents are provenance wrappers for agent memories:
        // returning them would duplicate the memory hit and could surface an old
        // revision after an update. Only the memory rows are user-visible.
        const plainDocs = docs.filter(
          (d) => d.status !== "failed" && !d.chunkCount && d.source !== "mcp"
        );
        if (mode === "documents") {
          results = await searchDocumentsWithChunks({
            q,
            docs: plainDocs,
            chunks,
            docById,
            state: rankingState,
          });
        } else {
          results = await searchHybrid({ q, docs: plainDocs, mems, chunks, docById, state: rankingState });
        }
      }

      res.json({
        results: results.filter((hit) => hit.score >= minScore).slice(0, 20),
        searchMode: mode,
        containerTag: tag,
        // The loaded provider, and the ranking this specific response actually
        // used. `ranking` is authoritative: it is "lexical" whenever any part of
        // the result fell back to TF-IDF (so a caller never mistakes a lexical
        // response for a semantic one), and "hybrid" when dense candidates were
        // reranked with lexical/slot evidence.
        embeddingsProvider: embeddings.getProviderName(),
        ranking: rankingMode(rankingState),
        // Echo the opt-in floor. Default 0 preserves the historical "return all
        // scored candidates" behavior; clients can raise it for abstention.
        minScore,
      });
    })
  );

  // ----------------------------------------------------------- profile ----
  // GET /v1/profile?containerTag=...&q=optional
  app.get(
    "/v1/profile",
    expensiveIfQuery,
    asyncRoute(async (req, res) => {
      const tag = resolveTag(req, res, { claim: false });
      if (!tag) return;
      if (req.query.q !== undefined) {
        const qError = validateQuery(req.query.q);
        if (qError) return res.status(qError.status).json({ error: qError.error });
      }
      const now = new Date();

      const mems = db.listMemories(tag);
      const staticFacts = mems.filter(
        (m) => m.type === "static" && effectiveStatus(m, now) === "active"
      );
      const dynamicFacts = mems.filter(
        (m) => m.type === "dynamic" && effectiveStatus(m, now) === "active"
      );

      const profile = {
        static: staticFacts
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .map((m) => ({ id: m.id, text: m.text, slot: m.slot })),
        dynamic: dynamicFacts
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .map((m) => ({ id: m.id, text: m.text, expiresAt: m.expiresAt })),
      };

      let searchResults = undefined;
      const rankingState = createRankingState();
      if (req.query.q) {
        const active = mems.filter((m) => effectiveStatus(m, now) === "active");
        searchResults = await searchProfile(req.query.q, active, 10, rankingState);
      }

      res.json({
        containerTag: tag,
        profile,
        searchResults,
        // Only meaningful when a query was supplied; "none" otherwise.
        ranking: rankingMode(rankingState),
      });
    })
  );

  // ----------------------------------------------------------- memories ---
  // GET /v1/memories?containerTag=...  (includes superseded/expired, for transparency)
  app.get("/v1/memories", (req, res) => {
    const tag = resolveTag(req, res, { claim: false });
    if (!tag) return;
    const now = new Date();
    const mems = db
      .listMemories(tag)
      .map((m) => ({ ...db.publicMemory(m), effectiveStatus: effectiveStatus(m, now) }))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ containerTag: tag, memories: mems });
  });

  // DELETE /v1/memories/:id?containerTag=...  -- "forget"
  // Ownership is enforced at the data-access boundary: a memory can only be
  // forgotten when its containerTag matches the authenticated container.
  app.delete("/v1/memories/:id", (req, res) => {
    if (!isValidId(req.params.id)) {
      return res.status(400).json({ error: "invalid id" });
    }
    const tag = resolveTag(req, res, { claim: false });
    if (!tag) return;
    const mem = db.forgetMemory(req.params.id, tag);
    if (!mem) return res.status(404).json({ error: "not found" });
    res.json({ ok: true });
  });

  // POST /v1/memories — create one classified agent memory (MCP remember).
  // Reuses the existing document+memory persistence, adds exact-text dedupe and
  // returns whether a new row was created.
  app.post(
    "/v1/memories",
    expensiveLimiter,
    asyncRoute(async (req, res) => {
      const validation = memoryService.validateCreate(req.body || {});
      if (!validation.ok) {
        return res.status(validation.status).json({ error: validation.error });
      }
      const tag = resolveTag(req, res, { claim: true });
      if (!tag) return;

      const now = new Date();
      const duplicate = memoryService.findDuplicate(db, tag, validation.value.content, now);
      if (duplicate) {
        return res.status(200).json({
          memory: db.publicMemory(duplicate),
          memoryId: duplicate.id,
          created: false,
          duplicate: true,
          containerTag: tag,
        });
      }

      const vectors = await embedIngestTexts([validation.value.content]);
      const embedding = vectors ? vectors[0] || null : null;
      const memory = memoryService.insertMemoryRecord({
        db,
        containerTag: tag,
        content: validation.value.content,
        category: validation.value.category,
        importance: validation.value.importance,
        source: validation.value.source,
        embedding,
        now,
      });

      res.status(201).json({
        memory: db.publicMemory(memory),
        memoryId: memory.id,
        created: true,
        duplicate: false,
        containerTag: tag,
      });
    })
  );

  // GET /v1/memories/:id — one memory with revision metadata.
  app.get("/v1/memories/:id", (req, res) => {
    if (!isValidId(req.params.id)) return res.status(400).json({ error: "invalid id" });
    const tag = resolveTag(req, res, { claim: false });
    if (!tag) return;
    const mem = db.getMemory(req.params.id, tag);
    if (!mem) return res.status(404).json({ error: "not found" });
    res.json({
      memory: { ...db.publicMemory(mem), effectiveStatus: effectiveStatus(mem, new Date()) },
      containerTag: tag,
    });
  });

  // PATCH /v1/memories/:id — metadata in place, or a new revision on content
  // change. The previous row is superseded (history preserved), never deleted.
  app.patch(
    "/v1/memories/:id",
    expensiveIfContent,
    asyncRoute(async (req, res) => {
      if (!isValidId(req.params.id)) return res.status(400).json({ error: "invalid id" });
      const validation = memoryService.validateUpdate(req.body || {});
      if (!validation.ok) {
        return res.status(validation.status).json({ error: validation.error });
      }
      const tag = resolveTag(req, res, { claim: false });
      if (!tag) return;

      const existing = db.getMemory(req.params.id, tag);
      if (!existing) return res.status(404).json({ error: "not found" });
      if (existing.status === "forgotten") {
        return res.status(409).json({ error: "memory is forgotten and cannot be updated" });
      }
      if (existing.status !== "active") {
        return res
          .status(409)
          .json({ error: `memory is ${existing.status} and cannot be updated` });
      }

      let embedding = null;
      const contentChanged =
        validation.value.content !== undefined &&
        memoryService.normalizeText(validation.value.content) !==
          memoryService.normalizeText(existing.text);
      if (contentChanged) {
        const vectors = await embedIngestTexts([validation.value.content]);
        embedding = vectors ? vectors[0] || null : null;
      }

      const result = memoryService.updateMemoryRecord({
        db,
        containerTag: tag,
        id: req.params.id,
        changes: validation.value,
        embedding,
      });
      if (result.error) {
        return res.status(result.error.status).json({ error: result.error.error });
      }
      res.json({
        memory: db.publicMemory(result.memory),
        memoryId: result.memory.id,
        updated: true,
        contentChanged: result.contentChanged,
        supersededId: result.supersededId,
        containerTag: tag,
      });
    })
  );

  // ---------------------------------------------------------- documents ---
  app.get("/v1/documents", (req, res) => {
    const tag = resolveTag(req, res, { claim: false });
    if (!tag) return;
    const docs = db
      .listDocuments(tag)
      // MCP memories are backed by provenance documents. They are internal
      // wrappers, not user uploads; the memory list is the visible surface.
      .filter((d) => d.source !== "mcp")
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map(db.publicDocument);
    res.json({ containerTag: tag, documents: docs });
  });

  // GET /v1/documents/:id — metadata + chunk list (source attribution).
  app.get("/v1/documents/:id", (req, res) => {
    if (!isValidId(req.params.id)) return res.status(400).json({ error: "invalid id" });
    const tag = resolveTag(req, res, { claim: false });
    if (!tag) return;
    const doc = db.getDocument(req.params.id, tag);
    if (!doc) return res.status(404).json({ error: "not found" });
    const chunks = db.listChunksByDocument(doc.id, tag).map((c) => ({
      id: c.id,
      chunkIndex: c.chunkIndex,
      page: c.page,
      text: c.text,
    }));
    res.json({ document: db.publicDocument(doc), chunks });
  });

  // DELETE /v1/documents/:id — removes the source, its chunks, its stored file
  // and only the memories derived from it. Ownership is enforced in the data
  // layer; a missing file is tolerated and a DB error leaves the record intact.
  app.delete("/v1/documents/:id", (req, res) => {
    if (!isValidId(req.params.id)) return res.status(400).json({ error: "invalid id" });
    const tag = resolveTag(req, res, { claim: false });
    if (!tag) return;
    const doc = db.deleteDocument(req.params.id, tag);
    if (!doc) return res.status(404).json({ error: "not found" });
    if (doc.storageKey) {
      try {
        fileStore.remove(doc.storageKey);
      } catch (cleanupErr) {
        // Log a safe code only: a filesystem error message can embed an absolute
        // path, and we must not leak server paths (or the file name) into logs.
        console.warn(
          `[documents] stored file cleanup failed (code=${(cleanupErr && cleanupErr.code) || "unknown"})`
        );
      }
    }
    res.json({ ok: true });
  });

  // --------------------------------------------------------- containers ---
  // Authenticated, and only ever returns containers owned by the caller.
  app.get("/v1/containers", (req, res) => {
    const tags = db.listContainers(req.auth.tenantId).map((c) => c.containerTag);
    res.json({ containerTags: tags });
  });

  // ------------------------------------------------------------ whoami ----
  // Small authenticated self-description, handy for verifying bootstrap.
  app.get("/v1/whoami", (req, res) => {
    res.json({
      tenantId: req.auth.tenantId,
      keyId: req.auth.keyId,
      containerTag: req.auth.defaultContainer,
      authMode: config.authMode,
    });
  });

  // -------------------------------------------------------- integrations ---
  // Read-only description of the local MCP adapter. This reports what is
  // actually known: the tool catalog, the tenant's project namespaces, and the
  // latest MCP-originated write. It deliberately does NOT claim to detect
  // connected agents — stdio MCP sessions are owned by each client process.
  app.get("/v1/integrations", (req, res) => {
    const projects = db.listContainers(req.auth.tenantId).map((c) => c.containerTag);
    let lastMemoryOperation = null;
    for (const project of projects) {
      for (const mem of db.listMemories(project)) {
        if (mem.extractedBy !== "mcp") continue;
        const at = mem.updatedAt || mem.createdAt;
        if (!lastMemoryOperation || new Date(at) > new Date(lastMemoryOperation.at)) {
          lastMemoryOperation = {
            at,
            memoryId: mem.id,
            project,
            category: mem.category ?? null,
            source: mem.source ?? null,
            status: mem.status,
          };
        }
      }
    }
    res.json({
      mcp: {
        transport: "stdio",
        server: "scripts/mcp-server.js",
        command: "npm run mcp",
        status: "available",
        tools: MCP_TOOLS.map((t) => t.name),
        toolDetails: MCP_TOOLS,
        // There is no server-side session registry for stdio clients; saying
        // "connected" would be a fabricated signal.
        connectedAgentsDetected: false,
      },
      projects,
      lastMemoryOperation,
      sharedStore: { backend: db.backend, path: path.basename(db.file) },
    });
  });

  // --------------------------------------------------------------- 404 ----
  // Unknown API paths answer with JSON (never the framework's HTML page, which
  // would advertise the stack); everything else gets a plain 404.
  app.use((req, res) => {
    if (req.path === "/v1" || req.path.startsWith("/v1/")) {
      return res.status(404).json({ error: "not found" });
    }
    res.status(404).type("text/plain").send("not found");
  });

  // ------------------------------------------------------------- errors ---
  // Structured, redacted error handling. Never logs request bodies, headers,
  // secrets or stack traces; never returns internal detail to the client.
  app.use((err, req, res, next) => {
    const raw = err && (err.status || err.statusCode);
    const status = raw >= 400 && raw < 600 ? raw : 500;
    const event = {
      level: status >= 500 ? "error" : "warn",
      event: "request_failed",
      method: req.method,
      path: req.path,
      status,
      error: (err && err.name) || "Error",
    };
    if (err && err.code) event.code = err.code;
    const write = status >= 500 ? console.error : console.warn;
    write(JSON.stringify(event));

    if (res.headersSent) return next(err);
    const messages = {
      400: "invalid request body",
      413: "payload too large",
      415: "unsupported media type",
    };
    const message = messages[status] || (status >= 500 ? "internal error" : "bad request");
    res.status(status).json({ error: message });
  });

  return app;
}

// Build the app. A misconfigured environment must produce a clear, single-line
// diagnostic and a non-zero exit instead of an unhandled exception when the
// process is started directly; a library/test require still throws as before.
let app;
try {
  app = createApp();
} catch (err) {
  if (require.main === module) {
    console.error(`[server] startup failed: ${(err && err.message) || err}`);
    process.exit(1);
  }
  throw err;
}

// Graceful shutdown: stop accepting connections, close the database, then exit.
// Guarded against duplicate execution and a hard timeout so it can never hang.
function attachShutdown(server, { timeoutMs = 10000, onDrain } = {}) {
  let closing = false;
  return function shutdown(signal) {
    if (closing) return;
    closing = true;
    console.log(`[server] ${signal} received — shutting down`);
    // Mark not-ready first, so a probe-driven router drains before we close.
    if (typeof onDrain === "function") {
      try {
        onDrain();
      } catch {
        /* draining is best-effort */
      }
    }
    // Terminate in-flight PDF workers first so any pending upload fails fast
    // instead of holding the socket open until the deadline.
    try {
      shutdownPdfWorkers();
    } catch {
      /* best-effort worker termination */
    }
    const force = setTimeout(() => {
      console.error("[server] graceful shutdown timed out — forcing exit");
      process.exit(1);
    }, timeoutMs);

    server.close((err) => {
      clearTimeout(force);
      try {
        fileStore.sweepTemps();
      } catch {
        /* best-effort temp cleanup */
      }
      try {
        db.close();
      } catch (closeErr) {
        console.warn(`[storage] close failed: ${closeErr.message}`);
      }
      if (err) {
        console.warn(`[server] close error: ${err.message}`);
        process.exit(1);
      }
      process.exit(0);
    });
    if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
  };
}

if (require.main === module) {
  const config = readConfig();
  const server = app.listen(config.port, config.host, async () => {
    console.log(`Recall running at http://${config.host}:${config.port}`);
    const loopback = ["127.0.0.1", "::1", "localhost"].includes(config.host);
    if (!loopback) {
      console.warn(
        `[server] WARNING: bound to ${config.host} (reachable from other machines). ` +
          "Ensure AUTH_MODE=required, a firewall, and TLS in front of it."
      );
    }
    await embeddings.warmup();
    app.checkEmbeddingSpace();
  });
  const shutdown = attachShutdown(server, { onDrain: () => app.beginDraining() });
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

module.exports = { app, createApp, readConfig, attachShutdown, issueApiKey };
