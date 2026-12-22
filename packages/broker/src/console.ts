#!/usr/bin/env node
import { consoleOptions, runConsole } from "./console/index.js";

const args = process.argv.slice(2);
const usage =
  "Usage: mixagents [--lang en|zh] [--no-open]\nReads MIXAGENTS_BROKER_CONFIG and MIXAGENTS_BROKER_DATA_DIR.";
if (args[0] === "--help" || args[0] === "-h") {
  console.log(usage);
} else {
  try {
    const options = consoleOptions(args);
    await runConsole(options).catch(() => {
      console.error(
        "Cannot start MixAgents. Check your Broker configuration and local permissions.",
      );
      process.exitCode = 1;
    });
  } catch {
    console.error(usage);
    process.exitCode = 2;
  }
}
