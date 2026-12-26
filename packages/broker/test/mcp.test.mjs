import assert from "node:assert/strict";
import {
  access,
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const serverPath = path.join(
  packageRoot,
  "plugin",
  "mixagents-broker",
  "dist",
  "server.js",
);
const fixturePath = path.join(packageRoot, "test", "fixtures", "fake-codex.mjs");

class Client {
  constructor(child, { roots = [], onElicitation } = {}) {
    this.child = child;
    this.roots = roots;
    this.onElicitation = onElicitation;
    this.elicitationRequests = [];
    this.nextId = 1;
    this.pending = new Map();
    this.lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lines.on("line", (line) => void this.accept(JSON.parse(line)));
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params = {}) {
    const id = this.nextId++;
    this.lastRequestId = id;
    const result = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.send({ jsonrpc: "2.0", id, method, params });
    return result;
  }

  async accept(message) {
    if (message.method && message.id !== undefined) {
      if (message.method === "roots/list") {
        this.send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            roots: this.roots.map((root) => ({ uri: pathToFileURL(root).href })),
          },
        });
        return;
      }
      if (message.method === "elicitation/create" && this.onElicitation) {
        this.elicitationRequests.push(message.params);
        try {
          const result = await this.onElicitation(message.params);
          this.send({ jsonrpc: "2.0", id: message.id, result });
        } catch (error) {
          this.send({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32000, message: error.message },
          });
        }
        return;
      }
      this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "Unsupported client method" },
      });
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result);
  }
}

function resolvePaths(value, context) {
  return typeof value === "function" ? value(context) : (value ?? []);
}

