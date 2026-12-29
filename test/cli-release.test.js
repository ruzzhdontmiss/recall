const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const semver = require("../lib/cli/semver");
const release = require("../lib/cli/release");
const buildRelease = require("../scripts/build-release");
const pkg = require("../package.json");

function tmp(prefix = "recall-release-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function validManifest(overrides = {}) {
  return {
    version: "0.2.0",
    tag: "v0.2.0",
    minNode: 22,
    assets: {
      "darwin-arm64": {
        file: "recall-0.2.0-darwin-arm64.tar.gz",
        sha256: "a".repeat(64),
        size: 10,
      },
    },
    ...overrides,
  };
}

test("current release metadata is consistent with the package version", () => {
  assert.doesNotThrow(() => buildRelease.validateInstaller(pkg.version));
  assert.throws(() => buildRelease.validateInstaller("0.0.0"), /install\.sh pins/);
  assert.ok(
    fs.existsSync(path.join(__dirname, "..", "docs", "releases", `${pkg.version}.md`)),
    `missing docs/releases/${pkg.version}.md`
  );
  const compose = fs.readFileSync(path.join(__dirname, "..", "docker-compose.yml"), "utf8");
  assert.match(compose, new RegExp(`^\\s*image:\\s*recall:${pkg.version.replace(/\./g, "\\.")}\\s*$`, "m"));
});

test("release bundles strip nested model caches from node_modules", () => {
  const dir = tmp();
  const nm = path.join(dir, "node_modules");
  fs.mkdirSync(path.join(nm, "@huggingface", "transformers", ".cache", "Xenova"), { recursive: true });
  fs.writeFileSync(path.join(nm, "@huggingface", "transformers", ".cache", "Xenova", "model.onnx"), "cached");
  fs.writeFileSync(path.join(nm, "@huggingface", "transformers", "package.json"), "{}");
  fs.mkdirSync(path.join(nm, ".cache"), { recursive: true });
  fs.writeFileSync(path.join(nm, ".cache", "top.bin"), "cached");
  buildRelease.stripModelCaches(nm);
  assert.equal(fs.existsSync(path.join(nm, "@huggingface", "transformers", ".cache")), false);
  assert.equal(fs.existsSync(path.join(nm, ".cache")), false);
  assert.equal(fs.existsSync(path.join(nm, "@huggingface", "transformers", "package.json")), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("semver compares releases and rejects malformed versions", () => {
  assert.equal(semver.isValid("0.2.0"), true);
  assert.equal(semver.isValid("1.2.3-rc.1"), true);
  assert.equal(semver.isValid("v1.2.3"), true);
  assert.equal(semver.isValid("1.2"), false);
  assert.equal(semver.isGreater("0.2.1", "0.2.0"), true);
  assert.equal(semver.isGreater("0.2.0", "0.2.0"), false);
  assert.equal(semver.isGreater("0.1.9", "0.2.0"), false);
  assert.equal(semver.isGreater("1.0.0", "0.9.9"), true);
  assert.equal(semver.isGreater("0.10.0", "0.9.9"), true);
});

test("release manifest validation rejects unsafe or incomplete assets", () => {
  const manifest = release.validateManifest(validManifest(), "darwin-arm64");
  assert.equal(manifest.version, "0.2.0");

  assert.throws(() => release.validateManifest(validManifest({ version: "latest" }), "darwin-arm64"), /invalid version/);
  assert.throws(() => release.validateManifest(validManifest({ assets: {} }), "darwin-arm64"), /no build/);
  assert.throws(
    () =>
      release.validateManifest(
        validManifest({
          assets: { "darwin-arm64": { file: "../escape.tar.gz", sha256: "a".repeat(64) } },
        }),
        "darwin-arm64"
      ),
    /invalid asset filename/
  );
  assert.throws(
    () =>
      release.validateManifest(
        validManifest({
          assets: { "darwin-arm64": { file: "ok.tar.gz", sha256: "not-a-checksum" } },
        }),
        "darwin-arm64"
      ),
    /invalid asset checksum/
  );
});

test("archive validation rejects absolute paths, traversal and escaping entries", () => {
  assert.doesNotThrow(() => release.assertSafeEntries(["recall-0.2.0/package.json"]));
  assert.throws(() => release.assertSafeEntries(["/etc/passwd"]), /absolute path/);
  assert.throws(() => release.assertSafeEntries(["recall/../../etc/passwd"]), /path traversal/);
  assert.throws(() => release.assertSafeEntries([".."]), /path traversal/);
  assert.throws(() => release.assertSafeEntries(["recall/\0evil"]), /absolute path/);

  const dest = path.join(tmp(), "extract");
  fs.mkdirSync(dest, { recursive: true });
  assert.throws(() => release.assertSafeEntries(["recall/ok", "../../escape"], dest), /path traversal/);
});

test("checksums detect a modified archive", async () => {
  const dir = tmp();
  const file = path.join(dir, "asset.bin");
  fs.writeFileSync(file, "recall-release");
  const hash = await release.sha256File(file);
  assert.match(hash, /^[a-f0-9]{64}$/);
  await assert.doesNotReject(() => release.verifySha256(file, hash));
  fs.writeFileSync(file, "tampered");
  await assert.rejects(() => release.verifySha256(file, hash), /checksum mismatch/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("safe extraction accepts one top-level directory and rejects a second", () => {
  const dir = tmp();
  const source = path.join(dir, "source");
  fs.mkdirSync(path.join(source, "recall-0.2.0"), { recursive: true });
  fs.writeFileSync(path.join(source, "recall-0.2.0", "package.json"), "{}");
  const good = path.join(dir, "good.tar.gz");
  let res = spawnSync("tar", ["-czf", good, "-C", source, "recall-0.2.0"], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);

  const extracted = release.safeExtract(good, path.join(dir, "out"));
  assert.equal(path.basename(extracted), "recall-0.2.0");
  assert.equal(fs.readFileSync(path.join(extracted, "package.json"), "utf8"), "{}");

  fs.mkdirSync(path.join(source, "second"), { recursive: true });
  fs.writeFileSync(path.join(source, "second", "file"), "x");
  const bad = path.join(dir, "bad.tar.gz");
  res = spawnSync("tar", ["-czf", bad, "-C", source, "recall-0.2.0", "second"], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.throws(() => release.safeExtract(bad, path.join(dir, "out2")), /one top-level directory/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("release endpoints use HTTPS except for an explicit local mirror", () => {
  const remote = release.endpoints({ config: { repo: "owner/repo" }, env: {}, version: "0.2.0" });
  assert.match(remote.manifestUrl, /^https:\/\/github\.com\/owner\/repo\/releases\/download\/v0\.2\.0\//);
  assert.match(remote.assetBase, /^https:\/\//);

  const latest = release.endpoints({ config: { repo: "owner/repo" }, env: {}, version: null });
  assert.match(latest.manifestUrl, /releases\/latest\/download\/version\.json$/);

  const local = release.endpoints({
    config: {},
    env: { RECALL_RELEASE_BASE: "http://127.0.0.1:8099/" },
    version: null,
  });
  assert.equal(local.manifestUrl, "http://127.0.0.1:8099/version.json");

  assert.throws(() => release.assertSecureUrl("http://example.com/x"), /refusing insecure/);
  assert.doesNotThrow(() => release.assertSecureUrl("http://127.0.0.1:8099/x"));
  assert.doesNotThrow(() => release.assertSecureUrl("https://example.com/x"));
  assert.throws(() => release.assertSecureUrl("file:///etc/passwd"), /refusing insecure release URL/);
});
