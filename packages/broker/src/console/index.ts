import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defaultConfigPath } from "../config.js";
import { ApiError, consoleApi, publicError, type Options } from "./api.js";
import { RouteStore } from "./routes.js";
import { SessionReader } from "./sessions.js";

export type { Credential, CredentialStore, Options } from "./api.js";

const files = new Map([
  ["/", ["index.html", "text/html"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]],
]);
const maxBytes = 64 * 1024;

async function jsonBody(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new ApiError("invalid", 415);
  }
  if (Number(req.headers["content-length"]) > maxBytes) throw new ApiError("too_large", 413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw new ApiError("too_large", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new ApiError("invalid");
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function locale(options: Options) {
  return (
    options.language ??
    (Intl.DateTimeFormat().resolvedOptions().locale.startsWith("zh") ? "zh" : "en")
  );
}

// No URL or cookie ever authenticates a request. The launch fragment stays
// in the browser, which sends the capability explicitly on API requests.
export async function startConsole(options: Options = {}) {
  const environment = options.environment ?? process.env;
  const store = await RouteStore.open(defaultConfigPath(environment), environment);
  const reader = options.reader ?? new SessionReader(store.config, { environment });
  const language = locale(options);
  const api = consoleApi(store, reader, language, options);
  const token = randomBytes(32).toString("base64url");
  const bearer = Buffer.from("Bearer " + token);
  let host: string;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'none'",
      ].join("; "),
    );
    const path = req.url ?? "";
    const { origin } = req.headers;
    if (
      req.headers.host !== host ||
      ((origin !== undefined || req.method !== "GET") && origin !== "http://" + host)
    ) {
      throw new ApiError("forbidden", 403);
    }
    const asset = files.get(path);
    if (asset && req.method === "GET") {
      const data = await readFile(new URL("./web/" + asset[0], import.meta.url));
      res.writeHead(200, { "Content-Type": asset[1] + "; charset=utf-8" });
      res.end(data);
      return;
    }
    if (!path.startsWith("/api/")) throw new ApiError("not_found", 404);
    const actual = Buffer.from(req.headers.authorization ?? "");
    if (actual.length !== bearer.length || !timingSafeEqual(actual, bearer)) {
      throw new ApiError("forbidden", 403);
    }
    if (req.method === "GET") return json(res, 200, await api.get(path));
    if (req.method !== "POST") throw new ApiError("invalid", 405);
    await api.post(path, await jsonBody(req));
    json(res, 200, { ok: true });
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    handle(req, res).catch((error) => {
      const { status, body } = publicError(error, language);
      if (!req.complete) res.setHeader("Connection", "close");
      json(res, status, body);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address");
  host = "127.0.0.1:" + address.port;

  return {
    url: "http://" + host + "/#" + token,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await reader.close();
    },
  };
}

// Launch with a generated loopback URL only. Do not pass provider keys to browsers.
function launch(url: string) {
  const win = process.platform === "win32";
  const command = win
    ? join(process.env.SystemRoot!, "System32", "rundll32.exe")
    : process.platform === "darwin"
      ? "/usr/bin/open"
      : "xdg-open";
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    "SystemRoot",
    "LOCALAPPDATA",
    "APPDATA",
    "USERPROFILE",
    "TEMP",
    "TMP",
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "XAUTHORITY",
    "XDG_CURRENT_DESKTOP",
  ])
    env[name] = process.env[name];
  const child = spawn(command, win ? ["url.dll,FileProtocolHandler", url] : [url], {
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  child.once("error", () => console.log(url));
  child.once("exit", (code) => {
    if (code) console.log(url);
  });
  child.unref();
}

export function consoleOptions(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { lang: { type: "string" }, "no-open": { type: "boolean" } },
  });
  const language = values.lang;
  if (language !== undefined && language !== "en" && language !== "zh")
    throw new Error("Invalid language");
  const options: Options = { open: !values["no-open"] };
  if (language) options.language = language;
  return options;
}

export async function runConsole(options: Options = {}): Promise<void> {
  const dashboard = await startConsole(options);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let stop!: () => void;
  const done = new Promise<void>((resolve) => {
    stop = resolve;
  });
  try {
    for (const sig of signals) process.once(sig, stop);
    console.log(
      locale(options) === "zh"
        ? "MixAgents 已启动，按 Ctrl+C 停止。"
        : "MixAgents is running. Press Ctrl+C to stop.",
    );
    if (options.open === false) console.log(dashboard.url);
    else launch(dashboard.url);
    await done;
  } finally {
    for (const sig of signals) process.off(sig, stop);
    await dashboard.close();
  }
}
