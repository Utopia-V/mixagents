import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  encodeAgentId,
  renderRuntimeConfig,
  runtimeIdFor,
} from "../plugin/mixagents-broker/dist/app-server.js";
import { parseConfig } from "../plugin/mixagents-broker/dist/config.js";
import { buildResume, windowsArgument } from "../plugin/mixagents-broker/dist/console/terminal.js";

const id = "019d3392-2fb3-7168-9086-518764a64920";
const help = async () => "  --no-daemon\n  --no-alt-screen";
const env = {
  PATH: "trusted",
  CODEX_HOME: "unrelated",
  OPENAI_API_KEY: "unrelated",
  MIXAGENTS_BROKER_CREDENTIALS_JSON: JSON.stringify({
    SERVICE_KEY: "fallback",
    HEADER_TOKEN: "header",
    OTHER_KEY: "unrelated",
  }),
};

async function fixture(t, access = "workspace-write") {
  const dataDir = await mkdtemp(path.join(tmpdir(), "mix-terminal-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(dataDir, "project $ & ' % 中文");
  await mkdir(cwd);
  const service = {
    description: "Offline",
    model: "test-model",
    provider: "mock",
    baseUrl: "https://example.invalid",
    maxAccess: "workspace-write",
    envKey: "SERVICE_KEY",
    envHttpHeaders: { "X-Token": "HEADER_TOKEN" },
  };
  const config = parseConfig(
    {
      dataDir,
      workspaceRoots: [cwd],
      codexBin: process.execPath,
      routes: { service, other: { ...service, envKey: "OTHER_KEY" } },
    },
    path.join(dataDir, "broker.json"),
    {},
  );
  const route = config.routes[0];
  const runtimeId = runtimeIdFor(route, access);
  const home = path.join(dataDir, "runtimes", runtimeId);
  const metadata = { version: 1, runtimeId, access, route };
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, "runtime.json"), JSON.stringify(metadata));
  await writeFile(path.join(home, "config.toml"), renderRuntimeConfig(route));
  const session = {
    agentId: encodeAgentId(runtimeId, id),
    route: route.id,
    access,
    provider: route.provider,
    model: route.model,
    status: "completed",
    cwd,
    title: "Never copy the title to argv",
    updatedAt: 1,
  };
  return { config, home, session, metadata };
}

test("resume passes only the selected credentials and native session ID, even with a live writer", async (t) => {
  const { config, home, session } = await fixture(t);
  const store = {
    async environment({ routes }) {
      assert.deepEqual(routes, { service: config.routes[0] });
      return { SERVICE_KEY: "managed", OTHER_KEY: "unrelated", PATH: "untrusted" };
    },
  };
  const probe = async (command, environment) => {
    assert.equal(command, process.execPath);
    assert.deepEqual(environment, { CODEX_HOME: home, PATH: "trusted" });
    return help();
  };
  session.status = "running";
  const result = await buildResume(config, session, store, env, probe);
  const cwd = await realpath(session.cwd);
  assert.equal(result.cwd, cwd);
  assert.deepEqual(result.args, [
    "resume",
    "--no-daemon",
    "--no-alt-screen",
    "--cd",
    cwd,
    "--sandbox",
    "workspace-write",
    "--model",
    "test-model",
    "-c",
    'model_provider="mock"',
    id,
  ]);
  assert.deepEqual(result.env, {
    CODEX_HOME: home,
    PATH: "trusted",
    SERVICE_KEY: "managed",
    HEADER_TOKEN: "header",
  });
  assert.equal(env.CODEX_HOME, "unrelated");
});

test("a detached terminal needs fixed access at both creation and resume to allow writes", async (t) => {
  const { config, home, session, metadata } = await fixture(t);
  const fixed = config.routes[0];
  // Simulate a policy that requires authority unavailable to the dashboard.
  const scoped = { ...fixed, maxAccess: "session-bound" };
  for (const [original, current] of [[scoped, fixed], [fixed, scoped], [scoped, scoped]]) {
    await writeFile(path.join(home, "runtime.json"), JSON.stringify({ ...metadata, route: original }));
    const cfg = { ...config, routes: [current] };
    const { args } = await buildResume(cfg, session, undefined, env, help);
    assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
    assert.equal(args[args.indexOf("--ask-for-approval") + 1], "never");
    const changed = { ...cfg, routes: [{ ...current, baseUrl: "https://other.invalid" }] };
    await assert.rejects(buildResume(changed, session, undefined, env, help), /configured route/);
  }
});

test("native resume accepts Codex's TUI and project trust entries across workspaces", async (t) => {
  const { config, home, session } = await fixture(t);
  const file = path.join(home, "config.toml");
  const core = renderRuntimeConfig(config.routes[0]);
  const tui = "\n[tui]\nscreen_reader_detection_done = true\n";
  const project = `\n[projects.'${path.join(config.dataDir, "another project")}']\ntrust_level = "trusted"\n`;
  const current = `\n[projects.${JSON.stringify(session.cwd)}]\ntrust_level = "untrusted"\n`;
  for (const extra of [tui, project, tui + project, project + current + tui]) {
    const text = (core + extra).replace(/\n/g, "\r\n");
    await writeFile(file, text);
    const { args } = await buildResume(config, session, undefined, env, help);
    assert.equal(args.at(-1), id);
    assert.equal(args[args.indexOf("--sandbox") + 1], session.access);
  }
});

