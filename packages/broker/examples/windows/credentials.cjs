"use strict";

const { spawn } = require("node:child_process");
const { open, readFile, readdir, rename, unlink } = require("node:fs/promises");
const { isAbsolute, join } = require("node:path");

const alias = /^[A-Z][A-Z0-9_]*_(KEY|TOKEN)$/;
const suffix = ".credential.json";

function endpoint(input) {
  let url;
  try {
    url = new URL(input);
  } catch {}
  if (!url || url.protocol !== "https:" || url.username || url.password || /[?#]/.test(input)) {
    throw new Error("Expected an HTTPS endpoint without credentials, query or fragment");
  }
  return url.href.replace(/\/$/, "");
}

// Windows PowerShell's default secure string format uses current-user DPAPI.
// Only the fixed script travels on the command line. Never forward diagnostics.
function protect(input, encrypt) {
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $data = [Console]::In.ReadToEnd()
    ${
      encrypt
        ? `
      $secret = ConvertTo-SecureString -String $data -AsPlainText -Force
      [Console]::Write((ConvertFrom-SecureString $secret))
    `
        : `
      $secret = ConvertTo-SecureString -String $data
      [Console]::Write([Net.NetworkCredential]::new('', $secret).Password)
    `
    }
  `;
  return new Promise((resolve, reject) => {
    const root = process.env.SystemRoot;
    const exe = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      timeout: 12000,
      env: { SystemRoot: root },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const fail = () => reject(new Error("Windows credential operation failed"));
    let output = "";
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
    child.on("close", (code) => (code === 0 && output ? resolve(output) : fail()));
    child.stdin.end(input);
  });
}

function windowsCredentials(directory) {
  if (process.platform !== "win32" || !isAbsolute(directory)) {
    throw new Error("Windows credentials require a private absolute Windows directory");
  }
  function path(name) {
    if (!alias.test(name)) throw new Error("Expected an uppercase _KEY or _TOKEN alias");
    return join(directory, name + suffix);
  }

  async function load(name) {
    const file = await readFile(path(name), "utf8");
    try {
      const { baseUrl, ciphertext } = JSON.parse(file);
      return { baseUrl: endpoint(baseUrl), ciphertext };
    } catch {
      throw new Error("Invalid credential file");
    }
  }

  async function list() {
    const names = [];
    for (const file of await readdir(directory)) {
      if (file.endsWith(suffix)) {
        const name = file.slice(0, -suffix.length);
        if (alias.test(name)) names.push(name);
      }
    }
    return Promise.all(
      names.sort().map(async (name) => ({ name, baseUrl: (await load(name)).baseUrl })),
    );
  }

  async function set(name, url, value) {
    const target = path(name);
    const baseUrl = endpoint(url);
    if (typeof value !== "string" || !value.trim() || /[\0\r\n]/.test(value)) {
      throw new Error("Expected a nonempty single-line credential");
    }
    // Bind the visible metadata to the sealed value to prevent accidental reassignment.
    const ciphertext = await protect(JSON.stringify({ name, baseUrl, value }), true);
    const content = JSON.stringify({ baseUrl, ciphertext });
    const temp = target + ".tmp";
    const file = await open(temp, "wx", 0o600);
    try {
      try {
        await file.writeFile(content);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, target);
    } catch (error) {
      await unlink(temp);
      throw error;
    }
  }

  async function environment(config) {
    const available = new Map((await list()).map((item) => [item.name, item.baseUrl]));
    const result = {};
    for (const route of Object.values(config.routes)) {
      const names = [route.envKey, ...Object.values(route.envHttpHeaders ?? {})];
      for (const key of names) {
        const name = key?.trim();
        if (!name) continue;
        if (available.has(name.toUpperCase()) && name !== name.toUpperCase()) {
          throw new Error("Credential alias case mismatch");
        }
        if (!available.has(name)) continue;
        const baseUrl = available.get(name);
        if (baseUrl !== endpoint(route.baseUrl)) throw new Error("Credential endpoint mismatch");
        if (Object.hasOwn(result, name)) continue;
        const { ciphertext } = await load(name);
        if (typeof ciphertext !== "string" || !/^[a-f0-9]+$/i.test(ciphertext)) {
          throw new Error("Invalid credential file");
        }
        const plain = await protect(ciphertext, false);
        try {
          const sealed = JSON.parse(plain);
          if (sealed.name !== name || sealed.baseUrl !== baseUrl || typeof sealed.value !== "string") {
            throw new Error();
          }
          result[name] = sealed.value;
        } catch {
          throw new Error("Invalid credential binding");
        }
      }
    }
    return result;
  }

  return { list, set, remove: async (name) => unlink(path(name)), environment };
}

module.exports = { windowsCredentials };
