export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type RouteAccess = "read-only" | "workspace-write" | "inherit";
export type Access = Exclude<RouteAccess, "inherit"> | "danger-full-access";

/** Obtained from the MCP host on this call, never from tool arguments. */
export interface HostPermissions {
  binding: string;
  access: Access;
  workspaceRoots: string[];
}
export type AgentStatus =
  | "starting"
  | "running"
  | "interrupted"
  | "completed"
  | "failed"
  | "not_found";

export type ReasoningEffort =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

export interface RouteConfig {
  id: string;
  description: string;
  provider: string;
  providerName: string;
  model: string;
  contextWindow?: number;
  baseUrl: string;
  envKey?: string;
  envHttpHeaders: Record<string, string>;
  tags: string[];
  maxAccess: RouteAccess;
  reasoningEffort?: ReasoningEffort;
}

export interface BrokerConfig {
  path: string;
  defaultRoute?: string;
  workspaceRoots: string[];
  dataDir: string;
  codexBin: string;
  routes: RouteConfig[];
}

export interface RouteView {
  id: string;
  description: string;
  provider: string;
  model: string;
  contextWindow?: number;
  tags: string[];
  available: boolean;
  missingEnvironment: string[];
  maxAccess: RouteAccess;
  effectiveAccess?: Access;
  permissionError?: string;
  default: boolean;
}

export interface AgentSnapshot {
  agentId: string;
  route: string;
  provider: string;
  model: string;
  status: AgentStatus;
  output?: string;
  error?: string;
  idleMs?: number;
}

export interface WaitResult {
  timedOut: boolean;
  agents: AgentSnapshot[];
}

export interface RuntimeMetadata {
  version: 1;
  runtimeId: string;
  access: Access;
  inherited?: HostPermissions;
  route: RouteConfig;
  createdAt: string;
}

export interface ProcessSpec {
  command: string;
  prefixArgs: string[];
  launcher?: "windows-command-script";
}

export interface ThreadTurn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  items?: unknown[];
  error?: unknown;
  completedAt?: unknown;
}

export interface ThreadRecord {
  id: string;
  modelProvider?: string;
  cwd?: string;
  status?: unknown;
  turns?: ThreadTurn[];
}

export interface PendingInteraction {
  method: string;
  params: Record<string, unknown>;
  access: Access;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}
