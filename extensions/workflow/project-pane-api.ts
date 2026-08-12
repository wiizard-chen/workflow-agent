import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REQUIRED_PROJECT_PANES_API_VERSION = 1;
export const PINNED_PI_SUBAGENTS_COMMIT = "70a141cb32279659c2ea2682f6f0063b085cfa2d";
export const PINNED_PI_SUBAGENTS_SOURCE = `git:github.com/wiizard-chen/pi-subagents@${PINNED_PI_SUBAGENTS_COMMIT}`;

export type PaneApiResult<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; details?: unknown } };

export interface PaneBinding {
  schemaVersion: 1;
  kind: "herdr-project-pane";
  projectRoot: string;
  paneId: string;
  openedAt: string;
  command: string;
  herdrVersion?: string;
  startupMessage?: string;
}

export interface PaneRuntime {
  paneId: string;
  agent?: string;
  agentStatus: string;
  cwd?: string;
  foregroundCwd?: string;
  focused?: boolean;
  terminalTitle?: string;
}

export interface PaneStatusData {
  apiVersion: 1;
  projectRoot: string;
  bindingPath: string;
  trust: "human-verification-required";
  state: "absent" | "open" | "stale";
  binding?: PaneBinding;
  runtime?: PaneRuntime;
  ownership: "verified" | "unknown" | "mismatch";
  safeToClose: boolean;
  staleReason?: { code: string; message: string };
}

export interface ProjectPanesApi {
  PROJECT_PANES_API_VERSION: 1;
  openProjectPane(options: { cwd: string; message?: string; focus?: boolean; signal?: AbortSignal }): Promise<PaneApiResult<{
    apiVersion: 1;
    projectRoot: string;
    bindingPath: string;
    trust: "human-verification-required";
    disposition: "opened" | "already-open";
    binding: PaneBinding;
    runtime?: PaneRuntime;
  }>>;
  getProjectPaneStatus(options: { cwd: string; signal?: AbortSignal }): Promise<PaneApiResult<PaneStatusData>>;
  closeProjectPane(options: { cwd: string; requireIdle?: boolean; signal?: AbortSignal }): Promise<PaneApiResult<{
    apiVersion: 1;
    projectRoot: string;
    bindingPath: string;
    trust: "human-verification-required";
    disposition: "closed" | "absent" | "stale-binding-removed";
    binding?: PaneBinding;
    runtime?: PaneRuntime;
  }>>;
  readProjectPaneBinding(projectRoot: string): PaneBinding | undefined;
}

export type PinnedPiSubagentsApiName = "capability-ceiling" | "delegation" | "preflight" | "project-panes";
export type ProjectPaneModuleImporter = (specifier: string) => Promise<unknown>;
export type PinnedHeadResolver = (packageRoot: string) => string | undefined;

