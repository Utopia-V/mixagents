import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseAgentId, RuntimeManager } from "../plugin/mixagents-broker/dist/app-server.js";
import { SessionReader } from "../plugin/mixagents-broker/dist/console/sessions.js";
import { parseConfig } from "../plugin/mixagents-broker/dist/config.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));

async function harness(t) {
  const root = await mkdtemp(path.join(tmpdir(), "mixagents-console-"));
  const config = parseConfig(
    {
      dataDir: root,
      routes: {
        local: {
          description: "Offline",
          provider: "fake",
          model: "test-model",
          baseUrl: "http://127.0.0.1:9",
          envKey: "TEST_PROVIDER_KEY",
          envHttpHeaders: { "X-Token": "HEADER_KEY" },
          maxAccess: "workspace-write",
        },
      },
    },
    path.join(root, "broker.json"),
    {},
  );
  const environment = {
    SystemRoot: process.env.SystemRoot,
    TEST_PROVIDER_KEY: "dummy",
    HEADER_KEY: "dummy",
    MIXAGENTS_BROKER_CREDENTIALS_JSON: '{"TEST_PROVIDER_KEY":"dummy"}',
    HTTPS_PROXY: "http://127.0.0.1:9",
  };
  const owner = new RuntimeManager(root, "unused", environment, {
    command: process.execPath,
    prefixArgs: [fixture],
  });
  // Fail the fake reader (including lock probes) if any secret is forwarded.
  // Simulate an unavailable App Server for one runtime only.
  const check = `
    const env = process.env;
    if (env.TEST_PROVIDER_KEY || env.HEADER_KEY || env.MIXAGENTS_BROKER_CREDENTIALS_JSON ||
        env.HTTPS_PROXY || env.CODEX_HOME.includes("offline-ro-")) process.exit(1);
  `;
  const reader = new SessionReader(config, {
    environment,
    processOverride: {
      command: process.execPath,
      prefixArgs: ["--import", "data:text/javascript," + encodeURIComponent(check), fixture],
    },
  });
  t.after(async () => {
    await reader.close();
    await owner.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const route = config.routes[0];
  const runtime = await owner.forRoute(route, "read-only");
  return { root, reader, owner, route, runtime };
}

test("the dashboard cannot create a worker or take over a cached runtime", async (t) => {
  const { root, runtime, route } = await harness(t);
  const observer = new RuntimeManager(root, process.execPath, {}, undefined, "observer");
  t.after(() => observer.close());
  await assert.rejects(observer.forRoute(route, "read-only"), { code: "observer_read_only" });
  const { agentId } = await runtime.startAgent("simple task", root);
  await observer.forAgent(agentId);
  await assert.rejects(observer.forRoute(route, "read-only"), { code: "observer_read_only" });
});

test("refresh discovers new runtimes and observes a live owner without changing its files", async (t) => {
  const { root, runtime, reader, owner, route } = await harness(t);
  assert.deepEqual(await reader.list(), { sessions: [], warnings: [] });
  const { agentId } = await runtime.startAgent("slow task", root);
  const configPath = path.join(runtime.spec.directory, "config.toml");
  const config = (await readFile(configPath, "utf8")) + "# keep this file\n";
  await writeFile(configPath, config);

  assert.deepEqual(await reader.list(), {
    sessions: [
      {
        agentId,
        route: "local",
        provider: "fake",
        model: "test-model",
        access: "read-only",
        title: "slow task",
        cwd: root,
        updatedAt: 2000,
        status: "running",
      },
    ],
    warnings: [],
  });
  assert.equal(await readFile(configPath, "utf8"), config);
  await runtime.interrupt(parseAgentId(agentId).threadId);

  const offline = await owner.forRoute({ ...route, id: "offline" }, "read-only");
  await offline.startAgent("slow unavailable", root);
  const writable = await owner.forRoute(route, "workspace-write");
  const other = await writable.startAgent("slow new task", root);
  await mkdir(path.join(root, "runtimes", "foreign"));

  const { sessions, warnings } = await reader.list();
  assert.equal(sessions.length, 2);
  assert.equal(sessions.find((session) => session.agentId === agentId).status, "interrupted");
  assert.equal(sessions.find((session) => session.agentId === other.agentId).access, "workspace-write");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /offline-ro-/);
});

test("a stale writer probe leaves the thread immediately available to Broker", async (t) => {
  const { root, reader, runtime } = await harness(t);
  await runtime.start();
  // A persisted unfinished turn without a live owner, just as after SIGKILL.
  const thread = {
    id: "abandoned",
    modelProvider: "fake",
    cwd: root,
    preview: "unfinished",
    turns: [{ id: "turn", status: "inProgress", items: [] }],
  };
  const file = path.join(runtime.spec.directory, "fake-threads", "abandoned.json");
  await writeFile(file, JSON.stringify(thread));
  const { sessions } = await reader.list();
  assert.equal(sessions[0].status, "interrupted");
  assert.equal((await runtime.send(thread.id, "slow follow-up")).status, "running");
  assert.equal((await reader.list()).sessions[0].status, "running");
});

test("session summaries omit the conversation and flag missing working directories", async (t) => {
  const { root, runtime, reader } = await harness(t);
  await runtime.start();
  const thread = {
    id: "history",
    modelProvider: "fake",
    cwd: path.join(root, "no-longer-present"),
    preview: "Inspect build",
    turns: [{ id: "done", status: "completed", items: [{ type: "agentMessage", text: "private reply" }] }],
  };
  const file = path.join(runtime.spec.directory, "fake-threads", "history.json");
  await writeFile(file, JSON.stringify(thread));
  const { sessions } = await reader.list();
  assert.equal(sessions[0].title, "Inspect build");
  assert.equal(sessions[0].cwdMissing, true);
  assert.ok(!JSON.stringify(sessions).includes("private reply"));
});
