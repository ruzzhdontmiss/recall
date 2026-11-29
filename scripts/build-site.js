#!/usr/bin/env node
// Build the static distribution site into dist/site.
//
//   node scripts/build-site.js
//   SITE_URL=https://recall.example node scripts/build-site.js
//
// The site is plain HTML/CSS/JS. This script only injects the release version,
// repository and install URLs, copies assets, and writes SEO files. It has no
// dependencies and never contacts the network.

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SOURCE = path.join(ROOT, "site");
const OUTPUT = path.join(ROOT, "dist", "site");

const TEXT_EXTENSIONS = new Set([".html", ".css", ".js", ".svg", ".txt", ".xml", ".json", ".webmanifest"]);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function packageVersion() {
  return readJson(path.join(ROOT, "package.json")).version;
}

function repoSlug() {
  const pkg = readJson(path.join(ROOT, "package.json"));
  const fromRepository =
    typeof pkg.repository === "string"
      ? pkg.repository
      : pkg.repository && typeof pkg.repository.url === "string"
        ? pkg.repository.url
        : "";
  const match = fromRepository.match(/github\.com[/:]([^/]+\/[^/.]+)/i);
  return match ? match[1] : "ruzzhdontmiss/recall";
}

function normalizeSiteUrl(value) {
  if (!value) return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`SITE_URL is not a valid URL: ${value}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("SITE_URL must be http(s)");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function resolveSiteUrl(env = process.env) {
  if (env.SITE_URL) return normalizeSiteUrl(env.SITE_URL);
  // Vercel exposes the production hostname to builds. Using it keeps canonical
  // URLs and the sitemap correct without hard-coding a domain.
  if (env.VERCEL_PROJECT_PRODUCTION_URL) {
    return normalizeSiteUrl(`https://${env.VERCEL_PROJECT_PRODUCTION_URL}`);
  }
  return "";
}

function installUrl({ version, repo, env = process.env }) {
  if (env.INSTALL_URL) return env.INSTALL_URL;
  // A versioned GitHub release asset is a real URL; it starts working when the
  // matching release is published. No placeholder domain is ever emitted.
  return `https://github.com/${repo}/releases/download/v${version}/install.sh`;
}

function walk(dir, base = dir) {
  const entries = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) entries.push(...walk(full, base));
    else if (entry.isFile()) entries.push(path.relative(base, full));
  }
  return entries;
}

function render(text, values) {
  let output = text;
  for (const [key, value] of Object.entries(values)) {
    output = output.split(`{{${key}}}`).join(value);
  }
  const unresolved = output.match(/\{\{[A-Z0-9_]+\}\}/g);
  if (unresolved) {
    throw new Error(`unresolved template placeholders: ${[...new Set(unresolved)].join(", ")}`);
  }
  return output;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function pageUrl(siteUrl, relative) {
  const clean = relative.replace(/index\.html$/, "").replace(/\\/g, "/").replace(/\/$/, "");
  return clean ? `${siteUrl}/${clean}` : `${siteUrl}/`;
}

function sitemap(siteUrl, files) {
  const pages = files
    .filter((file) => file.endsWith(".html") && !file.startsWith("404"))
    .map((file) => pageUrl(siteUrl, file));
  const unique = [...new Set(pages)].sort();
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...unique.map((url) => `  <url><loc>${escapeXml(url)}</loc></url>`),
    "</urlset>",
    "",
  ].join("\n");
}

function robots(siteUrl) {
  const lines = ["User-agent: *", "Allow: /"];
  if (siteUrl) lines.push("", `Sitemap: ${siteUrl}/sitemap.xml`);
  lines.push("");
  return lines.join("\n");
}

function stripUnsupportedMeta(html, siteUrl) {
  if (siteUrl) return html;
  // Without a canonical origin, absolute social/canonical URLs would be wrong.
  // Remove those lines rather than emitting localhost or a fabricated domain.
  return html
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/rel="canonical"/.test(line) &&
        !/property="og:url"/.test(line) &&
        !/property="og:image"/.test(line) &&
        !/name="twitter:image"/.test(line)
    )
    .join("\n");
}

