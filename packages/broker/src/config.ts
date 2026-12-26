import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { homedir, platform } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BrokerError } from "./errors.js";
import type {
  Access,
  BrokerConfig,
  HostPermissions,
  ReasoningEffort,
  RouteAccess,
  RouteConfig,
  RouteView,
} from "./types.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ACCESS_VALUES = new Set<RouteAccess>(["read-only", "workspace-write", "inherit"]);
const EFFORT_VALUES = new Set<ReasoningEffort>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const FORBIDDEN_ROUTE_KEYS = [
  "apiKey",
  "api_key",
  "token",
  "bearerToken",
  "authorization",
  "httpHeaders",
  "headers",
];
const CREDENTIALS_ENVIRONMENT = "MIXAGENTS_BROKER_CREDENTIALS_JSON";
const CREDENTIALS_FILE_ENVIRONMENT = "MIXAGENTS_BROKER_CREDENTIALS_FILE";
const RESERVED_CREDENTIAL_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "CODEX_HOME",
  "CODEX_MANAGED_PACKAGE_ROOT",
  "NODE_OPTIONS",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);

function validateCredentialEnvName(name: string, label: string): void {
  if (!ENVIRONMENT_NAME.test(name)) {
    throw new BrokerError("invalid_config", `${label} is not an environment-variable name`);
  }
  const upper = name.toUpperCase();
  if (
    RESERVED_CREDENTIAL_NAMES.has(upper) ||
    upper.startsWith("MIXAGENTS_") ||
    upper.startsWith("LD_") ||
    upper.startsWith("DYLD_")
  ) {
    throw new BrokerError(
      "invalid_config",
      `${label} cannot use reserved process environment variable ${name}`,
    );
  }
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BrokerError("invalid_config", `${label} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return stringValue(value, label);
}

function expandHome(input: string): string {
  if (input === "~") {
    return homedir();
  }
  if (input.startsWith(`~${path.sep}`) || input.startsWith("~/")) {
    return path.join(homedir(), input.slice(2));
  }
  return input;
}

export function defaultConfigPath(environment = process.env): string {
  if (environment.MIXAGENTS_BROKER_CONFIG) {
    return path.resolve(expandHome(environment.MIXAGENTS_BROKER_CONFIG));
  }
  if (platform() === "win32") {
    const root = environment.APPDATA ?? path.join(homedir(), "AppData", "Roaming");
    return path.join(root, "MixAgents", "broker.json");
  }
  const root = environment.XDG_CONFIG_HOME ?? path.join(homedir(), ".config");
  return path.join(root, "mixagents", "broker.json");
}

export function defaultDataDir(environment = process.env): string {
  if (environment.MIXAGENTS_BROKER_DATA_DIR) {
    return path.resolve(expandHome(environment.MIXAGENTS_BROKER_DATA_DIR));
  }
  if (platform() === "win32") {
    const root =
      environment.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local");
    return path.join(root, "MixAgents", "Broker");
  }
  const root = environment.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state");
  return path.join(root, "mixagents-broker");
}

function hasEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
): boolean {
  if (environment[name]) {
    return true;
  }
  if (process.platform !== "win32") {
    return false;
  }
  const target = name.toLowerCase();
  return Object.entries(environment).some(
    ([key, value]) => key.toLowerCase() === target && Boolean(value),
  );
}

function parseCredentialMap(
  encoded: string,
  errorCode: string,
  sourceLabel: string,
): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw new BrokerError(errorCode, `${sourceLabel} must contain a JSON object`);
  }
  if (!isRecord(parsed)) {
    throw new BrokerError(errorCode, `${sourceLabel} must be a JSON object`);
  }
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (!ENVIRONMENT_NAME.test(name) || typeof value !== "string" || value === "") {
      throw new BrokerError(
        errorCode,
        `${sourceLabel} entries must map environment-variable names to non-empty strings`,
      );
    }
    result[name] = value;
  }
  return result;
}

export function defaultCredentialsPath(
  configPath: string,
  environment = process.env,
): { path: string; explicit: boolean } {
  const configured = environment[CREDENTIALS_FILE_ENVIRONMENT]?.trim();
  if (configured) {
    return { path: path.resolve(expandHome(configured)), explicit: true };
  }
  return {
    path: path.join(path.dirname(path.resolve(configPath)), "credentials.json"),
    explicit: false,
  };
}

export function materializeCredentialEnvironment(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const result = { ...environment };
  const encoded = environment[CREDENTIALS_ENVIRONMENT];
  if (!encoded) {
    return result;
  }
  const parsed = parseCredentialMap(
    encoded,
    "invalid_credential_environment",
    CREDENTIALS_ENVIRONMENT,
  );
  for (const [name, value] of Object.entries(parsed)) {
    if (!hasEnvironmentValue(result, name)) {
      result[name] = value;
    }
  }
  return result;
}

export async function loadCredentialEnvironment(
  configPath: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const result = materializeCredentialEnvironment(environment);
  const { path: filePath, explicit } = defaultCredentialsPath(configPath, environment);
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      if (!explicit) {
        return result;
      }
      throw new BrokerError(
        "credentials_file_missing",
        `Cannot read Broker credentials file at ${filePath}`,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new BrokerError(
      "invalid_credential_file",
      `Cannot read Broker credentials file at ${filePath}: ${message}`,
    );
  }
  if (!info.isFile()) {
    throw new BrokerError(
      "invalid_credential_file",
      `Broker credentials path ${filePath} must be a regular file`,
    );
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new BrokerError(
      "insecure_credential_file",
      `Broker credentials file ${filePath} must be owner-only; run chmod 600 ${filePath}`,
    );
  }
  let contents: string;
  try {
    contents = await readFile(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BrokerError(
      "invalid_credential_file",
      `Cannot read Broker credentials file at ${filePath}: ${message}`,
    );
  }
  const parsed = parseCredentialMap(
    contents,
    "invalid_credential_file",
    `Broker credentials file ${filePath}`,
  );
  for (const [name, value] of Object.entries(parsed)) {
    if (!hasEnvironmentValue(result, name)) {
      result[name] = value;
    }
  }
  return result;
}

function parseEnvironmentHeaders(
  value: unknown,
  routeId: string,
): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new BrokerError(
      "invalid_config",
      `routes.${routeId}.envHttpHeaders must be an object`,
    );
  }
  const result: Record<string, string> = {};
  for (const [header, environmentName] of Object.entries(value)) {
    const name = stringValue(
      environmentName,
      `routes.${routeId}.envHttpHeaders.${header}`,
    );
    validateCredentialEnvName(name, `routes.${routeId}.envHttpHeaders.${header}`);
    result[header] = name;
  }
  return result;
}

function parseRoute(id: string, value: unknown): RouteConfig {
  if (!IDENTIFIER.test(id)) {
    throw new BrokerError(
      "invalid_config",
      `route id ${JSON.stringify(id)} must match ${IDENTIFIER.source}`,
    );
  }
  if (!isRecord(value)) {
    throw new BrokerError("invalid_config", `routes.${id} must be an object`);
  }
  for (const key of FORBIDDEN_ROUTE_KEYS) {
    if (key in value) {
      throw new BrokerError(
        "inline_credential_forbidden",
        `routes.${id}.${key} is not allowed; reference credential environment variables instead`,
      );
    }
  }

  const provider = stringValue(value.provider, `routes.${id}.provider`);
  if (!IDENTIFIER.test(provider)) {
    throw new BrokerError(
      "invalid_config",
      `routes.${id}.provider must match ${IDENTIFIER.source}`,
    );
  }
  const baseUrl = stringValue(value.baseUrl, `routes.${id}.baseUrl`);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new BrokerError("invalid_config", `routes.${id}.baseUrl is not a valid URL`);
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new BrokerError(
      "inline_credential_forbidden",
      `routes.${id}.baseUrl must not contain credentials`,
    );
  }
  const localHttp =
    parsedUrl.protocol === "http:" &&
    ["localhost", "127.0.0.1", "::1"].includes(parsedUrl.hostname);
  if (parsedUrl.protocol !== "https:" && !localHttp) {
    throw new BrokerError(
      "invalid_config",
      `routes.${id}.baseUrl must use HTTPS, except for a loopback test endpoint`,
    );
  }

  const envKey = optionalString(value.envKey, `routes.${id}.envKey`);
  if (envKey) {
    validateCredentialEnvName(envKey, `routes.${id}.envKey`);
  }

  const tagsValue = value.tags ?? [];
  if (!Array.isArray(tagsValue) || !tagsValue.every((tag) => typeof tag === "string")) {
    throw new BrokerError("invalid_config", `routes.${id}.tags must be strings`);
  }
  const maxAccessValue = value.maxAccess ?? "read-only";
  if (typeof maxAccessValue !== "string" || !ACCESS_VALUES.has(maxAccessValue as RouteAccess)) {
    throw new BrokerError(
      "invalid_config",
      `routes.${id}.maxAccess must be read-only, workspace-write or inherit`,
    );
  }
  const effortValue = value.reasoningEffort;
  if (
    effortValue !== undefined &&
    (typeof effortValue !== "string" || !EFFORT_VALUES.has(effortValue as ReasoningEffort))
  ) {
    throw new BrokerError(
      "invalid_config",
      `routes.${id}.reasoningEffort is unsupported`,
    );
  }
  const contextWindowValue = value.contextWindow;
  if (
    contextWindowValue !== undefined &&
    (!Number.isSafeInteger(contextWindowValue) || (contextWindowValue as number) < 1_024)
  ) {
    throw new BrokerError(
      "invalid_config",
      `routes.${id}.contextWindow must be an integer of at least 1024`,
    );
  }

  const route: RouteConfig = {
    id,
    description: stringValue(value.description, `routes.${id}.description`),
    provider,
    providerName:
      optionalString(value.providerName, `routes.${id}.providerName`) ?? provider,
    model: stringValue(value.model, `routes.${id}.model`),
    baseUrl: parsedUrl.toString().replace(/\/$/, ""),
    envHttpHeaders: parseEnvironmentHeaders(value.envHttpHeaders, id),
    tags: tagsValue.map((tag) => tag.trim()).filter(Boolean),
    maxAccess: maxAccessValue as RouteAccess,
  };
  if (envKey) {
    route.envKey = envKey;
  }
  if (contextWindowValue !== undefined) {
    route.contextWindow = contextWindowValue as number;
  }
  if (effortValue) {
    route.reasoningEffort = effortValue as ReasoningEffort;
  }
  return route;
}

export function parseConfig(
  input: unknown,
  configPath: string,
  environment = process.env,
): BrokerConfig {
  if (!isRecord(input)) {
    throw new BrokerError("invalid_config", "Broker configuration must be an object");
  }
  if (!isRecord(input.routes) || Object.keys(input.routes).length === 0) {
    throw new BrokerError("invalid_config", "Broker configuration needs at least one route");
  }
  const routes = Object.entries(input.routes).map(([id, value]) => parseRoute(id, value));
  const defaultRoute = optionalString(input.defaultRoute, "defaultRoute");
  if (defaultRoute && !routes.some((route) => route.id === defaultRoute)) {
    throw new BrokerError(
      "invalid_config",
      `defaultRoute ${JSON.stringify(defaultRoute)} does not exist`,
    );
  }

  const rootsValue = input.workspaceRoots ?? [];
  if (!Array.isArray(rootsValue) || !rootsValue.every((root) => typeof root === "string")) {
    throw new BrokerError("invalid_config", "workspaceRoots must be an array of paths");
  }
  const dataDirValue =
    optionalString(input.dataDir, "dataDir") ?? defaultDataDir(environment);
  const codexBin =
    optionalString(input.codexBin, "codexBin") ??
    optionalString(environment.MIXAGENTS_BROKER_CODEX_BIN, "MIXAGENTS_BROKER_CODEX_BIN") ??
    "codex";

  const result: BrokerConfig = {
    path: path.resolve(configPath),
    workspaceRoots: rootsValue.map((root) => path.resolve(expandHome(root))),
    dataDir: path.resolve(expandHome(dataDirValue)),
    codexBin: expandHome(codexBin),
    routes,
  };
  if (defaultRoute) {
    result.defaultRoute = defaultRoute;
  }
  return result;
}

export async function loadConfig(
  configPath?: string,
  environment = process.env,
): Promise<BrokerConfig> {
  const resolvedPath = configPath ?? defaultConfigPath(environment);
  let contents: string;
  try {
    contents = await readFile(resolvedPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BrokerError(
      "config_missing",
      `Cannot read Broker configuration at ${resolvedPath}: ${message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BrokerError("invalid_config", `Invalid JSON in ${resolvedPath}: ${message}`);
  }
  return parseConfig(parsed, resolvedPath, environment);
}

export function routeView(
  route: RouteConfig,
  config: BrokerConfig,
  environment = process.env,
): RouteView {
  const environmentNames = [
    ...(route.envKey ? [route.envKey] : []),
    ...Object.values(route.envHttpHeaders),
  ];
  const missingEnvironment = [...new Set(environmentNames)].filter(
    (name) => !environment[name],
  );
  const view: RouteView = {
    id: route.id,
    description: route.description,
    provider: route.provider,
    model: route.model,
    tags: [...route.tags],
    available: missingEnvironment.length === 0,
    missingEnvironment,
    maxAccess: route.maxAccess,
    default: config.defaultRoute === route.id,
  };
  if (route.contextWindow !== undefined) {
    view.contextWindow = route.contextWindow;
  }
  return view;
}

function rootPathFromInput(root: string): string {
  if (root.startsWith("file:")) {
    return fileURLToPath(root);
  }
  return root;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export async function validateWorkspace(
  cwdInput: string,
  configuredRoots: string[],
  clientRoots: string[],
): Promise<string> {
  const cwd = await resolveWorkspace(cwdInput);

  const roots = [...configuredRoots, ...clientRoots.map(rootPathFromInput)];
  const resolvedRoots: string[] = [];
  for (const root of roots) {
    try {
      resolvedRoots.push(await realpath(path.resolve(expandHome(root))));
    } catch {
      // A stale advertised root grants nothing.
    }
  }
  if (resolvedRoots.length === 0) {
    throw new BrokerError(
      "workspace_root_required",
      "No usable workspace root is authorized",
    );
  }
  if (!resolvedRoots.some((root) => isWithin(root, cwd))) {
    throw new BrokerError(
      "workspace_denied",
      `cwd ${cwd} is outside the allowed workspace roots`,
    );
  }
  return cwd;
}

export async function resolveWorkspace(cwdInput: string): Promise<string> {
  if (!path.isAbsolute(cwdInput)) {
    throw new BrokerError("invalid_workspace", "cwd must be an absolute path");
  }
  try {
    const cwd = await realpath(cwdInput);
    const info = await stat(cwd);
    if (!info.isDirectory()) {
      throw new BrokerError("invalid_workspace", `${cwdInput} is not a directory`);
    }
    await access(cwd, constants.R_OK);
    return cwd;
  } catch (error) {
    if (error instanceof BrokerError) {
      throw error;
    }
    throw new BrokerError("invalid_workspace", `Cannot resolve or read cwd ${cwdInput}`);
  }
}

export function requireRoute(config: BrokerConfig, routeId: string): RouteConfig {
  const route = config.routes.find((candidate) => candidate.id === routeId);
  if (!route) {
    throw new BrokerError("route_not_found", `Broker route ${routeId} is not configured`);
  }
  return route;
}

export function requireAccess(route: RouteConfig, requested: unknown, host?: HostPermissions): Access {
  const limit = route.maxAccess === "inherit" ? host?.access : route.maxAccess;
  if (!limit) {
    throw new BrokerError("inheritance_unavailable", "No supported Codex sandbox state on this call");
  }
  if (route.maxAccess === "inherit" && (requested === undefined || requested === "inherit")) {
    return limit;
  }
  const accessValue = requested ?? "read-only";
  if (accessValue !== "read-only" && accessValue !== "workspace-write") {
    throw new BrokerError("invalid_access", "Use read-only, workspace-write or omit access");
  }
  if (accessValue === "workspace-write" && limit === "read-only") {
    throw new BrokerError(
      "access_denied",
      `route ${route.id} is capped at read-only access`,
    );
  }
  return accessValue;
}
