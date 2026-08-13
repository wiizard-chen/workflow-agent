import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REQUIRED_PROJECT_PANES_API_VERSION = 1;
export const PINNED_PI_SUBAGENTS_COMMIT = "fa67ee96ffa480126559fc7ffce3dffdf76bc707";
export const PINNED_PI_SUBAGENTS_SOURCE = `git:github.com/wiizard-chen/pi-subagents@${PINNED_PI_SUBAGENTS_COMMIT}`;

export type PaneApiResult<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; details?: unknown } };
export interface PaneBinding { schemaVersion: 1; kind: "herdr-project-pane"; projectRoot: string; paneId: string; openedAt: string; command: string; herdrVersion?: string; startupMessage?: string }
export interface PaneRuntime { paneId: string; agent?: string; agentStatus: string; cwd?: string; foregroundCwd?: string; focused?: boolean; terminalTitle?: string }
export interface PaneStatusData { apiVersion: 1; projectRoot: string; bindingPath: string; trust: "human-verification-required"; state: "absent" | "open" | "stale"; binding?: PaneBinding; runtime?: PaneRuntime; ownership: "verified" | "unknown" | "mismatch"; safeToClose: boolean; staleReason?: { code: string; message: string } }
export interface ProjectPanesApi {
  PROJECT_PANES_API_VERSION: 1;
  openProjectPane(options: { cwd: string; message?: string; focus?: boolean; signal?: AbortSignal }): Promise<PaneApiResult<{ apiVersion: 1; projectRoot: string; bindingPath: string; trust: "human-verification-required"; disposition: "opened" | "already-open"; binding: PaneBinding; runtime?: PaneRuntime }>>;
  getProjectPaneStatus(options: { cwd: string; signal?: AbortSignal }): Promise<PaneApiResult<PaneStatusData>>;
  closeProjectPane(options: { cwd: string; requireIdle?: boolean; signal?: AbortSignal }): Promise<PaneApiResult<{ apiVersion: 1; projectRoot: string; bindingPath: string; trust: "human-verification-required"; disposition: "closed" | "absent" | "stale-binding-removed"; binding?: PaneBinding; runtime?: PaneRuntime }>>;
  readProjectPaneBinding(projectRoot: string): PaneBinding | undefined;
}

export type PinnedPiSubagentsApiName = "capability-ceiling" | "delegation" | "preflight" | "project-panes";
export type ProjectPaneModuleImporter = (specifier: string) => Promise<unknown>;
export type PinnedHeadResolver = (packageRoot: string) => string | undefined;