test("unknown TOML or a changed runtime blocks resume before fetching credentials", async (t) => {
  const { config, home, session } = await fixture(t);
  const file = path.join(home, "config.toml");
  const core = renderRuntimeConfig(config.routes[0]);
  const project = `\n[projects.'${config.dataDir}']\ntrust_level = "trusted"\n`;
  const tui = "\n[tui]\nscreen_reader_detection_done = false\n";
  for (const text of [
    core.replace("example.invalid", "other.invalid") + project,
    core.replace('"SERVICE_KEY" = "exclude"', '"SERVICE_KEY" = "include"') + project,
    core + project + "\n[model_providers.other]\nname = 'extra'\n",
    core + project + "model = 'other'\n" + tui,
    core + project.replace("trusted", "other"),
    core + project.replace(config.dataDir, "relative"),
    core + project.replace(config.dataDir, "x'.other.'y"),
    core + project + project,
    core + tui + tui,
    core + tui + "[projects.'unfinished']\n",
  ]) {
    await writeFile(file, text);
    await assert.rejects(
      buildResume(config, session, { environment: assert.fail }, env, assert.fail),
      { code: "runtime_changed" },
    );
  }
});

test("older CLI retains native read-only mode without an unsupported daemon flag", async (t) => {
  const { config, session } = await fixture(t, "read-only");
  const result = await buildResume(config, session, undefined, env, async () => "--no-alt-screen");
  assert.ok(!result.args.includes("--no-daemon"));
  assert.equal(result.args[result.args.indexOf("--sandbox") + 1], "read-only");
  assert.equal(result.env.SERVICE_KEY, "fallback");
});

test("missing project opens only in the empty private read-only workspace", async (t) => {
  const { config, session } = await fixture(t);
  session.cwd = path.join(config.dataDir, "missing");
  const resume = () => buildResume(config, session, undefined, env, help);
  const { args, cwd } = await resume();
  assert.equal(cwd, path.join(config.dataDir, "resume-workspace"));
  assert.equal(args[args.indexOf("--cd") + 1], cwd);
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  session.cwd = cwd;
  const reopened = await resume();
  assert.equal(reopened.args[reopened.args.indexOf("--sandbox") + 1], "read-only");
  await writeFile(path.join(cwd, "unexpected"), "data");
  await assert.rejects(resume, /temporary workspace/);
  await rm(cwd, { recursive: true });
  await symlink(config.workspaceRoots[0], cwd, "junction");
  await assert.rejects(resume, /temporary workspace/);
});

test("rejects unknown sessions, changed routes, unsafe workspaces, changed metadata and TOML", async (t) => {
  const { config, home, session, metadata } = await fixture(t);
  const resume = (s = {}) => buildResume(config, { ...session, ...s }, undefined, env, help);
  for (const change of [
    { status: "unknown" },
    { status: "not_found" },
    { provider: "other" },
    { access: "read-only" },
    { route: "other" },
    { model: "other" },
    { cwd: "." },
    { cwd: config.dataDir },
    { agentId: session.agentId + " --last" },
  ]) {
    await assert.rejects(resume(change));
  }
  config.routes[0].maxAccess = "read-only";
  await assert.rejects(resume(), /capped/);
  config.routes[0].maxAccess = "workspace-write";
  await writeFile(path.join(home, "config.toml"), "model_provider = 'other'");
  await assert.rejects(resume(), /configured route/);
  metadata.route.baseUrl = "https://other.invalid";
  await writeFile(path.join(home, "runtime.json"), JSON.stringify(metadata));
  await assert.rejects(resume(), /metadata/);
});

test("credential failures do not expose secret diagnostics", async (t) => {
  const { config, session } = await fixture(t);
  const faulty = {
    async environment() {
      throw new Error("secret");
    },
  };
  for (const store of [undefined, faulty]) {
    await assert.rejects(buildResume(config, session, store, {}, help), {
      message: "Check the credentials for this route.",
    });
  }
});

test(
  "Windows native argument quoting survives spaces, quotes, backslashes and shell syntax",
  {
    skip: process.platform !== "win32",
  },
  () => {
    const values = ["", "C:\\test a\\", 'a\\b\\"c', 'model_provider="mock"', "$(& ; | % ! ) 中文"];
    const args = ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...values];
    const output = execFileSync(process.execPath, args.map(windowsArgument), {
      argv0: "node",
      windowsVerbatimArguments: true,
      windowsHide: true,
      encoding: "utf8",
      env: { SystemRoot: process.env.SystemRoot },
    });
    assert.deepEqual(JSON.parse(output), values);
  },
);