function validateLinks(htmlFiles, outputRoot) {
  const problems = [];
  for (const file of htmlFiles) {
    const html = fs.readFileSync(path.join(outputRoot, file), "utf8");
    const hrefs = [...html.matchAll(/(?:href|src)="(\/[^"#?]*)/g)].map((m) => m[1]);
    for (const href of hrefs) {
      if (href === "/") continue;
      const target = path.join(outputRoot, href);
      const candidates = [target, `${target}.html`, path.join(target, "index.html")];
      if (!candidates.some((candidate) => fs.existsSync(candidate))) {
        problems.push(`${file}: missing ${href}`);
      }
    }
  }
  return problems;
}

function buildSite({ env = process.env, quiet = false } = {}) {
  const version = packageVersion();
  const repo = repoSlug();
  const siteUrl = resolveSiteUrl(env);
  const values = {
    VERSION: version,
    TAG: `v${version}`,
    REPO_URL: `https://github.com/${repo}`,
    SITE_URL: siteUrl,
    INSTALL_URL: installUrl({ version, repo, env }),
  };

  fs.rmSync(OUTPUT, { recursive: true, force: true });
  fs.mkdirSync(OUTPUT, { recursive: true });

  const files = walk(SOURCE);
  for (const relative of files) {
    const from = path.join(SOURCE, relative);
    const to = path.join(OUTPUT, relative);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (TEXT_EXTENSIONS.has(path.extname(relative).toLowerCase())) {
      let text = fs.readFileSync(from, "utf8");
      if (relative.endsWith(".html")) text = stripUnsupportedMeta(text, siteUrl);
      fs.writeFileSync(to, render(text, values));
    } else {
      fs.copyFileSync(from, to);
    }
  }

  // Serve the installer from the site as well, so a real domain can expose
  // /install.sh. It is still a versioned, checksum-verified release artifact.
  const installer = path.join(ROOT, "install.sh");
  if (fs.existsSync(installer)) {
    fs.copyFileSync(installer, path.join(OUTPUT, "install.sh"));
    fs.chmodSync(path.join(OUTPUT, "install.sh"), 0o755);
  }

  fs.writeFileSync(
    path.join(OUTPUT, "version.json"),
    `${JSON.stringify({ version, tag: values.TAG, repo: values.REPO_URL, site: siteUrl || null }, null, 2)}\n`
  );
  fs.writeFileSync(path.join(OUTPUT, "robots.txt"), robots(siteUrl));
  if (siteUrl) fs.writeFileSync(path.join(OUTPUT, "sitemap.xml"), sitemap(siteUrl, files));

  const notFound = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Not found — Recall</title>",
    '<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">',
    '<link rel="stylesheet" href="/styles.css">',
    '<meta name="robots" content="noindex">',
    "</head>",
    '<body><main id="main" class="wrap" style="min-height:60vh;display:grid;place-content:center;text-align:center;padding:80px 0">',
    '<div class="section-kicker">404</div>',
    "<h1 style=\"font-size:clamp(38px,7vw,64px);max-width:none\">That page moved on.</h1>",
    '<p class="muted" style="max-width:46ch;margin:0 auto 26px">The page you asked for does not exist. Recall itself is still local.</p>',
    '<div class="hero-actions" style="justify-content:center"><a class="btn btn--primary" href="/">Back home</a><a class="btn" href="/docs">Documentation</a></div>',
    "</main></body></html>",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(OUTPUT, "404.html"), notFound);

  const htmlFiles = files.filter((file) => file.endsWith(".html"));
  const problems = validateLinks(htmlFiles, OUTPUT);
  if (problems.length) throw new Error(`site build has broken internal links:\n${problems.join("\n")}`);

  const summary = {
    version,
    siteUrl: siteUrl || null,
    installUrl: values.INSTALL_URL,
    output: OUTPUT,
    files: walk(OUTPUT).length,
    sitemap: Boolean(siteUrl),
  };
  if (!quiet) {
    console.log(`Built site v${version} → ${path.relative(ROOT, OUTPUT)} (${summary.files} files)`);
    console.log(`  install: ${summary.installUrl}`);
    if (!siteUrl) console.log("  note: SITE_URL was not set; canonical URLs and sitemap.xml were omitted");
  }
  return summary;
}

if (require.main === module) {
  try {
    buildSite();
  } catch (error) {
    console.error(`site build failed: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { buildSite, resolveSiteUrl, installUrl, repoSlug, sitemap, robots };