async function launchServer(options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "mixagents-broker-mcp-"));
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "state");
  const configPath = path.join(root, "broker.json");
  const fakeBin = path.join(
    root,
    process.platform === "win32" ? "fake-codex.cmd" : "fake-codex",
  );
  await mkdir(workspace);
  if (process.platform === "win32") {
    await writeFile(
      fakeBin,
      `@echo off\r\n"${process.execPath}" "${fixturePath}" %*\r\n`,
      "utf8",
    );
  } else {
    await writeFile(
      fakeBin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixturePath)} "$@"\n`,
      "utf8",
    );
    await chmod(fakeBin, 0o755);
  }

  const context = { root, workspace, dataDir, configPath, fakeBin };
  const workspaceRoots = resolvePaths(options.workspaceRoots, context);
  await writeFile(
    configPath,
    `${JSON.stringify({
      workspaceRoots,
      dataDir,
      codexBin: fakeBin,
      routes: {
        mcp: {
          description: "MCP integration fixture",
          provider: "fake_provider",
          model: "fake-model",
          baseUrl: "http://127.0.0.1:19091",
          envKey: "TEST_PROVIDER_KEY",
          maxAccess: options.maxAccess ?? "workspace-write",
        },
      },
    })}\n`,
    "utf8",
  );

  const serverEnvironment = {
    ...process.env,
    MIXAGENTS_BROKER_CONFIG: configPath,
    MIXAGENTS_BROKER_CREDENTIALS_JSON: JSON.stringify({
      TEST_PROVIDER_KEY: "mcp-test-secret",
    }),
  };
  delete serverEnvironment.TEST_PROVIDER_KEY;
  // The Node test runner marks its descendants with NODE_TEST_CONTEXT. A
  // spawned production MCP server must not inherit that runner transport.
  delete serverEnvironment.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [serverPath], {
    env: serverEnvironment,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderr.push(chunk));

  const advertisedRoots =
    options.clientRoots === undefined
      ? undefined
      : resolvePaths(options.clientRoots, context);
  const client = new Client(child, {
    roots: advertisedRoots,
    onElicitation: options.onElicitation,
  });
  const capabilities = {};
  if (advertisedRoots !== undefined) {
    capabilities.roots = {};
  }
  if (options.onElicitation) {
    capabilities.elicitation = {};
  }
  const initialized = await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities,
    clientInfo: { name: "broker-test", version: "1" },
  });
  client.send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });

  return {
    ...context,
    child,
    client,
    initialized,
    async close() {
      child.stdin.end();
      let forced = false;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          forced = true;
          child.kill();
          resolve();
        }, 1_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      assert.equal(forced, false, "MCP server should stop its App Server children on stdin close");
      assert.equal(stderr.join(""), "");
    },
  };
}

function approve() {
  return { action: "accept", content: { decision: "approve" } };
}

function hostMeta(cwd, permissionProfile = { type: "disabled" }) {
  return {
    threadId: "parent",
    "codex/sandbox-launcher": { codexExecutable: process.execPath },
    "codex/sandbox-state": {
      permissionProfile,
      sandboxCwd: pathToFileURL(cwd).href,
      codexLinuxSandboxExe: null,
      useLegacyLandlock: false,
      useMxc: false,
    },
  };
}

function managedProfile(root) {
  const special = (kind) => ({ type: "special", value: { kind } });
  const entries = [{ path: special("root"), access: "read" }];
  if (root) {
    entries.push(
      { path: { type: "path", path: root }, access: "write" },
      { path: special("slash_tmp"), access: "write" },
      { path: special("tmpdir"), access: "write" },
    );
    for (const name of [".git", ".agents", ".codex", ".aws"]) {
      entries.push({
        path: { type: "path", path: path.join(root, name) },
        access: "read", missing_path_behavior: "skip",
      });
    }
  }
  return { type: "managed", file_system: { type: "restricted", entries }, network: "restricted" };
}

test("inherit requires host metadata and never accepts authority from arguments", async (t) => {
  const app = await launchServer({ maxAccess: "inherit", onElicitation: approve });
  t.after(() => app.close());
  const { client, workspace: cwd } = app;
  const full = hostMeta(cwd);
  assert.deepEqual(app.initialized.capabilities.experimental["codex/sandbox-state"], {});
  const call = (name, args, _meta) => client.request("tools/call", { name, arguments: args, _meta });
  const args = { route: "mcp", task: "simple task", cwd, _meta: full };
  const view = (await call("routes", {})).structuredContent.routes[0];
  assert.equal(view.available, false);
  assert.equal(view.permissionError, "inheritance_unavailable");
  for (const invalid of [
    undefined, {}, { ...full, "codex/sandbox-launcher": undefined },
    hostMeta(cwd, { type: "disabled", customRestriction: true }),
    hostMeta(cwd, { type: "external" }),
    { ...full, "codex/sandbox-state-meta": {} },
  ]) {
    assert.equal((await call("spawn_agent", args, invalid)).structuredContent.code, "inheritance_unavailable");
  }
  const ro = hostMeta(cwd, managedProfile());
  for (const access of ["danger-full-access", "workspace-write"]) {
    assert.equal((await call("spawn_agent", { ...args, access }, ro)).isError, true);
  }
  assert.equal(client.elicitationRequests.length, 0);
  await assert.rejects(access(app.dataDir), { code: "ENOENT" });
});

test("inherited workers are bound to the caller and profile on every tool", async (t) => {
  const app = await launchServer({ maxAccess: "inherit", onElicitation: approve });
  t.after(() => app.close());
  const { client, workspace: cwd } = app;
  const full = hostMeta(cwd);
  const call = (name, args, _meta) => client.request("tools/call", { name, arguments: args, _meta });
  const args = { route: "mcp", task: "simple task", cwd };
  const { agentId } = (await call("spawn_agent", args, full)).structuredContent;
  assert.match(agentId, /-full-/);
  const narrow = await call("spawn_agent", { ...args, access: "read-only" }, full);
  assert.match(narrow.structuredContent.agentId, /-ro-/);
  for (const other of [
    undefined, { ...full, threadId: "different" }, hostMeta(cwd, managedProfile()),
    { ...full, "codex/sandbox-launcher": { codexExecutable: app.fakeBin } },
  ]) {
    for (const name of ["send", "interrupt_agent", "wait_agent"]) {
      const result = await call(name, { agentId, agentIds: [agentId], message: "follow up" }, other);
      assert.equal(result.structuredContent.code, "access_denied");
    }
    assert.deepEqual((await call("list_agents", {}, other)).structuredContent.agents, []);
  }
  const waited = await call("wait_agent", { agentIds: [agentId], timeoutMs: 2000 }, full);
  assert.equal(waited.structuredContent.agents[0].status, "completed");
  assert.equal(client.elicitationRequests.length, 0);
});

test("inherited workspace cannot be widened by approved roots or a directory link", async (t) => {
  const app = await launchServer({
    maxAccess: "inherit", workspaceRoots: ({ root }) => [root], onElicitation: approve,
  });
  t.after(() => app.close());
  const { client, workspace, root } = app;
  const outside = path.join(root, "outside");
  await mkdir(outside);
  const link = path.join(workspace, "link");
  await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
  const spawn = (cwd, profile) => client.request("tools/call", {
    name: "spawn_agent", arguments: { route: "mcp", task: "simple task", cwd },
    _meta: hostMeta(workspace, profile),
  });
  const policy = managedProfile(workspace);
  for (const dir of [outside, link]) {
    assert.equal((await spawn(dir, policy)).structuredContent.code, "access_denied");
  }
  assert.match((await spawn(workspace, policy)).structuredContent.agentId, /-rw-/);

  // Duplicate writable root entries (as Codex emits for --add-dir / writable_roots) stay recognized.
  const multi = managedProfile(workspace);
  multi.file_system.entries.splice(2, 0, { path: { type: "path", path: outside }, access: "write" });
  multi.file_system.entries.splice(5, 0, { path: { type: "path", path: outside }, access: "write" });
  for (const name of [".git", ".agents", ".codex", ".aws"]) {
    multi.file_system.entries.push({
      path: { type: "path", path: path.join(outside, name) },
      access: "read",
      missing_path_behavior: "skip",
    });
  }
  assert.match((await spawn(outside, multi)).structuredContent.agentId, /-rw-/);

  policy.file_system.entries.push({ path: { type: "path", path: workspace }, access: "none" });
  assert.equal((await spawn(workspace, policy)).structuredContent.code, "inheritance_unavailable");
  assert.equal(client.elicitationRequests.length, 0);
});

function spawnAgent(client, cwd, task = "simple workspace task") {
  return client.request("tools/call", {
    name: "spawn_agent",
    arguments: {
      route: "mcp",
      task,
      cwd,
      access: "workspace-write",
    },
  });
}

test("the packaged STDIO server exposes the six-tool workflow", async () => {
  const app = await launchServer({
    clientRoots: ({ workspace }) => [workspace],
    onElicitation: approve,
  });
  try {
    assert.equal(app.initialized.serverInfo.name, "mixagents-broker");
    assert.equal(
      app.initialized.serverInfo.version,
      JSON.parse(
        await readFile(new URL("../plugin/mixagents-broker/package.json", import.meta.url), "utf8"),
      ).version,
    );

    const listedTools = await app.client.request("tools/list");
    assert.deepEqual(
      listedTools.tools.map((tool) => tool.name),
      ["routes", "spawn_agent", "send", "wait_agent", "interrupt_agent", "list_agents"],
    );

    const routes = await app.client.request("tools/call", {
      name: "routes",
      arguments: {},
    });
    assert.equal(routes.structuredContent.routes[0].provider, "fake_provider");

    const spawned = await spawnAgent(app.client, app.workspace, "approval through mcp");
    assert.equal(spawned.isError, undefined);
    assert.equal(spawned.structuredContent.status, "running");

    const waited = await app.client.request("tools/call", {
      name: "wait_agent",
      arguments: {
        agentIds: [spawned.structuredContent.agentId],
        timeoutMs: 2_000,
      },
    });
    assert.equal(waited.structuredContent.agents[0].status, "completed");
    assert.equal(waited.structuredContent.agents[0].output, "approval:approved");
    assert.equal(app.client.elicitationRequests.length, 1);
    assert.match(
      app.client.elicitationRequests[0].message,
      /run a command outside its sandbox/,
    );
  } finally {
    await app.close();
  }
});

test("an approved workspace is reused for descendants during the MCP connection", async () => {
  const app = await launchServer({
    workspaceRoots: [packageRoot],
    onElicitation: approve,
  });
  try {
    const first = await spawnAgent(app.client, app.workspace);
    assert.equal(first.isError, undefined);
    assert.equal(app.client.elicitationRequests.length, 1);
    assert.match(
      app.client.elicitationRequests[0].message,
      new RegExp((await realpath(app.workspace)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );

    const nested = path.join(app.workspace, "nested");
    await mkdir(nested);
    const second = await spawnAgent(app.client, nested);
    assert.equal(second.isError, undefined);
    assert.equal(app.client.elicitationRequests.length, 1);
  } finally {
    await app.close();
  }
});

test("declining workspace access fails before an App Server starts", async () => {
  const app = await launchServer({
    onElicitation: () => ({ action: "decline", content: null }),
  });
  try {
    const result = await spawnAgent(app.client, app.workspace);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "workspace_approval_declined");
    await assert.rejects(access(app.dataDir), (error) => error?.code === "ENOENT");
  } finally {
    await app.close();
  }
});

test("cancelling workspace approval starts no worker and stores no grant", async () => {
  let releaseApproval;
  let approvalRequested;
  const requested = new Promise((resolve) => {
    approvalRequested = resolve;
  });
  const app = await launchServer({
    onElicitation: () => {
      approvalRequested();
      return new Promise((resolve) => {
        releaseApproval = resolve;
      });
    },
  });
  try {
    const spawned = spawnAgent(app.client, app.workspace);
    const requestId = app.client.lastRequestId;
    await requested;
    app.client.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId },
    });
    releaseApproval(approve());

    const result = await spawned;
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "spawn_cancelled");
    await assert.rejects(access(app.dataDir), (error) => error?.code === "ENOENT");

    app.client.onElicitation = approve;
    const retried = await spawnAgent(app.client, app.workspace);
    assert.equal(retried.isError, undefined);
    assert.equal(app.client.elicitationRequests.length, 2);
  } finally {
    await app.close();
  }
});

test("a client without elicitation must use a preauthorized workspace root", async () => {
  const denied = await launchServer();
  try {
    const result = await spawnAgent(denied.client, denied.workspace);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "workspace_root_required");
    assert.match(result.structuredContent.message, /configure workspaceRoots/);
    await assert.rejects(access(denied.dataDir), (error) => error?.code === "ENOENT");
  } finally {
    await denied.close();
  }

  const allowed = await launchServer({
    workspaceRoots: ({ workspace }) => [workspace],
  });
  try {
    const result = await spawnAgent(allowed.client, allowed.workspace);
    assert.equal(result.isError, undefined);
  } finally {
    await allowed.close();
  }
});

test("workspace approval stays bound to the canonical directory", async () => {
  const linkType = process.platform === "win32" ? "junction" : "dir";
  let link;
  let alternate;
  const app = await launchServer({
    onElicitation: async () => {
      await unlink(link);
      await symlink(alternate, link, linkType);
      return approve();
    },
  });
  try {
    const approved = path.join(app.root, "approved");
    alternate = path.join(app.root, "alternate");
    link = path.join(app.root, "workspace-link");
    await mkdir(approved);
    await mkdir(alternate);
    await symlink(approved, link, linkType);
    const canonical = await realpath(approved);

    const spawned = await spawnAgent(app.client, link, "report cwd");
    assert.equal(spawned.isError, undefined);
    const waited = await app.client.request("tools/call", {
      name: "wait_agent",
      arguments: { agentIds: [spawned.structuredContent.agentId], timeoutMs: 2_000 },
    });
    assert.equal(waited.structuredContent.agents[0].output, `cwd:${canonical}`);
    assert.equal(await realpath(link), await realpath(alternate));
  } finally {
    await app.close();
  }
});

test("read-only spawn_agent needs no workspaceRoots or elicitation", async () => {
  const app = await launchServer();
  try {
    const spawned = await app.client.request("tools/call", {
      name: "spawn_agent",
      arguments: {
        route: "mcp",
        task: "report cwd",
        cwd: app.workspace,
      },
    });
    assert.equal(spawned.isError, undefined);
    assert.equal(app.client.elicitationRequests.length, 0);
    const waited = await app.client.request("tools/call", {
      name: "wait_agent",
      arguments: { agentIds: [spawned.structuredContent.agentId], timeoutMs: 2_000 },
    });
    assert.equal(waited.structuredContent.agents[0].status, "completed");
    assert.equal(
      waited.structuredContent.agents[0].output,
      `cwd:${await realpath(app.workspace)}`,
    );
  } finally {
    await app.close();
  }
});

test("MCP server reloads updated broker.json and credentials.json without restart", async () => {
  const app = await launchServer();
  try {
    const initial = await app.client.request("tools/call", {
      name: "routes",
      arguments: {},
    });
    assert.equal(initial.structuredContent.routes.length, 1);

    const credentialsPath = path.join(app.root, "credentials.json");
    await writeFile(
      credentialsPath,
      JSON.stringify({ SECOND_ROUTE_KEY: "second-secret" }),
      { encoding: "utf8", mode: 0o600 },
    );
    if (process.platform !== "win32") {
      await chmod(credentialsPath, 0o600);
    }

    const currentConfig = JSON.parse(await readFile(app.configPath, "utf8"));
    currentConfig.routes.second = {
      description: "Added live",
      provider: "second_provider",
      model: "second-model",
      baseUrl: "http://127.0.0.1:19092",
      envKey: "SECOND_ROUTE_KEY",
    };
    await writeFile(app.configPath, `${JSON.stringify(currentConfig)}\n`, "utf8");

    const updated = await app.client.request("tools/call", {
      name: "routes",
      arguments: {},
    });
    const second = updated.structuredContent.routes.find((route) => route.id === "second");
    assert.ok(second);
    assert.equal(second.available, true);

    const spawned = await app.client.request("tools/call", {
      name: "spawn_agent",
      arguments: {
        route: "second",
        task: "run after hot reload",
        cwd: app.workspace,
      },
    });
    assert.equal(spawned.isError, undefined);
    assert.equal(spawned.structuredContent.model, "second-model");
  } finally {
    await app.close();
  }
});