function sha256(bytes: Buffer | string): string { return createHash("sha256").update(bytes).digest("hex"); }
function git(packageRoot: string, args: string[], encoding: BufferEncoding | null = "utf8") {
  return spawnSync("/usr/bin/git", ["-C", packageRoot, ...args], { encoding, timeout: 15_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
function gitBlob(packageRoot: string, relative: string): Buffer {
  const shown = git(packageRoot, ["show", `${PINNED_PI_SUBAGENTS_COMMIT}:${relative}`], null);
  if (shown.status !== 0) throw new Error(`cannot read pinned Git blob ${relative}:${Buffer.from(shown.stderr ?? "").toString("utf8")}`);
  return Buffer.from(shown.stdout ?? "");
}
export function pinnedPiSubagentsRoots(sourceProjectRoot: string, agentHome = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), explicitRoot = process.env.WF_PI_SUBAGENTS_ROOT): string[] {
  const roots = [explicitRoot, path.join(sourceProjectRoot, ".pi", "git", "github.com", "wiizard-chen", "pi-subagents"), path.join(agentHome, "git", "github.com", "wiizard-chen", "pi-subagents")].filter((value): value is string => Boolean(value));
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

interface SnapshotEntry { path: string; oid: string; mode: "100644" | "100755"; sha256: string; size: number }
interface SnapshotDependency { path: string; name: string; version: string; integrity: string }
interface PinnedDependencyData { lockBytes: Buffer; lockSha256: string; direct: SnapshotDependency[]; lockPackages: Record<string, { version?: unknown; integrity?: unknown; dev?: unknown; link?: unknown }> }
interface SnapshotManifest { schemaVersion: 2; commit: string; lockSha256: string; closureDigest: string; dependencies: SnapshotDependency[]; files: SnapshotEntry[] }
const snapshotMemo = new Map<string, string>();
const EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA512_INTEGRITY = /^sha512-([A-Za-z0-9+/]+={0,2})$/;
function validGitRoot(packageRoot: string): boolean {
  const result = git(packageRoot, ["rev-parse", "--show-toplevel"]);
  return result.status === 0 && path.resolve(String(result.stdout).trim()) === path.resolve(packageRoot);
}
function snapshotBase(): string {
  const base = path.join(os.tmpdir(), "pi-workflow-pinned-api-v2"); fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(base); const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o077) !== 0) throw new Error(`unsafe pinned snapshot cache:${base}`);
  return fs.realpathSync(base);
}
function listCommit(packageRoot: string): Array<{ path: string; oid: string; mode: "100644" | "100755" }> {
  const type = git(packageRoot, ["cat-file", "-t", PINNED_PI_SUBAGENTS_COMMIT]);
  if (type.status !== 0 || String(type.stdout).trim() !== "commit") throw new Error(`pinned Git object is not an exact commit:${String(type.stderr).trim()}`);
  const resolved = git(packageRoot, ["rev-parse", "--verify", `${PINNED_PI_SUBAGENTS_COMMIT}^{commit}`]);
  if (resolved.status !== 0 || String(resolved.stdout).trim() !== PINNED_PI_SUBAGENTS_COMMIT) throw new Error("pinned Git commit resolution drift");
  const listed = git(packageRoot, ["ls-tree", "-r", "-z", "--full-tree", PINNED_PI_SUBAGENTS_COMMIT], null);
  if (listed.status !== 0) throw new Error(`cannot enumerate pinned Git tree:${Buffer.from(listed.stderr ?? "").toString("utf8")}`);
  return Buffer.from(listed.stdout ?? "").toString("utf8").split("\0").filter(Boolean).map((record) => {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/.exec(record);
    if (!match) throw new Error(`unsafe/non-regular pinned Git tree entry:${record}`);
    const relative = match[3];
    if (path.posix.normalize(relative) !== relative || relative.startsWith("../") || path.isAbsolute(relative) || relative.includes("\0")) throw new Error(`unsafe pinned Git path:${relative}`);
    return { mode: match[1] as "100644" | "100755", oid: match[2], path: relative };
  });
}
function pinnedDependencies(packageRoot: string): PinnedDependencyData {
  const packageBytes = gitBlob(packageRoot, "package.json"); const lockBytes = gitBlob(packageRoot, "package-lock.json");
  const packageJson = JSON.parse(packageBytes.toString("utf8")) as { dependencies?: Record<string, unknown> };
  const lock = JSON.parse(lockBytes.toString("utf8")) as { lockfileVersion?: unknown; packages?: PinnedDependencyData["lockPackages"] };
  if (lock.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== "object") throw new Error("pinned package-lock.json must use lockfileVersion 3 with packages");
  const direct = Object.entries(packageJson.dependencies ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([name, requested]) => {
    if (typeof requested !== "string" || !EXACT_VERSION.test(requested)) throw new Error(`pinned production dependency must use an exact version:${name}=${String(requested)}`);
    const dependencyPath = `node_modules/${name}`; const entry = lock.packages![dependencyPath];
    if (!entry || entry.version !== requested) throw new Error(`pinned lock version mismatch:${name} expected ${requested}, got ${String(entry?.version)}`);
    if (typeof entry.integrity !== "string" || !SHA512_INTEGRITY.test(entry.integrity)) throw new Error(`pinned lock sha512 integrity missing/invalid:${name}`);
    const digest = Buffer.from(SHA512_INTEGRITY.exec(entry.integrity)![1], "base64");
    if (digest.length !== 64) throw new Error(`pinned lock sha512 integrity length invalid:${name}`);
    return { path: dependencyPath, name, version: requested, integrity: entry.integrity };
  });
  return { lockBytes, lockSha256: sha256(lockBytes), direct, lockPackages: lock.packages };
}
function canonicalNpmCache(): string {
  const configured = process.env.WF_PI_SUBAGENTS_NPM_CACHE || path.join(os.homedir(), ".npm");
  let canonical: string;
  try { canonical = fs.realpathSync(path.resolve(configured)); } catch { throw new Error(`offline npm cache unavailable:${configured}. Populate the exact pinned packages, or set WF_PI_SUBAGENTS_NPM_CACHE to a canonical npm cache.`); }
  const stat = fs.lstatSync(canonical); const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || fs.realpathSync(path.resolve(configured)) !== canonical) throw new Error(`unsafe/non-canonical offline npm cache:${configured}`);
  return canonical;
}
function canonicalNpmCli(): string {
  const node = fs.realpathSync(process.execPath); const candidate = path.resolve(path.dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const canonical = fs.realpathSync(candidate); const stat = fs.lstatSync(canonical);
  if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(candidate) !== canonical) throw new Error(`trusted canonical npm CLI unavailable:${candidate}`);
  return canonical;
}
function runOfflineNpmCi(temp: string, expectedLockSha256: string): void {
  const cache = canonicalNpmCache(); const npmCli = canonicalNpmCli(); const home = fs.mkdtempSync(path.join(temp, ".npm-home-"));
  const userConfig = path.join(home, "user.npmrc"); const globalConfig = path.join(home, "global.npmrc"); fs.writeFileSync(userConfig, "", { mode: 0o600 }); fs.writeFileSync(globalConfig, "", { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    HOME: home, TMPDIR: home, PATH: `${path.dirname(fs.realpathSync(process.execPath))}:/usr/bin:/bin`,
    npm_config_cache: cache, npm_config_offline: "true", npm_config_ignore_scripts: "true", npm_config_audit: "false", npm_config_fund: "false",
    npm_config_registry: "http://127.0.0.1:9", npm_config_proxy: "http://127.0.0.1:9", npm_config_https_proxy: "http://127.0.0.1:9",
    npm_config_userconfig: userConfig, npm_config_globalconfig: globalConfig,
  };
  const result = spawnSync(process.execPath, [npmCli, "ci", "--omit=dev", "--ignore-scripts", "--offline", "--audit=false", "--fund=false"], { cwd: temp, env, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  fs.rmSync(home, { recursive: true, force: true });
  if (result.status !== 0) {
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim().slice(-4000);
    throw new Error(`offline npm ci failed for pinned dependency closure (cache ${cache}, status ${String(result.status)}). Populate that cache with the committed lock artifacts or set WF_PI_SUBAGENTS_NPM_CACHE. ${output}`);
  }
  if (sha256(fs.readFileSync(path.join(temp, "package-lock.json"))) !== expectedLockSha256) throw new Error("npm ci mutated the committed package-lock.json");
  fs.rmSync(path.join(temp, "node_modules", ".bin"), { recursive: true, force: true });
}
function addTreeEntries(root: string, relativeRoot: string, files: SnapshotEntry[]): void {
  const visit = (relative: string): void => {
    const file = path.join(root, ...relative.split("/")); const statBefore = fs.lstatSync(file);
    if (statBefore.isSymbolicLink()) throw new Error(`dependency symlink forbidden:${relative}`);
    if (statBefore.isDirectory()) { for (const name of fs.readdirSync(file).sort()) visit(`${relative}/${name}`); return; }
    if (!statBefore.isFile()) throw new Error(`non-regular dependency input:${relative}`);
    const bytes = fs.readFileSync(file); const statAfter = fs.lstatSync(file);
    if (statAfter.dev !== statBefore.dev || statAfter.ino !== statBefore.ino || statAfter.size !== statBefore.size || statAfter.mtimeMs !== statBefore.mtimeMs) throw new Error(`dependency changed while freezing:${relative}`);
    const digest = sha256(bytes); files.push({ path: relative, oid: `npm:${digest}`, mode: statBefore.mode & 0o111 ? "100755" : "100644", sha256: digest, size: bytes.length });
  };
  if (!fs.existsSync(path.join(root, relativeRoot))) throw new Error("offline npm ci did not materialize node_modules");
  visit(relativeRoot);
}
function closureDigest(lockSha256: string, dependencyFiles: SnapshotEntry[]): string {
  return sha256(JSON.stringify({ commit: PINNED_PI_SUBAGENTS_COMMIT, lockSha256, files: dependencyFiles.map(({ path: filePath, mode, sha256: digest, size }) => ({ path: filePath, mode, sha256: digest, size })) }));
}
function materializedDependencies(root: string, pinned: PinnedDependencyData): SnapshotDependency[] {
  const found = new Map<string, SnapshotDependency>();
  const scanNodeModules = (nodeModules: string): void => {
    for (const name of fs.readdirSync(nodeModules).sort()) {
      if (name.startsWith(".")) continue;
      const candidate = path.join(nodeModules, name); const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`unsafe materialized dependency entry:${path.relative(root, candidate)}`);
      if (name.startsWith("@")) { for (const scopedName of fs.readdirSync(candidate).sort()) inspectPackage(path.join(candidate, scopedName), `${name}/${scopedName}`); }
      else inspectPackage(candidate, name);
    }
  };
  const inspectPackage = (directory: string, name: string): void => {
    const relative = path.relative(root, directory).split(path.sep).join("/"); const packageFile = path.join(directory, "package.json");
    const stat = fs.lstatSync(packageFile); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`materialized dependency package.json missing/unsafe:${relative}`);
    const value = JSON.parse(fs.readFileSync(packageFile, "utf8")) as { name?: unknown; version?: unknown };
    const entry = pinned.lockPackages[relative];
    if (!entry || entry.link === true || typeof entry.version !== "string" || value.version !== entry.version) throw new Error(`materialized dependency version mismatch:${relative} expected ${String(entry?.version)}, got ${String(value.version)}`);
    if (typeof entry.integrity !== "string" || !SHA512_INTEGRITY.test(entry.integrity) || Buffer.from(SHA512_INTEGRITY.exec(entry.integrity)![1], "base64").length !== 64) throw new Error(`materialized dependency lock integrity missing/invalid:${relative}`);
    found.set(relative, { path: relative, name: typeof value.name === "string" ? value.name : name, version: entry.version, integrity: entry.integrity });
    const nested = path.join(directory, "node_modules"); if (fs.existsSync(nested)) scanNodeModules(nested);
  };
  scanNodeModules(path.join(root, "node_modules"));
  for (const dependency of pinned.direct) {
    const actual = found.get(dependency.path); if (!actual || actual.version !== dependency.version || actual.integrity !== dependency.integrity) throw new Error(`required production dependency absent/drifted:${dependency.name}`);
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}
function validateInstalledDependencyVersions(root: string, dependencies: SnapshotDependency[]): void {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { dependencies?: Record<string, unknown> };
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8")) as { lockfileVersion?: unknown; packages?: Record<string, { version?: unknown; integrity?: unknown; link?: unknown }> };
  if (lock.lockfileVersion !== 3 || !lock.packages) throw new Error("materialized lock metadata invalid");
  const byPath = new Map(dependencies.map((dependency) => [dependency.path, dependency]));
  for (const [name, requested] of Object.entries(packageJson.dependencies ?? {})) {
    if (typeof requested !== "string" || !EXACT_VERSION.test(requested)) throw new Error(`materialized production dependency is not exact:${name}`);
    const dependency = byPath.get(`node_modules/${name}`); if (!dependency || dependency.version !== requested) throw new Error(`materialized direct dependency mismatch:${name}`);
  }
  for (const dependency of dependencies) {
    if (path.posix.normalize(dependency.path) !== dependency.path || !dependency.path.startsWith("node_modules/") || dependency.path.includes("../")) throw new Error(`unsafe materialized dependency manifest path:${dependency.path}`);
    const file = path.join(root, dependency.path, "package.json"); const value = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: unknown; version?: unknown };
    const entry = lock.packages[dependency.path];
    if (value.name !== dependency.name || value.version !== dependency.version || entry?.link === true || entry?.version !== dependency.version || entry.integrity !== dependency.integrity || !SHA512_INTEGRITY.test(dependency.integrity)) throw new Error(`materialized dependency manifest mismatch:${dependency.path}`);
  }
}
function validateSnapshot(snapshot: string): SnapshotManifest {
  const root = fs.realpathSync(snapshot); if (root !== path.resolve(snapshot)) throw new Error(`non-canonical pinned snapshot:${snapshot}`);
  const rootStat = fs.lstatSync(root); if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o222) !== 0) throw new Error("mutable/unsafe pinned snapshot root");
  const manifestFile = path.join(root, ".pi-workflow-snapshot.json"); const manifestStat = fs.lstatSync(manifestFile);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || (manifestStat.mode & 0o222) !== 0) throw new Error("mutable/unsafe pinned snapshot manifest");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as SnapshotManifest;
  if (manifest.schemaVersion !== 2 || manifest.commit !== PINNED_PI_SUBAGENTS_COMMIT || !/^[0-9a-f]{64}$/.test(manifest.lockSha256) || !/^[0-9a-f]{64}$/.test(manifest.closureDigest) || !Array.isArray(manifest.dependencies) || !Array.isArray(manifest.files)) throw new Error("invalid pinned snapshot manifest");
  if (JSON.stringify([...manifest.dependencies].sort((a, b) => a.path.localeCompare(b.path))) !== JSON.stringify(manifest.dependencies) || new Set(manifest.dependencies.map((entry) => entry.path)).size !== manifest.dependencies.length) throw new Error("invalid pinned snapshot dependency manifest");
  const paths = manifest.files.map((entry) => entry.path); if (new Set(paths).size !== paths.length) throw new Error("duplicate pinned snapshot manifest path");
  const expected = new Set([".pi-workflow-snapshot.json", ...paths]);
  const walk = (dir: string): void => { for (const name of fs.readdirSync(dir)) { const file = path.join(dir, name); const relative = path.relative(root, file).split(path.sep).join("/"); const stat = fs.lstatSync(file); if (stat.isSymbolicLink()) throw new Error(`snapshot symlink forbidden:${relative}`); if (stat.isDirectory()) { if ((stat.mode & 0o222) !== 0) throw new Error(`mutable snapshot directory:${relative}`); walk(file); } else if (!stat.isFile() || !expected.has(relative)) throw new Error(`unexpected snapshot entry:${relative}`); } };
  walk(root);
  for (const entry of manifest.files) {
    if (path.posix.normalize(entry.path) !== entry.path || entry.path.startsWith("../") || path.isAbsolute(entry.path)) throw new Error(`unsafe snapshot manifest path:${entry.path}`);
    const file = path.join(root, entry.path); const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(file) !== file || (stat.mode & 0o222) !== 0 || stat.size !== entry.size || sha256(fs.readFileSync(file)) !== entry.sha256) throw new Error(`pinned snapshot identity drift:${entry.path}`);
  }
  const lockEntry = manifest.files.find((entry) => entry.path === "package-lock.json"); if (!lockEntry || lockEntry.sha256 !== manifest.lockSha256) throw new Error("pinned snapshot lock identity drift");
  const dependencyFiles = manifest.files.filter((entry) => entry.path.startsWith("node_modules/"));
  if (closureDigest(manifest.lockSha256, dependencyFiles) !== manifest.closureDigest) throw new Error("pinned dependency closure digest drift");
  if (path.basename(root) !== `${manifest.commit}-${manifest.lockSha256}-${manifest.closureDigest}`) throw new Error("pinned snapshot cache key drift");
  validateInstalledDependencyVersions(root, manifest.dependencies);
  return manifest;
}
function chmodReadOnly(dir: string): void {
  for (const name of fs.readdirSync(dir)) { const file = path.join(dir, name); const stat = fs.lstatSync(file); if (stat.isDirectory()) { chmodReadOnly(file); fs.chmodSync(file, 0o500); } else fs.chmodSync(file, stat.mode & 0o111 ? 0o500 : 0o400); }
}
function removeMaterialization(dir: string): void {
  if (!fs.existsSync(dir)) return;
  const makeWritable = (entry: string): void => { const stat = fs.lstatSync(entry); if (stat.isDirectory()) { fs.chmodSync(entry, 0o700); for (const name of fs.readdirSync(entry)) makeWritable(path.join(entry, name)); } else if (!stat.isSymbolicLink()) fs.chmodSync(entry, 0o600); };
  try { makeWritable(dir); } catch {} fs.rmSync(dir, { recursive: true, force: true });
}
function publishSnapshot(temp: string, finalPath: string): void {
  const lock = `${finalPath}.publish.lock`; const deadline = Date.now() + 60_000;
  for (;;) {
    let fd: number | undefined; let owned: fs.Stats | undefined; let retry = false;
    try {
      fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      owned = fs.fstatSync(fd); fs.writeFileSync(fd, `${process.pid}\n`); fs.fsyncSync(fd);
      if (fs.existsSync(finalPath)) validateSnapshot(finalPath);
      else { fs.renameSync(temp, finalPath); chmodReadOnly(finalPath); fs.chmodSync(finalPath, 0o500); validateSnapshot(finalPath); }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      retry = true;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      if (owned) {
        try { const current = fs.lstatSync(lock); if (current.dev === owned.dev && current.ino === owned.ino) fs.unlinkSync(lock); } catch {}
      }
    }
    if (retry) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for pinned snapshot publication:${finalPath}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}
function materializePinnedSnapshot(packageRoot: string): string {
  if (!validGitRoot(packageRoot)) throw new Error(`not a Git checkout root:${packageRoot}`);
  const memo = snapshotMemo.get(packageRoot); if (memo) { validateSnapshot(memo); return memo; }
  const base = snapshotBase(); const temp = fs.mkdtempSync(path.join(base, `.materialize-${randomUUID()}-`));
  try {
    const pinned = pinnedDependencies(packageRoot); const files: SnapshotEntry[] = [];
    for (const entry of listCommit(packageRoot)) {
      const bytes = gitBlob(packageRoot, entry.path); const file = path.join(temp, entry.path); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      files.push({ ...entry, sha256: sha256(bytes), size: bytes.length });
    }
    if (sha256(fs.readFileSync(path.join(temp, "package-lock.json"))) !== pinned.lockSha256) throw new Error("materialized committed lock identity drift");
    runOfflineNpmCi(temp, pinned.lockSha256); const dependencies = materializedDependencies(temp, pinned); addTreeEntries(temp, "node_modules", files);
    files.sort((a, b) => a.path.localeCompare(b.path)); const dependencyFiles = files.filter((entry) => entry.path.startsWith("node_modules/"));
    const digest = closureDigest(pinned.lockSha256, dependencyFiles); const manifest: SnapshotManifest = { schemaVersion: 2, commit: PINNED_PI_SUBAGENTS_COMMIT, lockSha256: pinned.lockSha256, closureDigest: digest, dependencies, files };
    fs.writeFileSync(path.join(temp, ".pi-workflow-snapshot.json"), `${JSON.stringify(manifest)}\n`, { flag: "wx", mode: 0o400 });
    const finalPath = path.join(base, `${PINNED_PI_SUBAGENTS_COMMIT}-${pinned.lockSha256}-${digest}`);
    publishSnapshot(temp, finalPath);
    validateSnapshot(finalPath); snapshotMemo.set(packageRoot, finalPath); return finalPath;
  } finally { removeMaterialization(temp); }
}

export function pinnedPiSubagentsRuntimeExtensionPaths(sourceProjectRoot: string, agentHome = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), explicitRoot = process.env.WF_PI_SUBAGENTS_ROOT): string[] {
  const relative = path.join("src", "runs", "shared", "subagent-prompt-runtime.ts");
  for (const root of pinnedPiSubagentsRoots(sourceProjectRoot, agentHome, explicitRoot)) {
    try { const snapshot = materializePinnedSnapshot(root); const file = path.join(snapshot, relative); if (fs.existsSync(file)) return [file]; } catch {}
  }
  return [];
}
export function projectPaneApiCandidates(sourceProjectRoot: string, agentHome?: string, explicitRoot?: string): string[] {
  return pinnedPiSubagentsRoots(sourceProjectRoot, agentHome, explicitRoot).map((root) => pathToFileURL(path.join(root, "src", "api", "project-panes.ts")).href);
}

