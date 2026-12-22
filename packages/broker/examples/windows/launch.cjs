// Optional Windows launcher. Use a private directory outside your projects.
// Build the package first. Both the console and the MCP host must use this launcher.
const path = require("node:path");
const fs = require("node:fs/promises");
const { windowsCredentials } = require("./credentials.cjs");

async function main() {
  const { defaultConfigPath, defaultDataDir } = await import(
    "../../plugin/mixagents-broker/dist/config.js"
  );
  const directory = path.join(defaultDataDir(), "credentials");
  await fs.mkdir(directory, { recursive: true });
  const credentials = windowsCredentials(directory);
  if (process.argv[2] === "console") {
    const { runConsole, consoleOptions } = await import("../../plugin/mixagents-broker/dist/console/index.js");
    await runConsole({ credentials, ...consoleOptions(process.argv.slice(3)) });
  } else if (process.argv[2] === "server") {
    const config = JSON.parse(await fs.readFile(defaultConfigPath(), "utf8"));
    const values = await credentials.environment(config);
    for (const key of Object.keys(values)) delete process.env[key];
    process.env.MIXAGENTS_BROKER_CREDENTIALS_JSON = JSON.stringify(values);
    await import("../../plugin/mixagents-broker/dist/server.js");
  } else {
    throw new Error("Expected console or server");
  }
}

main().catch(() => {
  console.error("Cannot start Broker. Check launch mode, configuration and credential directory.");
  process.exitCode = 1;
});
