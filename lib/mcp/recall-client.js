// Minimal HTTP client for the running Recall service.
//
// The MCP adapter deliberately talks to the authenticated local REST API rather
// than opening SQLite itself: one process owns the database, embedding models
// are initialized once, and API-key/container authorization is enforced exactly
// where it already lives.

class RecallClientError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message);
    this.name = "RecallClientError";
    this.status = status;
    this.code = code;
  }
}

function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost")
  );
}

function normalizeBaseUrl(raw, { allowRemote = false } = {}) {
  let url;
  try {
    url = new URL(String(raw || ""));
  } catch {
    throw new RecallClientError(
      "invalid RECALL_URL: expected an http:// or https:// URL, e.g. http://127.0.0.1:6767",
      { code: "INVALID_URL" }
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RecallClientError("invalid RECALL_URL: only http:// and https:// are supported", {
      code: "INVALID_URL",
    });
  }
  if (url.username || url.password) {
    throw new RecallClientError(
      "invalid RECALL_URL: credentials in the URL are not allowed; use RECALL_API_KEY or a key file",
      { code: "INVALID_URL" }
    );
  }
  if (url.search || url.hash) {
    throw new RecallClientError("invalid RECALL_URL: query strings and fragments are not supported", {
      code: "INVALID_URL",
    });
  }
  if (!allowRemote && !isLoopbackHost(url.hostname)) {
    throw new RecallClientError(
      `RECALL_URL points to ${url.hostname}, which is not loopback. ` +
        "The default integration is Mac-only and must not send memories over the network. " +
        "Set RECALL_ALLOW_REMOTE=1 only if you intentionally front Recall with TLS.",
      { code: "REMOTE_NOT_ALLOWED" }
    );
  }
  const pathname = url.pathname && url.pathname !== "/" ? url.pathname.replace(/\/+$/, "") : "";
  return `${url.origin}${pathname}`;
}

function httpMessage(status, payload, baseUrl) {
  const detail =
    payload && typeof payload.error === "string" && payload.error.trim() ? payload.error.trim() : null;
  if (status === 401) {
    return (
      "Recall rejected the API key (401). Create a key with `npm run key:create -- --tenant <tenant> --container <project>`, " +
      "write it to the 0600 file named by RECALL_API_KEY_FILE, then restart the MCP client."
    );
  }
  if (status === 403) {
    return (
      (detail ? `${detail}: ` : "") +
      "the API key does not own this project/container (403). Use `recall_list_projects` to see " +
      "the namespaces this key can access, or create a key for the project."
    );
  }
  if (status === 404) return detail || "not found (404)";
  if (status === 413) return detail || "content is too large (413)";
  if (status === 429) return "Recall is rate-limiting this key (429); retry shortly.";
  if (status >= 500) return "Recall reported an internal error (5xx); check the backend logs.";
  return detail || `Recall API request failed (${status}) at ${baseUrl}`;
}

class RecallClient {
  constructor({ baseUrl, apiKey = null, timeoutMs = 30000, allowRemote = false } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl, { allowRemote });
    this.apiKey = apiKey || null;
    this.timeoutMs = timeoutMs;
  }

  requireKey() {
    if (!this.apiKey) {
      throw new RecallClientError(
        "No Recall API key configured. Run `npm run mcp:setup` or set RECALL_API_KEY / " +
          "RECALL_API_KEY_FILE, then restart the MCP client.",
        { code: "NO_API_KEY" }
      );
    }
  }

  async request(method, pathname, { json, body, headers = {}, auth = true, timeoutMs } = {}) {
    if (auth) this.requireKey();
    const controller = new AbortController();
    const timeout = timeoutMs || this.timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeout);
    const requestHeaders = { ...headers };
    if (auth) requestHeaders.Authorization = `Bearer ${this.apiKey}`;
    let payload = body;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      requestHeaders["Content-Type"] = "application/json";
    }

    let res;
    try {
      res = await fetch(this.baseUrl + pathname, {
        method,
        headers: requestHeaders,
        body: payload,
        signal: controller.signal,
      });
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new RecallClientError(
          `Recall API did not respond within ${timeout}ms at ${this.baseUrl}. ` +
            "Check that the backend is healthy (`npm run mcp:doctor`).",
          { code: "TIMEOUT" }
        );
      }
      throw new RecallClientError(
        `Recall API is not reachable at ${this.baseUrl}. Start it with \`npm run dev\` ` +
          "in the Recall repository, then retry.",
        { code: "UNREACHABLE" }
      );
    } finally {
      clearTimeout(timer);
    }

    const raw = await res.text();
    let parsed = null;
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      throw new RecallClientError(httpMessage(res.status, parsed, this.baseUrl), {
        status: res.status,
        code: parsed && typeof parsed.code === "string" ? parsed.code : null,
      });
    }
    return parsed;
  }

  async health() {
    return this.request("GET", "/healthz", { auth: false, timeoutMs: 5000 });
  }

  async whoami() {
    return this.request("GET", "/v1/whoami");
  }

  async listProjects() {
    const data = await this.request("GET", "/v1/containers");
    return data.containerTags || [];
  }

  async search({ query, project, limit = 10, minScore, mode = "memories" }) {
    const params = new URLSearchParams({
      q: query,
      containerTag: project,
      searchMode: mode,
    });
    if (minScore !== undefined && minScore !== null) params.set("minScore", String(minScore));
    const data = await this.request("GET", `/v1/search?${params.toString()}`);
    return {
      query,
      project: data.containerTag || project,
      searchMode: data.searchMode || mode,
      ranking: data.ranking || null,
      embeddingsProvider: data.embeddingsProvider || null,
      minScore: data.minScore ?? (minScore ?? 0),
      results: (data.results || []).slice(0, limit),
    };
  }

  async remember({ project, content, category, importance, source }) {
    return this.request("POST", "/v1/memories", {
      json: {
        containerTag: project,
        content,
        ...(category !== undefined ? { category } : {}),
        ...(importance !== undefined ? { importance } : {}),
        ...(source !== undefined ? { source } : {}),
      },
    });
  }

  async getMemory({ project, id }) {
    const params = new URLSearchParams({ containerTag: project });
    return this.request("GET", `/v1/memories/${encodeURIComponent(id)}?${params.toString()}`);
  }

  async updateMemory({ project, id, changes }) {
    return this.request("PATCH", `/v1/memories/${encodeURIComponent(id)}`, {
      json: { containerTag: project, ...changes },
    });
  }

  async forget({ project, id }) {
    const params = new URLSearchParams({ containerTag: project });
    return this.request("DELETE", `/v1/memories/${encodeURIComponent(id)}?${params.toString()}`);
  }

  async uploadDocument({ project, filename, mediaType, buffer, extractFacts = false }) {
    const params = new URLSearchParams({ containerTag: project, filename });
    if (extractFacts) params.set("extractFacts", "true");
    return this.request("POST", `/v1/documents/upload?${params.toString()}`, {
      body: buffer,
      headers: { "Content-Type": mediaType || "application/octet-stream" },
    });
  }
}

module.exports = {
  RecallClient,
  RecallClientError,
  normalizeBaseUrl,
  isLoopbackHost,
};