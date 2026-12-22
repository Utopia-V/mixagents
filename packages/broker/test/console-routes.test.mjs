import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { RouteStore, draftFor } from "../plugin/mixagents-broker/dist/console/routes.js";

const draft = {
  ...draftFor(),
  id: "one",
  description: "First",
  provider: "example",
  model: "test",
  baseUrl: "https://example.invalid/v1",
  envKey: "TEST_KEY",
};

async function fixture(t, contents) {
  const dir = await mkdtemp(join(tmpdir(), "broker-routes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "config", "broker.json");
  if (contents !== undefined) {
    await mkdir(dirname(path));
    await writeFile(path, contents);
  }
  return path;
}

test("first save uses safe defaults and writes only editable fields", async (t) => {
  for (const contents of [undefined, "", "{}", '{"routes":{}}']) {
    const path = await fixture(t, contents);
    const store = await RouteStore.open(path, { TEST_KEY: "fixture-secret" });
    assert.deepEqual(store.config.routes, []);
    await store.save({ ...draft, apiKey: "fixture-secret", tags: " a,, b ", contextWindow: "4096" });
    const text = await readFile(path, "utf8");
    assert.ok(!text.includes("fixture-secret"));
    const { routes, defaultRoute } = JSON.parse(text);
    assert.equal(defaultRoute, "one");
    assert.equal(routes.one.maxAccess, "read-only");
    assert.equal(routes.one.contextWindow, 4096);
    assert.deepEqual(routes.one.tags, ["a", "b"]);
    assert.deepEqual((await RouteStore.open(path, {})).config, store.config);
  }
});

test("rename and delete preserve unrelated fields and never redirect header credentials", async (t) => {
  const headers = { "X-Auth": "HEADER_KEY" };
  const route = {
    description: "A",
    provider: "p",
    model: "m",
    baseUrl: draft.baseUrl,
    envHttpHeaders: headers,
    tags: ["a,b"],
    extension: 42,
    contextWindow: 2048,
  };
  const path = await fixture(
    t,
    JSON.stringify({
      routes: { one: route },
      defaultRoute: "one",
      workspaceRoots: ["."],
      extra: true,
    }),
  );
  const store = await RouteStore.open(path, {});
  const edit = draftFor(store.config.routes[0]);
  await assert.rejects(
    store.save({ ...edit, baseUrl: "https://other.invalid" }, "one"),
    /envHttpHeaders/,
  );
  await store.save({ ...edit, id: "two", contextWindow: "", envHttpHeaders: {} }, "one");
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.defaultRoute, "two");
  assert.equal(saved.extra, true);
  assert.deepEqual(saved.workspaceRoots, ["."]);
  assert.deepEqual(saved.routes.two.envHttpHeaders, headers);
  assert.deepEqual(saved.routes.two.tags, ["a,b"]);
  assert.equal(saved.routes.two.extension, 42);
  assert.ok(!("contextWindow" in saved.routes.two));
  assert.ok(!("one" in saved.routes));
  await assert.rejects(store.save({ ...edit, id: "two" }, "two", true), /already exists/);
  await store.save({ ...edit, id: "duplicate" }, "two", true);
  const copy = JSON.parse(await readFile(path, "utf8"));
  assert.equal(copy.defaultRoute, "two");
  assert.deepEqual(copy.routes.duplicate.envHttpHeaders, headers);
  assert.equal(copy.routes.duplicate.extension, 42);
  await store.remove("duplicate");
  await store.save(draft);
  await assert.rejects(store.save(draft), /already exists/);
  await assert.rejects(store.save(draft, "two"), /already exists/);
  await store.setDefault("one");
  assert.equal(store.config.defaultRoute, "one");
  await store.remove("one");
  assert.equal(store.config.defaultRoute, undefined);
  await assert.rejects(store.remove("two"), /at least one route/);
  assert.deepEqual((await RouteStore.open(path, {})).config, store.config);
});

test("invalid inputs never overwrite the file or disclose input in errors", async (t) => {
  for (const text of [
    '{"fixture-secret":',
    '{"routes":[]}',
    '{"routes":{"one":{"apiKey":"fixture-secret"}}}',
  ]) {
    const path = await fixture(t, text);
    await assert.rejects(RouteStore.open(path, {}), {
      code: "invalid_config",
      message: /^(?!.*fixture-secret)/,
    });
    assert.equal(await readFile(path, "utf8"), text);
  }
  const path = await fixture(t, "{}");
  const store = await RouteStore.open(path, {});
  for (const change of [
    { baseUrl: "https://fixture-secret@example.invalid" },
    { baseUrl: draft.baseUrl + "?fixture-secret" },
    { baseUrl: draft.baseUrl + "#fixture-secret" },
    { baseUrl: "http://example.invalid" },
    { envKey: "fixture-secret" },
    { id: "bad id fixture-secret" },
    { contextWindow: "12" },
    { maxAccess: "full" },
  ]) {
    await assert.rejects(store.save({ ...draft, ...change }), /^(?!.*fixture-secret)/);
  }
  assert.equal(await readFile(path, "utf8"), "{}");
  assert.deepEqual(store.config.routes, []);
});

test("stale sessions and competing writes cannot overwrite a file", async (t) => {
  const path = await fixture(t);
  const first = await RouteStore.open(path, {});
  const second = await RouteStore.open(path, {});
  await first.save(draft);
  const original = await readFile(path, "utf8");
  await assert.rejects(second.save({ ...draft, id: "other" }), { code: "config_changed" });
  assert.equal(await readFile(path, "utf8"), original);
  assert.deepEqual(await readdir(dirname(path)), ["broker.json"]);
  await writeFile(path + ".tmp", "busy");
  await assert.rejects(first.save({ ...draft, id: "other" }), { code: "EEXIST" });
  assert.equal(await readFile(path + ".tmp", "utf8"), "busy");
  assert.equal(await readFile(path, "utf8"), original);
  assert.equal(first.config.routes.length, 1);
});
