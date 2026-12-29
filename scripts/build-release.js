#!/usr/bin/env node
// Build a per-platform Recall release bundle and its checksum.
//
//   node scripts/build-release.js --platform darwin-arm64
//   node scripts/build-release.js --platform linux-x86_64 --out dist/release
//   node scripts/build-release.js --manifest-only --out dist/release
//
// A bundle contains the runtime application and production node_modules for one
// platform. Native dependencies are not cross-compiled: run this on the target
// platform (the release workflow uses a runner matrix).
//
// Output:
//   recall-<version>-<platform>.tar.gz
//   recall-<version>-<platform>.tar.gz.sha256
//   version-<platform>.json          (fragment, merged by the release job)
//   version.json                     (local convenience manifest)

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const release = require("../lib/cli/release");

const ROOT = path.resolve(__dirname, "..");
const SUPPORTED = ["darwin-arm64", "linux-x86_64", "linux-arm64"];
const RUNTIME_ENTRIES = [
  "server.js",
  "package.json",
  "package-lock.json",
  ".npmrc",
  "README.md",
  ".env.example",
  "LICENSE",
  "lib",
  "public",
  "scripts",
  "bin",
  "docs",
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function packageJson() {
  return readJson(path.join(ROOT, "package.json"));
}

function minNodeMajor(pkg) {
  const match = String((pkg.engines && pkg.engines.node) || ">=22").match(/(\d+)/);
  return match ? Number(match[1]) : 22;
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

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || ROOT,
    env: { ...process.env, ...options.env },
    stdio: options.stdio || "inherit",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
  return result;
}

function copyEntry(source, destination, { skipNodeModules = true } = {}) {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(source), destination);
    return;
  }
  if (!stat.isDirectory()) {
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, stat.mode & 0o777);
    return;
  }
  fs.mkdirSync(destination, { recursive: true, mode: 0o755 });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    // Model caches are runtime data, not code. They can be hundreds of MB and
    // may be evicted to cloud storage; never copy them into a release bundle.
    if (entry.name === ".cache") continue;
    if (skipNodeModules && entry.name === "node_modules") continue;
    copyEntry(path.join(source, entry.name), path.join(destination, entry.name), { skipNodeModules });
  }
}

function copyApp(appDir) {
  for (const entry of RUNTIME_ENTRIES) {
    const source = path.join(ROOT, entry);
    if (!fs.existsSync(source)) {
      if (entry === "server.js" || entry === "lib" || entry === "public" || entry === "scripts" || entry === "bin") {
        throw new Error(`required runtime entry is missing: ${entry}`);
      }
      continue;
    }
    copyEntry(source, path.join(appDir, entry));
  }
  // The published bundle never ships development fixtures or test data.
  for (const relative of ["scripts/fixtures", "scripts/smoke.js", "scripts/smoke-matrix.js"]) {
    fs.rmSync(path.join(appDir, relative), { recursive: true, force: true });
  }
}

function stripModelCaches(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name === ".cache") {
      fs.rmSync(full, { recursive: true, force: true });
      continue;
    }
    stripModelCaches(full);
  }
}

function installDependencies(appDir, { useCurrent }) {
  const destination = path.join(appDir, "node_modules");
  if (useCurrent) {
    const source = path.join(ROOT, "node_modules");
    if (!fs.existsSync(source)) throw new Error("node_modules is missing; run npm ci first");
    console.log("  copying the current node_modules (--use-current)");
    fs.cpSync(source, destination, {
      recursive: true,
      filter: (src) => path.basename(src) !== ".cache",
    });
  } else {
    console.log("  installing production dependencies with npm ci");
    run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: appDir,
      stdio: "inherit",
    });
  }
  stripModelCaches(destination);
}

function verifyRuntime(appDir) {
  const script = `
    const Database = require("better-sqlite3");
    const db = new Database(":memory:");
    db.exec("create table probe (id integer)");
    db.close();
    require("express");
    require("@modelcontextprotocol/sdk/server/mcp.js");
    require("@huggingface/transformers");
    console.log("runtime-ok");
  `;
  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: appDir,
    encoding: "utf8",
    timeout: 120000,
  });
  if (result.status !== 0 || !String(result.stdout).includes("runtime-ok")) {
    throw new Error(
      `runtime verification failed for this platform:\n${(result.stderr || result.stdout || "").trim()}`
    );
  }
}