/** Load a public API only from a read-only snapshot materialized from the pinned Git object. */
export async function loadPinnedPiSubagentsPublicApi(name: PinnedPiSubagentsApiName, options: { sourceProjectRoot?: string; agentHome?: string; explicitRoot?: string; importer?: ProjectPaneModuleImporter; resolveHead?: PinnedHeadResolver } = {}): Promise<unknown> {
  const here = path.dirname(fileURLToPath(import.meta.url)); const sourceProjectRoot = fs.realpathSync(options.sourceProjectRoot ?? path.join(here, "..", ".."));
  const importer = options.importer ?? ((specifier: string) => import(specifier)); const failures: string[] = [];
  for (const packageRoot of pinnedPiSubagentsRoots(sourceProjectRoot, options.agentHome, options.explicitRoot)) {
    try {
      if (options.resolveHead && options.resolveHead(packageRoot) !== PINNED_PI_SUBAGENTS_COMMIT) throw new Error(`expected HEAD ${PINNED_PI_SUBAGENTS_COMMIT}`);
      const snapshot = materializePinnedSnapshot(packageRoot); const file = path.join(snapshot, "src", "api", `${name}.ts`); if (!fs.existsSync(file)) throw new Error(`missing public API:${file}`);
      const before = validateSnapshot(snapshot); const value = await importer(`${pathToFileURL(file).href}?snapshot=${PINNED_PI_SUBAGENTS_COMMIT}`); const after = validateSnapshot(snapshot);
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("pinned snapshot manifest drifted during import");
      return value;
    } catch (error) { failures.push(`${packageRoot}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  throw new Error(`无法加载 exact pi-subagents public API '${name}'. 要求 ${PINNED_PI_SUBAGENTS_SOURCE}. ` + (failures.length && failures.some((item) => !/ENOENT|not a git repository|not a Git checkout root|cannot change to/i.test(item)) ? `尝试结果: ${failures.join(" | ")}` : "未找到匹配的 Git checkout。请重新运行 scripts/setup.sh。"));
}

function asProjectPanesApi(value: unknown, source = PINNED_PI_SUBAGENTS_SOURCE): ProjectPanesApi {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`pi-subagents project-panes module is not an object (${source})`);
  const api = value as Record<string, unknown>; if (api.PROJECT_PANES_API_VERSION !== REQUIRED_PROJECT_PANES_API_VERSION) throw new Error(`pi-subagents project-panes API version mismatch: expected ${REQUIRED_PROJECT_PANES_API_VERSION}, got ${String(api.PROJECT_PANES_API_VERSION)} (${source})`);
  for (const name of ["openProjectPane", "getProjectPaneStatus", "closeProjectPane", "readProjectPaneBinding"] as const) if (typeof api[name] !== "function") throw new Error(`pi-subagents project-panes API missing ${name}() (${source})`);
  return value as ProjectPanesApi;
}
export interface DelegationPublicApi {
  SUBAGENT_DELEGATION_REQUEST_EVENT: string; SUBAGENT_DELEGATION_STARTED_EVENT: string; SUBAGENT_DELEGATION_UPDATE_EVENT: string;
  SUBAGENT_DELEGATION_RESPONSE_EVENT: string; SUBAGENT_DELEGATION_CANCEL_EVENT: string;
  resolveSubagentLaunchContract?: (input: Record<string, unknown>) => Promise<any>;
  resolveCurrentSubagentCapabilityCeiling?: (sessionId?: string) => any;
  createResolvedSubagentDelegationBridge?: (request: unknown, contract: unknown, input: Record<string, unknown>) => { read(request: unknown): unknown };
}
function asDelegationApi(value: unknown, source = PINNED_PI_SUBAGENTS_SOURCE): DelegationPublicApi {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`pi-subagents delegation module is not an object (${source})`);
  const api = value as Record<string, unknown>; const expected = { SUBAGENT_DELEGATION_REQUEST_EVENT: "prompt-template:subagent:request", SUBAGENT_DELEGATION_STARTED_EVENT: "prompt-template:subagent:started", SUBAGENT_DELEGATION_UPDATE_EVENT: "prompt-template:subagent:update", SUBAGENT_DELEGATION_RESPONSE_EVENT: "prompt-template:subagent:response", SUBAGENT_DELEGATION_CANCEL_EVENT: "prompt-template:subagent:cancel" } as const;
  for (const [name, event] of Object.entries(expected)) if (api[name] !== event) throw new Error(`pi-subagents delegation API mismatch:${name}=${String(api[name])} (${source})`);
  return value as DelegationPublicApi;
}
export async function loadDelegationApi(options: { sourceProjectRoot?: string; agentHome?: string; explicitRoot?: string; importer?: ProjectPaneModuleImporter; resolveHead?: PinnedHeadResolver } = {}): Promise<DelegationPublicApi> {
  const [delegation, preflight, capability] = await Promise.all([
    loadPinnedPiSubagentsPublicApi("delegation", options),
    loadPinnedPiSubagentsPublicApi("preflight", options),
    loadPinnedPiSubagentsPublicApi("capability-ceiling", options),
  ]);
  const delegationApi = asDelegationApi(delegation) as DelegationPublicApi;
  const preflightApi = preflight as Record<string, unknown>;
  const capabilityApi = capability as Record<string, unknown>;
  if (typeof preflightApi.resolveSubagentLaunchContract !== "function" || typeof preflightApi.createResolvedSubagentDelegationBridge !== "function"
    || typeof capabilityApi.resolveCurrentSubagentCapabilityCeiling !== "function") throw new Error(`pi-subagents delegation launch-proof APIs missing (${PINNED_PI_SUBAGENTS_SOURCE})`);
  return {
    ...delegationApi,
    resolveSubagentLaunchContract: preflightApi.resolveSubagentLaunchContract as DelegationPublicApi["resolveSubagentLaunchContract"],
    createResolvedSubagentDelegationBridge: preflightApi.createResolvedSubagentDelegationBridge as DelegationPublicApi["createResolvedSubagentDelegationBridge"],
    resolveCurrentSubagentCapabilityCeiling: capabilityApi.resolveCurrentSubagentCapabilityCeiling as DelegationPublicApi["resolveCurrentSubagentCapabilityCeiling"],
  };
}
export async function loadProjectPanesApi(options: { sourceProjectRoot?: string; agentHome?: string; explicitRoot?: string; importer?: ProjectPaneModuleImporter; resolveHead?: PinnedHeadResolver } = {}): Promise<ProjectPanesApi> { return asProjectPanesApi(await loadPinnedPiSubagentsPublicApi("project-panes", options)); }
