const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { buildSite } = require("../scripts/build-site");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "dist", "site");
const pkg = require("../package.json");

test("site build injects version, links, sitemap and installer", { timeout: 30000 }, () => {
  const summary = buildSite({ env: { SITE_URL: "https://recall.test" }, quiet: true });
  assert.equal(summary.version, pkg.version);
  assert.equal(summary.siteUrl, "https://recall.test");
  assert.match(summary.installUrl, new RegExp(`/download/v${pkg.version.replace(/\./g, "\\.")}/install\\.sh$`));

  const index = fs.readFileSync(path.join(OUT, "index.html"), "utf8");
  assert.match(index, /Your AI deserves a/);
  assert.match(index, /Persistent, private memory for AI agents/);
  assert.match(index, /rel="canonical" href="https:\/\/recall\.test\/"/);
  assert.equal(index.includes("{{"), false, "no unresolved template placeholders");
  const escaped = pkg.version.replace(/\./g, "\\.");
  assert.match(index, new RegExp(`releases/download/v${escaped}/install\\.sh`));

  for (const page of ["docs/index.html", "security/index.html", "changelog/index.html", "404.html"]) {
    assert.ok(fs.existsSync(path.join(OUT, page)), `missing ${page}`);
    assert.equal(fs.readFileSync(path.join(OUT, page), "utf8").includes("{{"), false, `${page} has placeholders`);
  }

  const sitemap = fs.readFileSync(path.join(OUT, "sitemap.xml"), "utf8");
  assert.match(sitemap, /<loc>https:\/\/recall\.test\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/recall\.test\/docs<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/recall\.test\/security<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/recall\.test\/changelog<\/loc>/);

  const robots = fs.readFileSync(path.join(OUT, "robots.txt"), "utf8");
  assert.match(robots, /Sitemap: https:\/\/recall\.test\/sitemap\.xml/);

  const version = JSON.parse(fs.readFileSync(path.join(OUT, "version.json"), "utf8"));
  assert.equal(version.version, pkg.version);
  assert.equal(version.tag, `v${pkg.version}`);
  assert.equal(version.site, "https://recall.test");

  assert.ok(fs.existsSync(path.join(OUT, "install.sh")), "install.sh should be served from the site");
  assert.ok(fs.existsSync(path.join(OUT, "styles.css")));
  assert.ok(fs.existsSync(path.join(OUT, "app.js")));
  assert.ok(fs.existsSync(path.join(OUT, "assets", "favicon.svg")));
});

test("site build omits canonical URLs and sitemap when no origin is configured", { timeout: 30000 }, () => {
  const summary = buildSite({ env: {}, quiet: true });
  assert.equal(summary.siteUrl, null);
  assert.equal(summary.sitemap, false);

  const index = fs.readFileSync(path.join(OUT, "index.html"), "utf8");
  assert.equal(index.includes('rel="canonical"'), false);
  assert.equal(index.includes('property="og:url"'), false);
  assert.equal(fs.existsSync(path.join(OUT, "sitemap.xml")), false);

  const robots = fs.readFileSync(path.join(OUT, "robots.txt"), "utf8");
  assert.equal(robots.includes("Sitemap:"), false);
  assert.equal(robots.includes("localhost"), false);
});
