#!/usr/bin/env node
// Local preview server for dist/site.
//
//   npm run site:build
//   node scripts/serve-site.js            # http://127.0.0.1:4173
//   PORT=8080 node scripts/serve-site.js
//
// Loopback-only, read-only, no directory listing. This is a preview tool, not a
// production server; the production site is static output on Vercel.

const fs = require("fs");
const http = require("http");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "dist", "site");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
};

function resolveFile(urlPath) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(urlPath, "http://localhost").pathname);
  } catch {
    return null;
  }
  if (pathname.includes("\0")) return null;
  const target = path.resolve(ROOT, `.${pathname}`);
  if (target !== ROOT && !target.startsWith(`${ROOT}${path.sep}`)) return null;
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    const index = path.join(target, "index.html");
    return fs.existsSync(index) ? index : null;
  }
  if (fs.existsSync(target) && fs.statSync(target).isFile()) return target;
  if (fs.existsSync(`${target}.html`)) return `${target}.html`;
  return null;
}

function createServer() {
  return http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      res.end("method not allowed");
      return;
    }
    const file = resolveFile(req.url);
    if (!file) {
      const notFound = path.join(ROOT, "404.html");
      const body = fs.existsSync(notFound) ? fs.readFileSync(notFound) : "not found";
      res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
    const ext = path.extname(file).toLowerCase();
    const headers = {
      "content-type": TYPES[ext] || "application/octet-stream",
      "cache-control": ext === ".html" ? "no-cache" : "public, max-age=300",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    };
    const body = fs.readFileSync(file);
    res.writeHead(200, { ...headers, "content-length": body.length });
    res.end(req.method === "HEAD" ? undefined : body);
  });
}

function main() {
  if (!fs.existsSync(ROOT)) {
    console.error("dist/site is missing. Run `npm run site:build` first.");
    process.exitCode = 1;
    return;
  }
  const port = Number.parseInt(process.env.PORT, 10) || 4173;
  const host = process.env.HOST || "127.0.0.1";
  createServer().listen(port, host, () => {
    console.log(`Recall site preview: http://${host}:${port}`);
  });
}

if (require.main === module) main();

module.exports = { createServer, resolveFile, ROOT };
