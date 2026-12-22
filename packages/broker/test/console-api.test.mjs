import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consoleOptions, startConsole } from "../plugin/mixagents-broker/dist/console/index.js";
import { BrokerError } from "../plugin/mixagents-broker/dist/errors.js";

const baseUrl = "https://test.invalid/v1";
const draft = {
  id: "example",
  description: "Review",
  provider: "fixture",
  model: "offline",
  envKey: "EXAMPLE_KEY",
  baseUrl,
};

async function setup(
  t,
  { routes = {}, credentials, sessions = [], openSession = assert.fail } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "mixagents-api-"));
  const file = join(root, "broker.json");
  await writeFile(file, JSON.stringify({ routes }));
  const server = await startConsole({
    environment: {
      MIXAGENTS_BROKER_CONFIG: file,
      MIXAGENTS_BROKER_CREDENTIALS_JSON: '{"OTHER_TOKEN":"private-env-value"}',
    },
    language: "zh",
    credentials,
    openSession,
    reader: {
      list: async () => ({ sessions, warnings: [] }),
      close: async () => {},
      read: assert.fail,
    },
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(server.url);
  const authorization = "Bearer " + hash.slice(1);
  async function api(path, data, status = 200) {
    const response = await fetch(origin + "/api/" + path, {
      method: data ? "POST" : "GET",
      headers: { authorization, origin, "content-type": "application/json" },
      body: data && JSON.stringify(data),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    if (status >= 400) assert.ok(result.error);
    else if (data) assert.deepEqual(result, { ok: true });
    return result;
  }
  return { file, origin, hash, authorization, api };
}

test("CLI accepts optional language and opt-out in either order", () => {
  assert.deepEqual(consoleOptions(["--no-open", "--lang", "zh"]), { open: false, language: "zh" });
  assert.deepEqual(consoleOptions(["--lang=en", "--no-open"]), { open: false, language: "en" });
  assert.deepEqual(consoleOptions([]), { open: true });
  assert.throws(() => consoleOptions(["--lang", "fr"]));
  assert.throws(() => consoleOptions(["--host=0.0.0.0"]));
});

test("loopback serves only static assets and never embeds the capability", async (t) => {
  const { origin, hash } = await setup(t);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(hash, /^#[A-Za-z0-9_-]{43}$/);
  for (const asset of ["/", "/app.js", "/style.css"]) {
    const response = await fetch(origin + asset);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.ok(!(await response.text()).includes(hash.slice(1)));
  }
  assert.equal((await fetch(origin + "/index.js")).status, 404);
});

test("require host, capability, same-origin JSON writes and bounded input", async (t) => {
  const { origin, authorization } = await setup(t);
  const url = origin + "/api/config";
  const headers = { origin, authorization, "content-type": "application/json" };
  const hostile = "https://other.invalid";
  const wrongHost = await new Promise((resolve, reject) => {
    httpGet(url, { headers: { ...headers, host: "rebound.invalid" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(wrongHost, 403);
  for (const init of [
    {},
    { headers: { authorization: authorization.slice(1) } },
    { headers: { authorization, origin: hostile } },
    { method: "POST", headers: { authorization } },
    { method: "POST", headers: { ...headers, origin: hostile } },
    { method: "OPTIONS", headers: { origin: hostile } },
  ]) {
    const res = await fetch(url, init);
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  const method = "POST";
  const malformed = await fetch(url, { method, headers, body: "private-input" });
  assert.equal(malformed.status, 400);
  assert.doesNotMatch(await malformed.text(), /private-input/);
  assert.equal((await fetch(url, { method, headers, body: "x".repeat(65537) })).status, 413);
  assert.equal(
    (await fetch(url, { method, headers: { origin, authorization }, body: "{}" })).status,
    415,
  );
});

test("resume errors distinguish stale listings, routes, credentials and workspaces", async (t) => {
  const agentId = "broker:example:thread";
  let failure;
  const { api } = await setup(t, {
    sessions: [{ agentId, status: "running" }],
    openSession: async () => { throw new BrokerError(failure, "private detail"); },
  });
  for (const [error, code] of [
    ["session_unavailable", "session_unavailable"],
    ["runtime_changed", "runtime_changed"],
    ["route_not_found", "runtime_changed"],
    ["credential_unavailable", "credential_unavailable"],
    ["workspace_denied", "workspace_unavailable"],
  ]) {
    failure = error;
    const result = await api("open", { agentId }, 409);
    assert.equal(result.code, code);
    assert.doesNotMatch(result.error, /private detail/);
  }
});

test("only status metadata is served and opening rechecks the exact session", async (t) => {
  const agentId = "broker:example:thread";
  const row = {
    agentId,
    status: "completed",
    title: "Review\nprivate-detail",
    cwd: "/work",
    route: "example",
    model: "offline",
    provider: "fixture",
    updatedAt: 1,
    access: "read-only",
    turns: ["private-detail"],
    output: "private-detail",
  };
  const sessions = [row];
  const opened = [];
  const { api } = await setup(t, {
    sessions,
    openSession: async (_, session) => opened.push(session),
  });
  const result = await api("sessions");
  assert.equal(result.sessions[0].title, "Review");
  assert.doesNotMatch(JSON.stringify(result), /private-detail/);
  for (const title of [
    "Bearer private",
    "TOKEN=private",
    "sk-privateexample",
    "https://user:private@host",
  ]) {
    row.title = title;
    assert.doesNotMatch(JSON.stringify(await api("sessions")), /private/);
  }
  await api("sessions/" + agentId, undefined, 404);
  await api("open", { agentId, cwd: "external" }, 400);
  await api("open", { agentId: "broker:example:forged" }, 409);
  row.status = "unknown";
  await api("open", { agentId }, 409);
  row.status = "running";
  row.cwdMissing = true;
  assert.equal((await api("sessions")).sessions[0].cwdMissing, true);
  await api("open", { agentId });
  delete row.cwdMissing;
  await api("open", { agentId });
  row.status = "interrupted";
  await api("open", { agentId });
  sessions.pop();
  await api("open", { agentId }, 409);
  assert.deepEqual(opened, [row, row, row]);
});

test("editing and copying preserve every access policy offered by the server", async (t) => {
  const { api } = await setup(t);
  const { accessOptions } = await api("config");
  assert.equal(accessOptions[0], "read-only");
  assert.ok(accessOptions.includes("workspace-write"));
  await api("routes", { action: "save", draft });
  for (const maxAccess of accessOptions) {
    const edit = { ...draft, maxAccess };
    await api("routes", { action: "save", id: draft.id, draft: edit });
    const copy = { ...edit, id: "copy-" + maxAccess };
    await api("routes", { action: "copy", id: draft.id, draft: copy });
    const { routes } = await api("config");
    assert.equal(routes.find((r) => r.id === draft.id).maxAccess, maxAccess);
    assert.equal(routes.find((r) => r.id === copy.id).maxAccess, maxAccess);
  }
});

test("route changes preserve default, aliases, and environment-only mode", async (t) => {
  const { api, file } = await setup(t);
  await api("keys", { action: "remove", name: "EXAMPLE_KEY" }, 403);
  for (const change of [
    { envKey: "PATH" },
    { envKey: "MIXAGENTS_BROKER_CREDENTIALS_JSON" },
    { apiKey: "private" },
    { description: "sk-privateexample" },
    { contextWindow: 2048 },
    { baseUrl: baseUrl + "?token=private" },
    { envKey: ["EXAMPLE_KEY"] },
  ]) {
    await api("routes", { action: "save", draft: { ...draft, ...change } }, 400);
  }
  await api("routes", { action: "save", draft });
  const copy = { ...draft, id: "copy", envKey: "OTHER_TOKEN" };
  await api("routes", { action: "copy", id: draft.id, draft: copy });
  await api("routes", { action: "default", id: copy.id });
  const config = await api("config");
  assert.equal(config.defaultRoute, copy.id);
  assert.equal(config.routes.length, 2);
  assert.equal(config.language, "zh");
  assert.equal(config.writable, false);
  assert.deepEqual(
    config.keys.map((k) => k.source),
    ["missing", "environment"],
  );
  assert.doesNotMatch(JSON.stringify(config), /private/);
  await api("routes", { action: "remove", id: copy.id });
  await api("routes", { action: "remove", id: draft.id }, 400);
  assert.doesNotMatch(await readFile(file, "utf8"), /private/);
});

test("key changes honor URL and header bindings, stale config and secret isolation", async (t) => {
  let record;
  const credentials = {
    list: async () => (record ? [record] : []),
    set: async (name, baseUrl, secret) => {
      record = { name, baseUrl, secret };
    },
    remove: async () => {
      record = undefined;
    },
    environment: assert.fail,
  };
  const name = "HEADER_KEY";
  const routes = { example: { ...draft, envHttpHeaders: { "X-Test": name } } };
  const { api, file } = await setup(t, { routes, credentials });
  const key = { action: "set", name, baseUrl, secret: "private-stored-value" };
  for (const change of [
    { name: "NODE_OPTIONS" },
    { secret: ["value"] },
    { secret: "a\nb" },
    { baseUrl: "http://x" },
  ]) {
    await api("keys", { ...key, ...change }, 400);
  }
  const other = "https://other.invalid/v1";
  await api("keys", { ...key, baseUrl: other }, 409);
  assert.equal(record, undefined);
  await api("keys", key);
  assert.equal(record.secret, key.secret);
  const config = await api("config");
  assert.deepEqual(config.keys[0], { name, baseUrl, source: "stored", routes: ["example"] });
  assert.doesNotMatch(JSON.stringify(config), /private/);
  await api("keys", { action: "set", name, secret: "changed" });
  assert.equal(record.secret, "changed");
  await api("keys", { action: "remove", name }, 409);
  const next = { ...draft, id: "new", envKey: name, baseUrl: other };
  await api("routes", { action: "save", draft: next }, 409);
  await api("routes", { action: "save", draft: { ...next, envKey: name.toLowerCase() } }, 409);
  await api("routes", { action: "save", draft: { ...draft, id: "new" } });
  await api("routes", { action: "remove", id: "example" });
  await api("keys", { action: "remove", name });
  assert.equal(record, undefined);
  await api("keys", key);
  await writeFile(file, JSON.stringify({ routes }));
  assert.equal((await api("keys", { action: "remove", name }, 409)).code, "config_changed");
  assert.equal(record.secret, key.secret);
});

test("credential failures never return provider diagnostics", async (t) => {
  const credentials = {
    list: async () => [],
    set: async (_, __, secret) => {
      throw new Error(secret);
    },
  };
  const { api } = await setup(t, { credentials });
  const error = await api(
    "keys",
    {
      action: "set",
      name: "EXAMPLE_KEY",
      baseUrl,
      secret: "private-stored-value",
    },
    500,
  );
  assert.doesNotMatch(JSON.stringify(error), /private/);
});
