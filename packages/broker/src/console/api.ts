import { stripVTControlCharacters } from "node:util";
import { materializeCredentialEnvironment, routeAccessOptions } from "../config.js";
import { BrokerError } from "../errors.js";
import type { RouteConfig } from "../types.js";
import { draftFor, type RouteStore } from "./routes.js";
import type { Session, SessionReader } from "./sessions.js";
import { openSession } from "./terminal.js";

export interface Credential {
  name: string;
  baseUrl: string;
}

// Only a trusted launcher supplies a writable key store. HTTP never exports its values.
export interface CredentialStore {
  list(): Promise<Credential[]>;
  set(name: string, baseUrl: string, secret: string): Promise<void>;
  remove(name: string): Promise<void>;
  environment?(config: { routes: Record<string, RouteConfig> }): Promise<Record<string, string>>;
}

export interface Options {
  credentials?: CredentialStore;
  language?: "en" | "zh";
  environment?: NodeJS.ProcessEnv;
  reader?: Pick<SessionReader, "list" | "close">;
  openSession?: typeof openSession;
  open?: boolean;
}

type Body = Record<string, unknown>;

const messages = {
  forbidden: ["Access denied. Reopen the launch link.", "访问被拒绝，请重新打开启动链接。"],
  invalid: ["Invalid request.", "请求格式无效。"],
  too_large: ["Request too large.", "请求过大。"],
  not_found: ["Not found.", "未找到资源。"],
  key_host: [
    "The key alias is bound to a different URL or uses different casing.",
    "密钥已绑定其他地址，或名称大小写不一致。",
  ],
  key_bound: ["Unbind this key from routes first.", "请先解除方案与这把密钥的绑定。"],
  alias_invalid: [
    "Use a configured alias or a name ending in _KEY, _TOKEN, _SECRET or _CREDENTIAL.",
    "请使用已配置的名称，或以 _KEY、_TOKEN、_SECRET、_CREDENTIAL 结尾的名称。",
  ],
  key_invalid: [
    "Use an uppercase _KEY or _TOKEN alias, an HTTPS URL and a single-line secret.",
    "请使用以 _KEY 或 _TOKEN 结尾的大写名称、HTTPS 地址和单行密钥值。",
  ],
  key_readonly: ["Manage keys in the launcher.", "请在启动器中管理密钥。"],
  invalid_config: [
    "Check route fields, URL and key alias. Keep at least one route.",
    "请检查方案字段、接口地址和密钥名称，至少保留一条方案。",
  ],
  duplicate_route: ["Route ID already exists.", "方案 ID 已存在。"],
  config_changed: [
    "Configuration changed or is busy. Restart the console.",
    "配置已改变或正在写入，请重新启动控制台。",
  ],
  session_unavailable: [
    "Session unavailable. Refresh the session list and try again.",
    "会话暂时不可用，请刷新会话列表后重试。",
  ],
  runtime_changed: [
    "This session no longer matches its original route. Check the route and runtime config.toml.",
    "会话与原方案不匹配，请检查方案设置和运行目录中的 config.toml。",
  ],
  credential_unavailable: [
    "Cannot load the key for this route. Check the API key binding.",
    "无法读取此方案的密钥，请检查 API 密钥绑定。",
  ],
  workspace_unavailable: [
    "Cannot open the workspace. Check the directory and allowed workspace roots.",
    "无法打开工作目录，请检查目录和允许访问的工作区范围。",
  ],
  terminal_unavailable: [
    "Check Codex, terminal and workspace settings.",
    "请检查 Codex、终端与工作区设置。",
  ],
  failed: [
    "Operation failed. Check local settings and permissions.",
    "操作失败，请检查本地设置与权限。",
  ],
};

export class ApiError extends Error {
  constructor(
    readonly code: keyof typeof messages,
    readonly status = 400,
  ) {
    super(code);
  }
}

