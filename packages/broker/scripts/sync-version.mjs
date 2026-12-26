import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function replaceVersionInFile(contents, targetPath, version) {
  const parsed = JSON.parse(contents);
  let replaced = false;
  let updated;
  if (targetPath.endsWith("marketplace.json")) {
    const entry = Array.isArray(parsed.plugins)
      ? parsed.plugins.find((plugin) => plugin?.name === "mixagents-broker")
      : undefined;
    if (!entry?.source || typeof entry.source.version !== "string") {
      throw new Error(`Could not find mixagents-broker source.version in ${targetPath}`);
    }
    updated = contents.replace(
      /("package"\s*:\s*"mixagents-broker"[\s\S]*?"version"\s*:\s*")([^"]+)(")/,
      (_match, prefix, _current, suffix) => {
        replaced = true;
        return `${prefix}${version}${suffix}`;
      },
    );
  } else {
    if (typeof parsed.version !== "string") {
      throw new Error(`Could not find top-level version in ${targetPath}`);
    }
    updated = contents.replace(
      /("version"\s*:\s*")([^"]+)(")/,
      (_match, prefix, _current, suffix) => {
        replaced = true;
        return `${prefix}${version}${suffix}`;
      },
    );
  }
  if (!replaced) {
    throw new Error(`Failed to update version in ${targetPath}`);
  }
  const reparsed = JSON.parse(updated);
  const effective = targetPath.endsWith("marketplace.json")
    ? reparsed.plugins.find((plugin) => plugin?.name === "mixagents-broker")?.source?.version
    : reparsed.version;
  if (effective !== version) {
    throw new Error(`Version verification failed for ${targetPath}`);
  }
  return updated;
}

export async function syncBrokerVersion({
  repositoryRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url))),
  version,
  check = false,
} = {}) {
  const files = [
    path.join(repositoryRoot, "packages", "broker", "package.json"),
    path.join(repositoryRoot, "packages", "broker", "plugin", "mixagents-broker", "package.json"),
    path.join(
      repositoryRoot,
      "packages",
      "broker",
      "plugin",
      "mixagents-broker",
      ".codex-plugin",
      "plugin.json",
    ),
    path.join(repositoryRoot, ".agents", "plugins", "marketplace.json"),
  ];

  const primary = JSON.parse(await readFile(files[0], "utf8"));
  const targetVersion = version ?? primary.version;
  if (typeof targetVersion !== "string" || !SEMVER.test(targetVersion)) {
    throw new Error(`Invalid semver version: ${String(targetVersion)}`);
  }

  const changed = [];
  for (const filePath of files) {
    const before = await readFile(filePath, "utf8");
    const after = replaceVersionInFile(before, filePath, targetVersion);
    if (after !== before) {
      changed.push(path.relative(repositoryRoot, filePath));
      if (!check) {
        await writeFile(filePath, after, "utf8");
      }
    }
  }
  return { version: targetVersion, changed };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const positional = args.filter((arg) => arg !== "--check");
  if (positional.length > 1 || args.includes("--help") || args.includes("-h")) {
    console.error("Usage: node scripts/sync-version.mjs [--check] [semver]");
    process.exit(args.includes("--help") || args.includes("-h") ? 0 : 2);
  }
  const result = await syncBrokerVersion({ version: positional[0], check });
  if (check && result.changed.length > 0) {
    console.error(
      `Version mismatch (expected ${result.version}): ${result.changed.join(", ")}`,
    );
    process.exit(1);
  }
  if (result.changed.length === 0) {
    console.log(`Broker manifests already at ${result.version}`);
  } else {
    console.log(`Synced Broker version ${result.version}: ${result.changed.join(", ")}`);
  }
}
