const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");

test("docker: validate configuration, compose lint, non-root user and persistent volumes", () => {
  // 1. Verify docker-compose.yml config via compose config
  const composeConfig = spawnSync("docker", ["compose", "config"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(composeConfig.status, 0, `compose config error:\n${composeConfig.stderr}`);
  const configText = composeConfig.stdout;

  // Verify security invariants in docker-compose.yml:
  // - bound to 127.0.0.1 (not 0.0.0.0)
  assert.match(configText, /host_ip:\s*127\.0\.0\.1/);
  assert.match(configText, /target:\s*6767/);
  // - AUTH_MODE is required
  assert.match(configText, /AUTH_MODE:\s*required/);
  // - persistent volumes configured
  assert.match(configText, /recall-data/);
  assert.match(configText, /recall-cache/);
  // - image tag tracks the current package version
  assert.match(configText, new RegExp(`image:\\s*recall:${require("../package.json").version.replace(/\./g, "\\.")}`));
  // - resource limits
  assert.match(configText, /cpus:\s*2/);
  assert.match(configText, /memory:\s*"2147483648"/);
  // - stop grace period
  assert.match(configText, /stop_grace_period:\s*15s/);

  // 2. Inspect Dockerfile for non-root execution, tini init, and healthcheck
  const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
  assert.match(dockerfile, /USER node/, "Dockerfile must switch to unprivileged user");
  assert.match(dockerfile, /HEALTHCHECK/, "Dockerfile must declare a HEALTHCHECK");
  assert.match(dockerfile, /ENTRYPOINT.*tini/, "Dockerfile must use tini init for graceful signal handling");

  // 3. Inspect running container if present or query endpoint
  const psRes = spawnSync(
    "docker",
    ["ps", "--filter", "name=recall", "--format", "{{.ID}} {{.Image}} {{.Status}}"],
    { encoding: "utf8" }
  );
  if (psRes.status === 0 && psRes.stdout.trim()) {
    const inspectRes = spawnSync(
      "docker",
      ["inspect", psRes.stdout.trim().split(" ")[0], "--format", "{{.Config.User}}|{{.State.Health.Status}}"],
      { encoding: "utf8" }
    );
    if (inspectRes.status === 0) {
      const [user, health] = inspectRes.stdout.trim().split("|");
      assert.equal(user, "node", "container must run as unprivileged node user");
      assert.equal(health, "healthy", "container health check must report healthy");
    }
  }
});