function defaultPinnedHead(packageRoot: string): string | undefined {
  const result = spawnSync("git", ["-C", packageRoot, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 5_000 });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export function pinnedPiSubagentsRoots(
  sourceProjectRoot: string,
  agentHome = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"),
  explicitRoot = process.env.WF_PI_SUBAGENTS_ROOT,
): string[] {
  const roots = [
    explicitRoot,
    path.join(sourceProjectRoot, ".pi", "git", "github.com", "wiizard-chen", "pi-subagents"),
    path.join(agentHome, "git", "github.com", "wiizard-chen", "pi-subagents"),
  ].filter((value): value is string => Boolean(value));
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

function pinnedTrackedFileIsExact(packageRoot: string, relative: string): boolean {
  const result = spawnSync("git", ["-C", packageRoot, "diff", "--quiet", PINNED_PI_SUBAGENTS_COMMIT, "--", relative], {
    encoding: "utf8",
    timeout: 5_000,
  });
  return result.status === 0;
}

export function pinnedPiSubagentsRuntimeExtensionPaths(
  sourceProjectRoot: string,
  agentHome = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"),
  explicitRoot = process.env.WF_PI_SUBAGENTS_ROOT,
): string[] {
  const relative = path.join("src", "runs", "shared", "subagent-prompt-runtime.ts");
  for (const root of pinnedPiSubagentsRoots(sourceProjectRoot, agentHome, explicitRoot)) {
    const file = path.join(root, relative);
    if (defaultPinnedHead(root) !== PINNED_PI_SUBAGENTS_COMMIT || !fs.existsSync(file)) continue;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(file) !== path.resolve(file)) continue;
    if (!pinnedTrackedFileIsExact(root, relative)) continue;
    return [file];
  }
  return [];
}

export function projectPaneApiCandidates(
  sourceProjectRoot: string,
  agentHome?: string,
  explicitRoot?: string,
): string[] {
  return pinnedPiSubagentsRoots(sourceProjectRoot, agentHome, explicitRoot)
    .map((root) => pathToFileURL(path.join(root, "src", "api", "project-panes.ts")).href);
}

/** Load one public API only from the exact approved Git checkout. */
export async function loadPinnedPiSubagentsPublicApi(
  name: PinnedPiSubagentsApiName,
  options: {
    sourceProjectRoot?: string;
    agentHome?: string;
    explicitRoot?: string;
    importer?: ProjectPaneModuleImporter;
    resolveHead?: PinnedHeadResolver;
  } = {},
): Promise<unknown> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sourceProjectRoot = fs.realpathSync(options.sourceProjectRoot ?? path.join(here, "..", ".."));
  const importer = options.importer ?? ((specifier: string) => import(specifier));
  const resolveHead = options.resolveHead ?? defaultPinnedHead;
  const failures: string[] = [];
  for (const packageRoot of pinnedPiSubagentsRoots(sourceProjectRoot, options.agentHome, options.explicitRoot)) {
    const file = path.join(packageRoot, "src", "api", `${name}.ts`);
    if (!fs.existsSync(file)) continue;
    const head = resolveHead(packageRoot);
    if (head !== PINNED_PI_SUBAGENTS_COMMIT) {
      failures.push(`${packageRoot}: expected HEAD ${PINNED_PI_SUBAGENTS_COMMIT}, got ${head || "unavailable"}`);
      continue;
    }
    try {
      return await importer(pathToFileURL(file).href);
    } catch (error) {
      failures.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(
    `无法加载 exact pi-subagents public API '${name}'. 要求 ${PINNED_PI_SUBAGENTS_SOURCE}. ` +
    (failures.length ? `尝试结果: ${failures.join(" | ")}` : "未找到匹配的 Git checkout。请重新运行 scripts/setup.sh。"),
  );
}

function asProjectPanesApi(value: unknown, source = PINNED_PI_SUBAGENTS_SOURCE): ProjectPanesApi {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`pi-subagents project-panes module is not an object (${source})`);
  }
  const api = value as Record<string, unknown>;
  if (api.PROJECT_PANES_API_VERSION !== REQUIRED_PROJECT_PANES_API_VERSION) {
    throw new Error(`pi-subagents project-panes API version mismatch: expected ${REQUIRED_PROJECT_PANES_API_VERSION}, got ${String(api.PROJECT_PANES_API_VERSION)} (${source})`);
  }
  for (const name of ["openProjectPane", "getProjectPaneStatus", "closeProjectPane", "readProjectPaneBinding"] as const) {
    if (typeof api[name] !== "function") throw new Error(`pi-subagents project-panes API missing ${name}() (${source})`);
  }
  return value as ProjectPanesApi;
}

export interface DelegationPublicApi {
  SUBAGENT_DELEGATION_REQUEST_EVENT: string;
  SUBAGENT_DELEGATION_STARTED_EVENT: string;
  SUBAGENT_DELEGATION_UPDATE_EVENT: string;
  SUBAGENT_DELEGATION_RESPONSE_EVENT: string;
  SUBAGENT_DELEGATION_CANCEL_EVENT: string;
}

function asDelegationApi(value: unknown, source = PINNED_PI_SUBAGENTS_SOURCE): DelegationPublicApi {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`pi-subagents delegation module is not an object (${source})`);
  }
  const api = value as Record<string, unknown>;
  const expected = {
    SUBAGENT_DELEGATION_REQUEST_EVENT: "prompt-template:subagent:request",
    SUBAGENT_DELEGATION_STARTED_EVENT: "prompt-template:subagent:started",
    SUBAGENT_DELEGATION_UPDATE_EVENT: "prompt-template:subagent:update",
    SUBAGENT_DELEGATION_RESPONSE_EVENT: "prompt-template:subagent:response",
    SUBAGENT_DELEGATION_CANCEL_EVENT: "prompt-template:subagent:cancel",
  } as const;
  for (const [name, event] of Object.entries(expected)) {
    if (api[name] !== event) throw new Error(`pi-subagents delegation API mismatch:${name}=${String(api[name])} (${source})`);
  }
  return value as DelegationPublicApi;
}

export async function loadDelegationApi(options: {
  sourceProjectRoot?: string;
  agentHome?: string;
  explicitRoot?: string;
  importer?: ProjectPaneModuleImporter;
  resolveHead?: PinnedHeadResolver;
} = {}): Promise<DelegationPublicApi> {
  return asDelegationApi(await loadPinnedPiSubagentsPublicApi("delegation", options));
}

export async function loadProjectPanesApi(options: {
  sourceProjectRoot?: string;
  agentHome?: string;
  explicitRoot?: string;
  importer?: ProjectPaneModuleImporter;
  resolveHead?: PinnedHeadResolver;
} = {}): Promise<ProjectPanesApi> {
  return asProjectPanesApi(await loadPinnedPiSubagentsPublicApi("project-panes", options));
}
