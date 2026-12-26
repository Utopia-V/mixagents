import assert from "node:assert/strict";
import { access, cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { syncBrokerVersion } from "../scripts/sync-version.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const repositoryRoot = path.resolve(packageRoot, "../..");

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

test("release metadata exposes one installable Broker plugin with aligned versions", async () => {
  const pluginRoot = path.join(packageRoot, "plugin", "mixagents-broker");
  const [packageManifest, pluginManifest, runtimeManifest, marketplace, mcpConfig] =
    await Promise.all([
      readJson(path.join(packageRoot, "package.json")),
      readJson(path.join(pluginRoot, ".codex-plugin", "plugin.json")),
      readJson(path.join(pluginRoot, "package.json")),
      readJson(path.join(repositoryRoot, ".agents", "plugins", "marketplace.json")),
      readJson(path.join(pluginRoot, ".mcp.json")),
    ]);

  assert.equal(packageManifest.version, pluginManifest.version);
  assert.equal(pluginManifest.version, runtimeManifest.version);
  assert.equal(packageManifest.private, true);
  assert.equal(pluginManifest.name, "mixagents-broker");
  assert.equal(runtimeManifest.name, pluginManifest.name);
  assert.equal(runtimeManifest.publishConfig.access, "public");
  assert.equal(path.basename(pluginRoot), pluginManifest.name);

  assert.equal(marketplace.name, "mixagents");
  assert.equal(marketplace.plugins.length, 1);
  const entry = marketplace.plugins[0];
  assert.equal(entry.name, pluginManifest.name);
  assert.equal(entry.source.source, "npm");
  assert.equal(entry.source.package, runtimeManifest.name);
  assert.equal(entry.source.version, pluginManifest.version);
  assert.equal(entry.source.registry, "https://registry.npmjs.org");
  assert.equal(entry.policy.installation, "AVAILABLE");
  assert.equal(entry.policy.authentication, "ON_INSTALL");
  assert.equal(entry.category, pluginManifest.interface.category);
  assert.ok(
    mcpConfig.mcpServers.broker.env_vars.includes("CODEX_MANAGED_PACKAGE_ROOT"),
  );
  assert.ok(
    mcpConfig.mcpServers.broker.env_vars.includes("MIXAGENTS_BROKER_CREDENTIALS_FILE"),
  );

  await access(path.join(pluginRoot, ".codex-plugin", "plugin.json"));
  await access(path.join(pluginRoot, ".mcp.json"));
  await access(path.join(pluginRoot, "README.md"));
  await access(path.join(pluginRoot, "skills", "broker", "SKILL.md"));
  await access(path.join(pluginRoot, "dist", "codex-process.js"));
  await access(path.join(pluginRoot, "dist", "server.js"));
});

test("version sync script aligns all four Broker manifests and validates semver", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "mixagents-version-sync-"));
  try {
    const targets = [
      path.join("packages", "broker", "package.json"),
      path.join("packages", "broker", "plugin", "mixagents-broker", "package.json"),
      path.join("packages", "broker", "plugin", "mixagents-broker", ".codex-plugin", "plugin.json"),
      path.join(".agents", "plugins", "marketplace.json"),
    ];
    for (const rel of targets) {
      await cp(path.join(repositoryRoot, rel), path.join(scratch, rel), { recursive: true });
    }

    const updated = await syncBrokerVersion({ repositoryRoot: scratch, version: "0.3.0-rc.1" });
    assert.equal(updated.version, "0.3.0-rc.1");
    assert.equal(updated.changed.length, 4);

    const verified = await syncBrokerVersion({ repositoryRoot: scratch, check: true });
    assert.equal(verified.version, "0.3.0-rc.1");
    assert.deepEqual(verified.changed, []);

    const pluginManifest = await readJson(path.join(scratch, targets[2]));
    const marketplace = await readJson(path.join(scratch, targets[3]));
    assert.equal(pluginManifest.version, "0.3.0-rc.1");
    assert.equal(marketplace.plugins[0].source.version, "0.3.0-rc.1");

    await assert.rejects(
      syncBrokerVersion({ repositoryRoot: scratch, version: "not-a-version" }),
      /Invalid semver/,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
});
