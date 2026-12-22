import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { windowsCredentials } from "../examples/windows/credentials.cjs";

const windows = { skip: process.platform !== "win32" };
const baseUrl = "https://example.invalid/api";
const secret = "dummy-测试-'$&";
const config = { routes: { a: { baseUrl, envKey: "TEST_KEY" } } };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "broker-dpapi-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("DPAPI keeps managed credentials bound to their endpoint", windows, async (t) => {
  const dir = await fixture(t);
  const store = windowsCredentials(dir);
  await store.set("TEST_KEY", baseUrl + "/", secret);
  assert.deepEqual(await store.list(), [{ name: "TEST_KEY", baseUrl }]);
  assert.deepEqual(await store.environment({ routes: {} }), {});
  assert.deepEqual(await store.environment(config), { TEST_KEY: secret });
  const other = { baseUrl: "https://other.invalid/api", envHttpHeaders: { Auth: "TEST_KEY" } };
  await assert.rejects(store.environment({ routes: { ...config.routes, other } }), /mismatch/);
  const lower = { ...other, envKey: "test_key", envHttpHeaders: {} };
  await assert.rejects(store.environment({ routes: { lower } }), /case mismatch/);
  const path = join(dir, (await readdir(dir))[0]);
  const file = await readFile(path, "utf8");
  assert.ok(!file.includes(secret));
  await writeFile(path, file.replace(baseUrl, other.baseUrl));
  await assert.rejects(store.environment({ routes: { other } }), /binding/);
  await store.remove("TEST_KEY");
  assert.deepEqual(await store.list(), []);
});

test("invalid aliases and URLs fail before writing", windows, async (t) => {
  const dir = await fixture(t);
  const store = windowsCredentials(dir);
  for (const name of ["PATH", "test_KEY", "../TEST_KEY", "X_API"]) {
    await assert.rejects(store.set(name, baseUrl, secret), /alias/);
  }
  for (const url of [
    "http://localhost",
    "https://user@example.invalid",
    baseUrl + "?q",
    baseUrl + "#",
  ]) {
    await assert.rejects(store.set("X_TOKEN", url, secret), /HTTPS/);
  }
  assert.deepEqual(await readdir(dir), []);
});
