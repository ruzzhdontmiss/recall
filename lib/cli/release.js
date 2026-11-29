// Release fetching, checksum verification and safe extraction.
//
// The CLI never installs a development branch: every update resolves a
// versioned release asset, verifies its SHA-256, and only then extracts it.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { spawnSync } = require("child_process");
const semver = require("./semver");

const MIN_NODE_MAJOR = 22;

function currentPlatform() {
  const platform = os.platform();
  const arch = os.arch();
  if (platform === "darwin" && arch === "arm64") {
    return "darwin-arm64";
  }
  if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
    return `linux-${arch === "x64" ? "x86_64" : "arm64"}`;
  }
  if (platform === "darwin" && arch === "x64") {
    throw new Error(
      "macOS Intel (x86_64) is not supported by the local ONNX embedding runtime; please use Docker"
    );
  }
  throw new Error(
    `unsupported platform ${platform}-${arch}; releases cover macOS (arm64) and Linux (x86_64, arm64)`
  );
}

function assetName(version, platform = currentPlatform()) {
  return `recall-${version}-${platform}.tar.gz`;
}

function cleanBase(value) {
  return String(value || "").replace(/\/+$/, "");
}

function endpoints({ config = {}, env = process.env, version = null } = {}) {
  const custom = cleanBase(env.RECALL_RELEASE_BASE || config.releaseBase || "");
  if (custom) {
    return {
      custom: true,
      manifestUrl: `${custom}/version.json`,
      assetBase: custom,
    };
  }
  const repo = config.repo || "ruzzhdontmiss/recall";
  const tag = version ? `v${String(version).replace(/^v/i, "")}` : null;
  return {
    custom: false,
    manifestUrl: tag
      ? `https://github.com/${repo}/releases/download/${tag}/version.json`
      : `https://github.com/${repo}/releases/latest/download/version.json`,
    assetBase: tag
      ? `https://github.com/${repo}/releases/download/${tag}`
      : `https://github.com/${repo}/releases/latest/download`,
  };
}

function isLocalHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

function assertSecureUrl(value, { allowInsecure = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`invalid release URL: ${value}`);
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && (allowInsecure || isLocalHost(url.hostname))) return url;
  throw new Error(
    `refusing insecure release URL ${value}; use HTTPS, or set RECALL_ALLOW_INSECURE=1 for a local test`
  );
}

async function download(url, destination, { allowInsecure = false, timeoutMs = 120000 } = {}) {
  const parsed = assertSecureUrl(url, { allowInsecure });
  const res = await fetch(parsed, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "recall-installer" },
  });
  if (!res.ok) throw new Error(`download failed (${res.status}) for ${url}`);
  if (!res.body) throw new Error(`download returned an empty body for ${url}`);
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(destination, { mode: 0o600 }));
  return destination;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function verifySha256(file, expected) {
  const want = String(expected || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(want)) throw new Error("release manifest has no valid SHA-256 checksum");
  const got = await sha256File(file);
  if (got !== want) {
    throw new Error(`checksum mismatch for ${path.basename(file)}: expected ${want}, got ${got}`);
  }
  return got;
}

function listArchive(archive) {
  const res = spawnSync("tar", ["-tzf", archive], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`could not read release archive: ${(res.stderr || "").trim()}`);
  return res.stdout.split(/\r?\n/).filter(Boolean);
}

function assertSafeEntries(entries, dest = null) {
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.startsWith("/") || entry.includes("\0")) {
      throw new Error(`unsafe absolute path in release archive: ${entry}`);
    }
    const normalized = path.posix.normalize(entry);
    if (normalized === ".." || normalized.startsWith("../") || path.isAbsolute(normalized)) {
      throw new Error(`unsafe path traversal in release archive: ${entry}`);
    }
    if (dest) {
      const target = path.resolve(dest, normalized);
      if (target !== dest && !target.startsWith(`${dest}${path.sep}`)) {
        throw new Error(`release archive entry escapes the install directory: ${entry}`);
      }
    }
  }
}

function safeExtract(archive, destination) {
  const dest = path.resolve(destination);
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const entries = listArchive(archive);
  assertSafeEntries(entries, dest);
  const res = spawnSync("tar", ["-xzf", archive, "-C", dest], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`could not extract release archive: ${(res.stderr || "").trim()}`);
  const roots = fs.readdirSync(dest).filter((name) => name !== ".DS_Store");
  if (roots.length !== 1) throw new Error("release archive must contain exactly one top-level directory");
  return path.join(dest, roots[0]);
}

function validateManifest(manifest, platform = currentPlatform()) {
  if (!manifest || typeof manifest !== "object") throw new Error("release manifest is not an object");
  if (!semver.isValid(manifest.version)) throw new Error(`release manifest has an invalid version: ${manifest.version}`);
  if (manifest.minNode !== undefined && !/^\d+$/.test(String(manifest.minNode))) {
    throw new Error("release manifest has an invalid minNode");
  }
  const asset = manifest.assets && manifest.assets[platform];
  if (!asset) throw new Error(`release ${manifest.version} has no build for ${platform}`);
  if (!asset.file || !/^[A-Za-z0-9._-]+$/.test(asset.file)) {
    throw new Error("release manifest has an invalid asset filename");
  }
  if (!/^[a-f0-9]{64}$/i.test(String(asset.sha256 || ""))) {
    throw new Error("release manifest has an invalid asset checksum");
  }
  return manifest;
}

async function fetchManifest({ config = {}, env = process.env, version = null, allowInsecure = false, timeoutMs = 30000 } = {}) {
  const { manifestUrl } = endpoints({ config, env, version });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "recall-manifest-"));
  const file = path.join(tmp, "version.json");
  try {
    await download(manifestUrl, file, { allowInsecure, timeoutMs });
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    return validateManifest(manifest, currentPlatform());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function downloadVerifiedAsset({ manifest, config = {}, env = process.env, allowInsecure = false, destination }) {
  const platform = currentPlatform();
  const asset = manifest.assets[platform];
  const { assetBase } = endpoints({ config, env, version: manifest.version });
  const file = destination || path.join(os.tmpdir(), asset.file);
  await download(`${assetBase}/${asset.file}`, file, { allowInsecure });
  await verifySha256(file, asset.sha256);
  return { file, platform, asset };
}

function readPackageVersion(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version || null;
  } catch {
    return null;
  }
}

function nodeMajor() {
  return Number(process.versions.node.split(".")[0]);
}

module.exports = {
  MIN_NODE_MAJOR,
  currentPlatform,
  assetName,
  endpoints,
  assertSecureUrl,
  download,
  sha256File,
  verifySha256,
  safeExtract,
  assertSafeEntries,
  validateManifest,
  fetchManifest,
  downloadVerifiedAsset,
  readPackageVersion,
  nodeMajor,
};