function findForbidden(appDir) {
  const forbidden = [];
  const walk = (dir, relative = "") => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = path.join(relative, entry.name);
      if (entry.name === ".DS_Store") {
        fs.rmSync(path.join(dir, entry.name), { force: true });
        continue;
      }
      // Runtime dependencies are installed, not authored: scanning them would
      // flag test fixtures and bundled dotfiles that are not our secrets.
      if (entry.name === "node_modules") continue;
      if (entry.isDirectory()) {
        if (["data", "backups", "uploads", ".git"].includes(entry.name)) {
          forbidden.push(`${rel}/`);
          continue;
        }
        walk(path.join(dir, entry.name), rel);
        continue;
      }
      if (entry.name === ".env" || entry.name === "mcp.key" || entry.name === "store.json") {
        forbidden.push(rel);
      } else if (/\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(entry.name)) {
        forbidden.push(rel);
      } else if (/\.log$/i.test(entry.name)) {
        fs.rmSync(path.join(dir, entry.name), { force: true });
      }
    }
  };
  walk(appDir);
  return forbidden;
}

function validateVersion(version, pkg) {
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`invalid version: ${version}`);
  }
  if (version !== pkg.version) {
    throw new Error(
      `release version ${version} does not match package.json ${pkg.version}; bump the package before building`
    );
  }
}

function validateInstaller(version) {
  const file = path.join(ROOT, "install.sh");
  if (!fs.existsSync(file)) throw new Error("install.sh is missing");
  const text = fs.readFileSync(file, "utf8");
  const match = text.match(/^DEFAULT_VERSION="([^"]+)"/m);
  if (!match) throw new Error("install.sh has no DEFAULT_VERSION");
  if (match[1] !== version) {
    throw new Error(
      `install.sh pins ${match[1]} but the release is ${version}; update DEFAULT_VERSION before tagging`
    );
  }
}

function notesFor(version) {
  const file = path.join(ROOT, "docs", "releases", `${version}.md`);
  if (!fs.existsSync(file)) return "";
  const text = fs.readFileSync(file, "utf8");
  return text.length > 20000 ? `${text.slice(0, 20000)}\n\n[truncated]` : text;
}

function readFragments(outDir) {
  const fragments = [];
  if (!fs.existsSync(outDir)) return fragments;
  for (const entry of fs.readdirSync(outDir)) {
    if (!/^version-.+\.json$/.test(entry)) continue;
    try {
      fragments.push(readJson(path.join(outDir, entry)));
    } catch (error) {
      throw new Error(`could not read fragment ${entry}: ${error.message}`);
    }
  }
  return fragments;
}