// Never send diagnostics from JSON parsing, credentials, child processes or the filesystem.
export function publicError(error: unknown, language: "en" | "zh") {
  let fault = new ApiError("failed", 500);
  if (error instanceof ApiError) fault = error;
  else if (error instanceof BrokerError) {
    switch (error.code) {
      case "config_changed":
      case "duplicate_route":
      case "session_unavailable":
      case "runtime_changed":
      case "credential_unavailable":
      case "terminal_unavailable":
        fault = new ApiError(error.code, 409);
        break;
      case "route_not_found":
      case "access_denied":
      case "invalid_runtime":
        fault = new ApiError("runtime_changed", 409);
        break;
      case "invalid_workspace":
      case "workspace_denied":
      case "workspace_root_required":
      case "workspace_unavailable":
        fault = new ApiError("workspace_unavailable", 409);
        break;
      case "invalid_config":
      case "inline_credential_forbidden":
        fault = new ApiError("invalid_config");
    }
  }
  const { code, status } = fault;
  return { status, body: { code, error: messages[code][language === "zh" ? 1 : 0] } };
}

function fields(value: unknown, allowed: string[]): asserts value is Body {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((name) => !allowed.includes(name))
  )
    throw new ApiError("invalid");
}

const secret =
  /\b(?:sk-|ark-|gh[pousr]_|github_pat_|AIza)[a-z\d_-]{10,}|\bbearer\s+\S+|(?:\b|_)(?:api[ _-]?key|password|token|secret|authorization)["']?\s*[:=]\s*\S|:\/\/[^/\s]+@/i;
const controls = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

function summary(text: string) {
  const first = stripVTControlCharacters(text)
    .split(/[\r\n\u2028\u2029]/, 1)[0]!
    .trim();
  if (secret.test(first) || controls.test(first)) return "[redacted]";
  return first.length > 120 ? first.slice(0, 119) + "…" : first;
}

function metadata(s: Session): Session {
  const { agentId, route, provider, model, access, status, updatedAt, cwd, title } = s;
  return {
    agentId,
    route,
    provider,
    model: summary(model),
    access,
    status,
    updatedAt,
    ...(s.cwdMissing ? { cwdMissing: true } : {}),
    cwd: secret.test(cwd) ? "[redacted]" : cwd,
    title: summary(title),
  };
}

function endpoint(value: unknown, httpsOnly = false) {
  const error = new ApiError(httpsOnly ? "key_invalid" : "invalid_config");
  if (typeof value !== "string" || /[?#@\s\\]/.test(value) || secret.test(value)) throw error;
  const url = URL.parse(value);
  if (!url || (httpsOnly && url.protocol !== "https:")) throw error;
  return url.href.replace(/\/$/, "");
}

function aliases(route: RouteConfig) {
  return [route.envKey, ...Object.values(route.envHttpHeaders)].filter((k): k is string => !!k);
}

function checkBinding(name: string, url: string, routes: RouteConfig[], stored: Credential[]) {
  function check(other: string, baseUrl: string) {
    if (name.toUpperCase() === other.toUpperCase() && (name !== other || url !== baseUrl)) {
      throw new ApiError("key_host", 409);
    }
  }
  for (const key of stored) check(key.name, key.baseUrl);
  for (const route of routes) for (const alias of aliases(route)) check(alias, route.baseUrl);
}

function keyList(routes: RouteConfig[], stored: Credential[], environment: Set<string>) {
  const keys = new Map<string, Credential & { source: string; routes: string[] }>();
  for (const { name, baseUrl } of stored) {
    keys.set(name, { name, baseUrl: endpoint(baseUrl, true), source: "stored", routes: [] });
  }
  for (const route of routes) {
    for (const name of new Set(aliases(route))) {
      const source = environment.has(name) ? "environment" : "missing";
      const key = keys.get(name) ?? {
        name,
        baseUrl: route.baseUrl,
        source,
        routes: [] as string[],
      };
      key.routes.push(route.id);
      keys.set(name, key);
    }
  }
  return [...keys.values()];
}

export function consoleApi(
  store: RouteStore,
  reader: Pick<SessionReader, "list">,
  language: "en" | "zh",
  options: Options,
) {
  const vault = options.credentials;
  const environment = options.environment ?? process.env;
  const env = materializeCredentialEnvironment(environment);
  const declared = new Set(
    Object.keys(JSON.parse(environment.MIXAGENTS_BROKER_CREDENTIALS_JSON || "{}")),
  );
  const available = new Set(Object.keys(env).filter((name) => env[name]));

  async function get(path: string) {
    if (path === "/api/sessions") {
      const { sessions, warnings } = await reader.list();
      return { sessions: sessions.map(metadata), warnings: warnings.map(summary) };
    }
    if (path !== "/api/config") throw new ApiError("not_found", 404);
    const { routes, defaultRoute } = store.config;
    const keys = keyList(routes, (await vault?.list()) ?? [], available);
    // Reject unsafe legacy settings instead of returning or silently rewriting them.
    for (const route of routes) {
      endpoint(route.baseUrl);
      if (Object.values(draftFor(route)).some((v) => secret.test(v)))
        throw new ApiError("invalid_config");
    }
    return { routes, defaultRoute, accessOptions: routeAccessOptions(), keys, writable: !!vault, language };
  }

  async function editRoute(body: unknown, stored: Credential[]) {
    fields(body, ["action", "id", "draft"]);
    const { action, id, draft } = body;
    if (action === "default" || action === "remove") {
      fields(body, ["action", "id"]);
      if (typeof id !== "string") throw new ApiError("invalid");
      return action === "default" ? store.setDefault(id) : store.remove(id);
    }
    if (
      (action !== "copy" && action !== "save") ||
      ((id !== undefined || action === "copy") && typeof id !== "string")
    )
      throw new ApiError("invalid");
    const defaults = draftFor();
    fields(draft, Object.keys(defaults));
    for (const value of Object.values(draft)) {
      if (typeof value !== "string" || controls.test(value) || secret.test(value)) {
        throw new ApiError("invalid_config");
      }
    }
    const edit = { ...defaults, ...draft };
    const name = edit.envKey.trim();
    const url = endpoint(edit.baseUrl.trim());
    const { routes } = store.config;
    if (name) {
      // Preserve custom aliases already configured by the owner. New aliases must
      // not repurpose process controls such as PATH, NODE_OPTIONS or CODEX_HOME.
      const known = declared.has(name) || routes.some((route) => aliases(route).includes(name));
      if (
        /^(PATH|NODE_OPTIONS|CODEX_HOME|MIXAGENTS_.*|LD_.*|DYLD_.*|ComSpec|SystemRoot|HOME|USERPROFILE)$/i.test(
          name,
        ) ||
        (!known && !/^[a-z_][a-z0-9_]*_(key|token|secret|credential)$/i.test(name))
      ) {
        throw new ApiError("alias_invalid");
      }
      checkBinding(name, url, routes, stored);
    }
    await store.save(edit, id, action === "copy");
  }

  async function editKey(body: unknown, stored: Credential[]) {
    fields(body, ["action", "name", "baseUrl", "secret"]);
    if (!vault) throw new ApiError("key_readonly", 403);
    const { name, action, baseUrl, secret: value } = body;
    if (
      typeof name !== "string" ||
      !/^[A-Z][A-Z0-9_]*_(KEY|TOKEN)$/.test(name) ||
      secret.test(name)
    ) {
      throw new ApiError("key_invalid");
    }
    const { routes } = store.config;
    const current = stored.find((key) => key.name === name);
    if (action === "remove") {
      fields(body, ["action", "name"]);
      if (!current) throw new ApiError("not_found", 404);
      if (routes.some((r) => aliases(r).some((alias) => alias.toUpperCase() === name))) {
        throw new ApiError("key_bound", 409);
      }
      return vault.remove(name);
    }
    if (action !== "set" || typeof value !== "string" || !value.trim() || controls.test(value)) {
      throw new ApiError("key_invalid");
    }
    const url = endpoint(baseUrl === undefined ? current?.baseUrl : baseUrl, true);
    checkBinding(name, url, routes, stored);
    await vault.set(name, url, value.trim());
  }

  async function post(path: string, body: unknown) {
    if (path === "/api/open") {
      fields(body, ["agentId"]);
      if (typeof body.agentId !== "string") throw new ApiError("invalid");
      const session = (await reader.list()).sessions.find((s) => s.agentId === body.agentId);
      if (
        !session ||
        !["starting", "running", "completed", "interrupted", "failed"].includes(session.status)
      ) {
        throw new ApiError("session_unavailable", 409);
      }
      await store.assertUnchanged();
      return (options.openSession ?? openSession)(
        store.config,
        session,
        vault,
        options.environment,
      );
    }
    if (path !== "/api/routes" && path !== "/api/keys") throw new ApiError("not_found", 404);
    await store.withLock(async () => {
      const stored = (await vault?.list()) ?? [];
      if (path === "/api/routes") await editRoute(body, stored);
      else await editKey(body, stored);
    });
  }

  return { get, post };
}