async function writeManifest(outDir, version, pkg) {
  const fragments = readFragments(outDir).filter((fragment) => fragment.version === version);
  const assets = {};
  for (const fragment of fragments) {
    for (const [platform, asset] of Object.entries(fragment.assets || {})) {
      assets[platform] = asset;
    }
  }
  if (!Object.keys(assets).length) throw new Error("no platform fragments found for the manifest");
  for (const [platform, asset] of Object.entries(assets)) {
    const file = path.join(outDir, asset.file);
    if (!fs.existsSync(file)) throw new Error(`manifest references a missing asset: ${asset.file}`);
    const sha = await sha256File(file);
    if (sha !== asset.sha256) throw new Error(`checksum changed for ${asset.file}`);
    asset.size = fs.statSync(file).size;
    assets[platform] = asset;
  }
  const manifest = {
    version,
    tag: `v${version}`,
    minNode: minNodeMajor(pkg),
    releasedAt: fragments[0] && fragments[0].releasedAt ? fragments[0].releasedAt : new Date().toISOString(),
    notes: notesFor(version),
    assets,
  };
  fs.writeFileSync(path.join(outDir, "version.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

async function buildRelease(options = {}) {
  const pkg = packageJson();
  const version = String(options.version || pkg.version).replace(/^v/, "");
  const platform = options.platform || release.currentPlatform();
  const outDir = path.resolve(options.out || path.join(ROOT, "dist", "release"));
  const useCurrent = Boolean(options.useCurrent);
  const manifestOnly = Boolean(options.manifestOnly);

  if (!SUPPORTED.includes(platform)) {
    throw new Error(`unsupported platform ${platform}; supported: ${SUPPORTED.join(", ")}`);
  }

  if (manifestOnly) {
    fs.mkdirSync(outDir, { recursive: true });
    const manifest = await writeManifest(outDir, version, pkg);
    console.log(`Wrote ${path.join(outDir, "version.json")} with ${Object.keys(manifest.assets).length} platform(s)`);
    return manifest;
  }

  validateVersion(version, pkg);
  validateInstaller(version);

  const current = release.currentPlatform();
  if (platform !== current) {
    throw new Error(
      `cannot build ${platform} on ${current}: native dependencies must be built on the target platform`
    );
  }

  fs.mkdirSync(outDir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), `recall-release-${platform}-`));
  const name = `recall-${version}-${platform}`;
  const appDir = path.join(staging, name);
  fs.mkdirSync(appDir, { recursive: true, mode: 0o755 });

  try {
    console.log(`Building ${name}`);
    copyApp(appDir);
    installDependencies(appDir, { useCurrent });

    const forbidden = findForbidden(appDir);
    if (forbidden.length) {
      throw new Error(`bundle contains files that must never ship: ${forbidden.join(", ")}`);
    }
    verifyRuntime(appDir);

    const archive = path.join(outDir, `${name}.tar.gz`);
    fs.rmSync(archive, { force: true });
    run("tar", ["-czf", archive, "-C", staging, name], {
      env: { COPYFILE_DISABLE: "1" },
    });

    const sha256 = await sha256File(archive);
    const size = fs.statSync(archive).size;
    fs.writeFileSync(path.join(outDir, `${name}.tar.gz.sha256`), `${sha256}  ${name}.tar.gz\n`);

    const fragment = {
      version,
      tag: `v${version}`,
      minNode: minNodeMajor(pkg),
      releasedAt: new Date().toISOString(),
      assets: {
        [platform]: { file: `${name}.tar.gz`, sha256, size },
      },
    };
    fs.writeFileSync(path.join(outDir, `version-${platform}.json`), `${JSON.stringify(fragment, null, 2)}\n`);

    const manifest = await writeManifest(outDir, version, pkg);
    console.log(`  asset:    ${path.relative(ROOT, archive)} (${(size / 1024 / 1024).toFixed(1)} MB)`);
    console.log(`  sha256:   ${sha256}`);
    console.log(`  manifest: ${path.relative(ROOT, path.join(outDir, "version.json"))} (${Object.keys(manifest.assets).length} platform(s))`);
    return manifest;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--manifest-only") options.manifestOnly = true;
    else if (arg === "--use-current") options.useCurrent = true;
    else if (arg === "--platform") options.platform = argv[++i];
    else if (arg.startsWith("--platform=")) options.platform = arg.split("=")[1];
    else if (arg === "--version") options.version = argv[++i];
    else if (arg.startsWith("--version=")) options.version = arg.split("=")[1];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg.startsWith("--out=")) options.out = arg.split("=")[1];
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

if (require.main === module) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`release build: ${error.message}`);
    process.exit(2);
  }
  if (options.help) {
    console.log(
      [
        "Usage: node scripts/build-release.js [options]",
        "",
        "  --platform <p>     darwin-arm64, linux-x86_64, linux-arm64",
        "  --version <v>      Release version (must match package.json)",
        "  --out <dir>        Output directory (default: dist/release)",
        "  --use-current      Copy the existing node_modules instead of npm ci",
        "  --manifest-only    Merge version-*.json fragments into version.json",
      ].join("\n")
    );
    process.exit(0);
  }
  buildRelease(options).catch((error) => {
    console.error(`release build failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { buildRelease, writeManifest, findForbidden, validateInstaller, minNodeMajor, stripModelCaches };
