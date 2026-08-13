import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type VerifyArgv = readonly [string, ...string[]];
export interface ExecutableIdentity { path: string; sha256: string; dev: number; ino: number; size: number }
export interface RepositoryInputIdentity extends ExecutableIdentity {
  repositoryPath: string;
  gitBlobOid: string;
  gitMode: "100644" | "100755";
}
export interface ResolvedVerifyCommand {
  requestedCommand: "node";
  executable: ExecutableIdentity;
  sandbox: ExecutableIdentity;
  targets: RepositoryInputIdentity[];
  argv: string[];
}
export interface VerifyPlan {
  schemaVersion: 2;
  cwd: string;
  reviewedHead: string;
  canonicalCommand: string;
  commands: ResolvedVerifyCommand[];
  inventory: RepositoryInputIdentity[];
  inventoryDigest: string;
  digest: string;
}
export interface VerifyExecutionEnvironment {
  path: string;
  home: string;
  tmp: string;
  npmCache: string;
  registry: string;
  keys: string[];
  sandbox: "macos-deny-default";
  sandboxProfileSha256: string;
}
export interface VerifyTerminationObservation {
  pid: number | null;
  pgid: number | null;
  descendantPids: number[];
  descendantPgids: number[];
  signals: Array<{ signal: "SIGTERM" | "SIGKILL"; targetPgid: number | null; attempted: boolean; delivered: boolean; error?: string }>;
  groupGone: boolean;
  timedOut: boolean;
}
export interface VerifyExecutionResult {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
  error?: string;
  plan: VerifyPlan;
  identityBefore: VerifyPlan;
  identityAfter: VerifyPlan;
  environment: VerifyExecutionEnvironment;
  termination: VerifyTerminationObservation;
  cleanupErrors: string[];
}

const TEST_FILE = /(?:^|\/)[A-Za-z0-9_@.+,:/-]+\.(?:test|spec)\.(?:[cm]?js|[cm]?ts)$/;
const MODULE_FILE = /\.(?:[cm]?js|[cm]?ts|json)$/;
const FOCUS_OR_STATIC_SKIP = /(?:\b(?:test|it|describe)\s*\.\s*(?:only|skip)\s*\(|\b(?:test|it|describe)\s*\([^\n]{0,200}\{\s*skip\s*:\s*true)/;
const STATIC_IMPORT = /\b(?:import\s+(?:type\s+)?(?:[^"'\n;]+?\s+from\s+)?|export\s+(?:type\s+)?[^"'\n;]+?\s+from\s+)["']([^"']+)["']/g;
const STATIC_REQUIRE = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
const READ_ONLY_BUILTINS = new Set(["assert", "assert/strict", "buffer", "crypto", "events", "path", "querystring", "stream", "string_decoder", "test", "url", "util"]);
const DANGEROUS_SOURCE: Array<[RegExp, string]> = [
  [/\b(?:node:)?(?:child_process|cluster|worker_threads|fs(?:\/promises)?|vm|module)(?:["'\/\s]|$)/, "dangerous Node API"],
  [/\bprocess\s*(?:\.\s*(?:kill|binding|dlopen)|\[)/, "dangerous process API"],
  [/\b(?:eval|Function)\s*\(/, "dynamic evaluation"],
  [/\bimport\s*\(/, "dynamic import"],
  [/\bimport\s*\.\s*meta\b|\bcreateRequire\b|\brequire\s*\.\s*resolve\b/, "dynamic module resolution"],
  [/\.node(?:["'\s]|$)|\b(?:ffi|dlopen)\b/i, "native/FFI loading"],
];

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function sha256(bytes: Buffer | string): string { return createHash("sha256").update(bytes).digest("hex"); }
function safeTestPath(arg: string): boolean {
  if (!arg || arg.length > 4096 || arg.includes("\0") || arg.includes("\\") || path.isAbsolute(arg) || arg.startsWith("-") || !TEST_FILE.test(arg)) return false;
  const normalized = path.posix.normalize(arg);
  return normalized === arg && !normalized.startsWith("../") && !normalized.startsWith(".git/") && !normalized.startsWith(".beads/")
    && !normalized.startsWith(".workflow/") && !normalized.startsWith(".pi-subagents/") && !normalized.includes("//");
}
function tokens(segment: string): string[] {
  if (!segment || segment !== segment.trim() || /[\r\n\0'"`$\\|;<>()[\]{}*?!~]/.test(segment)) throw new Error("verify command contains unsupported shell/quoting/glob syntax");
  const argv = segment.split(/\s+/);
  if (argv.some((arg) => !arg || arg.includes("="))) throw new Error("verify command contains env assignment or ambiguous token");
  return argv;
}

/** E41 deliberately certifies no package-manager scripts. V1 runVerify shell behavior is separate and unchanged. */
export function parseVerifyCommand(command: string): VerifyArgv[] {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 1000 || /&&|\|\||(?<!&)&(?!&)/.test(trimmed)) throw new Error("verify command grammar is invalid; E41 accepts one direct gate only");
  const argv = tokens(trimmed);
  if (argv[0] !== "node" || argv[1] !== "--test" || argv.length < 3 || !argv.slice(2).every(safeTestPath)) {
    throw new Error("verify command is not the strict E41 grammar: node --test <one-or-more explicit repo-relative *.test.*/*.spec.* files>");
  }
  return [argv as unknown as VerifyArgv];
}
export function canonicalVerifyCommand(argv: readonly VerifyArgv[]): string { return argv.map((command) => command.join(" ")).join(" && "); }

function identity(file: string, label: string): ExecutableIdentity {
  const resolved = path.resolve(file);
  const stat = fs.lstatSync(resolved);
  if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(resolved) !== resolved) throw new Error(`${label} is not a canonical regular file:${resolved}`);
  const handle = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const before = fs.fstatSync(handle); const bytes = fs.readFileSync(handle); const after = fs.fstatSync(handle);
    if (!before.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || bytes.length !== before.size) throw new Error(`${label} changed while being read:${resolved}`);
    return { path: resolved, sha256: sha256(bytes), dev: before.dev, ino: before.ino, size: before.size };
  } finally { fs.closeSync(handle); }
}
function sameIdentity(a: ExecutableIdentity, b: ExecutableIdentity): boolean { return canonicalJson(a) === canonicalJson(b); }
function nodeIdentity(): ExecutableIdentity {
  if (path.resolve(process.execPath) !== process.execPath) throw new Error(`process.execPath is not absolute canonical:${process.execPath}`);
  const canonical = fs.realpathSync(process.execPath);
  return identity(canonical, "trusted node executable");
}
function sandboxIdentity(): ExecutableIdentity {
  if (process.platform !== "darwin") throw new Error(`E41 strict verify sandbox is unsupported on ${process.platform}; fail closed`);
  return identity("/usr/bin/sandbox-exec", "macOS sandbox executable");
}
function gitBuffer(root: string, args: string[], label: string, maxBuffer = 16 * 1024 * 1024): Buffer {
  const result = spawnSync("/usr/bin/git", args, { cwd: root, encoding: null, stdio: ["ignore", "pipe", "pipe"], maxBuffer });
  if (result.status !== 0 || result.error) throw new Error(`${label}:${Buffer.from(result.stderr ?? "").toString("utf8").trim() || result.error?.message || `status ${result.status ?? "null"}`}`);
  return Buffer.from(result.stdout ?? "");
}
/** Reject every tracked index entry whose ls-files -v indicator is not the default H. */
export function assertDefaultGitIndexFlags(cwd: string): void {
  const root = fs.realpathSync(cwd);
  const output = gitBuffer(root, ["ls-files", "-v", "-z"], "cannot inspect repository-wide Git index flags");
  for (const entry of output.toString("utf8").split("\0").filter(Boolean)) {
    if (entry.length < 3 || entry[1] !== " ") throw new Error(`invalid git ls-files -v record:${JSON.stringify(entry.slice(0, 128))}`);
    const indicator = entry[0]; const repositoryPath = entry.slice(2);
    if (indicator === "H") continue;
    const kind = indicator === "S" ? "skip-worktree" : indicator === indicator.toLowerCase() && indicator !== indicator.toUpperCase() ? "assume-unchanged" : `non-default '${indicator}'`;
    throw new Error(`repository tracked index flag rejected:${kind}:${repositoryPath}`);
  }
}
interface ReviewedBlob { repositoryPath: string; gitBlobOid: string; gitMode: "100644" | "100755"; bytes: Buffer }
function reviewedBlob(root: string, reviewedHead: string, repositoryPath: string): ReviewedBlob | undefined {
  const listed = gitBuffer(root, ["ls-tree", "--full-tree", "-z", reviewedHead, "--", `:(literal)${repositoryPath}`], `cannot inspect reviewed tree path ${repositoryPath}`);
  const records = listed.toString("utf8").split("\0").filter(Boolean);
  if (records.length === 0) return undefined;
  if (records.length !== 1) throw new Error(`reviewed tree path is ambiguous:${repositoryPath}`);
  const match = /^(\d{6}) ([^ ]+) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(records[0]);
  if (!match || match[4] !== repositoryPath) throw new Error(`invalid reviewed tree record:${repositoryPath}`);
  if (match[2] !== "blob" || (match[1] !== "100644" && match[1] !== "100755")) throw new Error(`reviewed input is not a regular Git blob:${repositoryPath}:${match[1]}:${match[2]}`);
  const bytes = gitBuffer(root, ["cat-file", "blob", match[3]], `cannot read reviewed blob ${repositoryPath}`);
  return { repositoryPath, gitBlobOid: match[3], gitMode: match[1] as "100644" | "100755", bytes };
}
function bindRepositoryInput(root: string, reviewedHead: string, repositoryPath: string, label: string): { identity: RepositoryInputIdentity; bytes: Buffer } {
  const blob = reviewedBlob(root, reviewedHead, repositoryPath);
  if (!blob) throw new Error(`${label} is absent from reviewed commit:${repositoryPath}`);
  const staged = gitBuffer(root, ["ls-files", "--stage", "-z", "--", `:(literal)${repositoryPath}`], `cannot inspect index entry ${repositoryPath}`);
  const records = staged.toString("utf8").split("\0").filter(Boolean);
  if (records.length !== 1) throw new Error(`index entry is missing, conflicted, or ambiguous:${repositoryPath}`);
  const match = /^(\d{6}) ([0-9a-f]{40,64}) ([0-3])\t([\s\S]+)$/.exec(records[0]);
  if (!match || match[4] !== repositoryPath || match[3] !== "0") throw new Error(`index entry is not exact stage 0:${repositoryPath}`);
  if (match[1] !== blob.gitMode || match[2] !== blob.gitBlobOid) throw new Error(`index blob/mode differs from reviewed commit:${repositoryPath}`);
  const worktree = identity(path.resolve(root, repositoryPath), label);
  const worktreeBytes = fs.readFileSync(worktree.path);
  if (!worktreeBytes.equals(blob.bytes) || worktree.sha256 !== sha256(blob.bytes)) throw new Error(`worktree bytes differ from reviewed commit:${repositoryPath}`);
  return { identity: { ...worktree, repositoryPath, gitBlobOid: blob.gitBlobOid, gitMode: blob.gitMode }, bytes: blob.bytes };
}
function builtinName(specifier: string): string | undefined {
  const name = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
  return READ_ONLY_BUILTINS.has(name) ? name : undefined;
}
function resolveLocalModule(root: string, reviewedHead: string, importer: string, specifier: string): string {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) throw new Error(`module closure rejects bare/absolute/package specifier '${specifier}' in ${importer}`);
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier));
  if (base === ".." || base.startsWith("../") || path.posix.isAbsolute(base)) throw new Error(`module closure escapes repository:${specifier}`);
  const candidates = path.posix.extname(base) ? [base] : [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".json"].flatMap((ext) => [`${base}${ext}`, path.posix.join(base, `index${ext}`)]);
  for (const candidate of candidates) {
    if (!MODULE_FILE.test(candidate)) continue;
    const blob = reviewedBlob(root, reviewedHead, candidate);
    if (!blob) continue;
    bindRepositoryInput(root, reviewedHead, candidate, `module closure input ${candidate}`);
    return candidate;
  }
  throw new Error(`module closure cannot resolve reviewed local module '${specifier}' from ${importer}`);
}
function scanModuleClosure(root: string, reviewedHead: string, targetPaths: readonly string[]): RepositoryInputIdentity[] {
  const pending = [...targetPaths]; const seen = new Map<string, RepositoryInputIdentity>();
  while (pending.length) {
    const repositoryPath = pending.pop()!;
    if (seen.has(repositoryPath)) continue;
    const bound = bindRepositoryInput(root, reviewedHead, repositoryPath, `module closure input ${repositoryPath}`);
    seen.set(repositoryPath, bound.identity);
    if (repositoryPath.endsWith(".json")) { JSON.parse(bound.bytes.toString("utf8")); continue; }
    const source = bound.bytes.toString("utf8");
    if (FOCUS_OR_STATIC_SKIP.test(source)) throw new Error(`test/module closure contains focus/static-skip semantics:${repositoryPath}`);
    for (const [pattern, label] of DANGEROUS_SOURCE) if (pattern.test(source)) throw new Error(`module closure rejects ${label}:${repositoryPath}`);
    const imports: string[] = [];
    for (const match of source.matchAll(STATIC_IMPORT)) imports.push(match[1]);
    for (const match of source.matchAll(STATIC_REQUIRE)) imports.push(match[1]);
    const withoutLiteralRequires = source.replace(STATIC_REQUIRE, "");
    if (/\brequire\s*\(/.test(withoutLiteralRequires)) throw new Error(`module closure rejects dynamic require:${repositoryPath}`);
    for (const specifier of imports) {
      if (builtinName(specifier)) continue;
      pending.push(resolveLocalModule(root, reviewedHead, repositoryPath, specifier));
    }
  }
  return [...seen.values()].sort((a, b) => a.repositoryPath.localeCompare(b.repositoryPath));
}
function verifyProjection(plan: Omit<VerifyPlan, "digest">): string { return sha256(canonicalJson(plan)); }
export function storedVerifyPlanDigest(plan: VerifyPlan): string {
  const { digest: _digest, ...projection } = plan;
  return verifyProjection(projection);
}
export function resolveVerifyPlan(cwd: string, commands: readonly VerifyArgv[], reviewedHead?: string): VerifyPlan {
  const root = fs.realpathSync(cwd);
  if (root !== path.resolve(cwd)) throw new Error(`verify cwd must be canonical:${cwd}`);
  assertDefaultGitIndexFlags(root);
  reviewedHead ??= gitBuffer(root, ["rev-parse", "HEAD"], "cannot resolve reviewed verify commit").toString("utf8").trim();
  if (!/^[0-9a-f]{40}$/.test(reviewedHead)) throw new Error(`reviewed verify commit SHA is invalid:${reviewedHead}`);
  gitBuffer(root, ["cat-file", "-e", `${reviewedHead}^{commit}`], "reviewed verify commit unavailable");
  if (commands.length !== 1 || commands[0][0] !== "node" || commands[0][1] !== "--test") throw new Error("strict E41 plan requires one direct node test gate");
  const node = nodeIdentity(); const sandbox = sandboxIdentity(); const targetPaths = commands[0].slice(2);
  const inventory = scanModuleClosure(root, reviewedHead, targetPaths);
  const targets = targetPaths.map((repositoryPath) => bindRepositoryInput(root, reviewedHead, repositoryPath, `explicit test target ${repositoryPath}`).identity);
  for (const target of targets) if (!inventory.some((item) => sameIdentity(item, target))) throw new Error(`explicit test target is not in the exact module closure:${target.repositoryPath}`);
  const inventoryDigest = sha256(canonicalJson(inventory));
  const resolved: ResolvedVerifyCommand = { requestedCommand: "node", executable: node, sandbox, targets, argv: ["--test", "--test-reporter=tap", ...targetPaths] };
  const projection = { schemaVersion: 2 as const, cwd: root, reviewedHead, canonicalCommand: canonicalVerifyCommand(commands), commands: [resolved], inventory, inventoryDigest };
  return { ...projection, digest: verifyProjection(projection) };
}
function samePlan(a: VerifyPlan, b: VerifyPlan): boolean { return canonicalJson(a) === canonicalJson(b); }
function sandboxQuote(value: string): string { return `\"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}\"`; }
function safeEnvironment(cwd: string, runtimeRoot?: string): { dir: string; env: NodeJS.ProcessEnv; evidence: Omit<VerifyExecutionEnvironment, "sandboxProfileSha256"> } {
  const parent = runtimeRoot ? path.resolve(runtimeRoot) : path.resolve(cwd, ".pi-subagents");
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(parent, `.verify-env-${randomUUID()}-`));
  const home = path.join(dir, "home"); const tmp = path.join(dir, "tmp"); const cache = path.join(dir, "npm-cache");
  for (const item of [home, tmp, cache]) fs.mkdirSync(item, { mode: 0o700 });
  const registry = "http://127.0.0.1:9/forbidden-registry/";
  const pathValue = path.dirname(process.execPath);
  const env: NodeJS.ProcessEnv = { PATH: pathValue, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, XDG_CACHE_HOME: path.join(dir, "xdg-cache"),
    XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"), NO_UPDATE_NOTIFIER: "1", CI: "1" };
  return { dir, env, evidence: { path: pathValue, home, tmp, npmCache: cache, registry, keys: Object.keys(env).sort(), sandbox: "macos-deny-default" } };
}
/** Exported only so containment probes can exercise the exact production profile. */
export function createVerifySandboxProfile(plan: VerifyPlan, isolated: string): string {
  const readable = [...new Set([plan.commands[0].executable.path, ...plan.inventory.map((item) => item.path)])].map((file) => `(literal ${sandboxQuote(file)})`).join(" ");
  const deniedHostReads = ["/private/tmp", "/tmp", "/private/etc/hosts", "/etc/hosts", path.join(os.homedir?.() ?? "", ".ssh"), path.join(os.homedir?.() ?? "", ".aws")]
    .filter(Boolean).map((file) => `(subpath ${sandboxQuote(file)})`).join(" ");
  return ["(version 1)", "(deny default)", `(allow process-exec (literal ${sandboxQuote(plan.commands[0].executable.path)}))`, "(allow process-fork)",
    "(allow signal (target children))", "(allow sysctl-read)", "(allow mach-lookup)", "(allow ipc-posix*)", "(allow file-read-metadata)",
    "(allow file-read*)", `(deny file-read* ${deniedHostReads} (subpath ${sandboxQuote(plan.cwd)}))`, `(allow file-read* ${readable})`, `(allow file-write* (subpath ${sandboxQuote(isolated)}))`, "(deny network*)", ""].join("\n");
}
function tapSummary(output: Buffer): { tests: number; pass: number; fail: number; skipped: number; cancelled: number; todo: number } {
  const text = output.toString("utf8");
  const number = (name: string): number => {
    const matches = [...text.matchAll(new RegExp(`^# ${name} (\\d+)\\s*$`, "gm"))];
    if (matches.length !== 1) throw new Error(`node TAP summary missing or ambiguous:${name}`);
    return Number(matches[0][1]);
  };
  return { tests: number("tests"), pass: number("pass"), fail: number("fail"), skipped: number("skipped"), cancelled: number("cancelled"), todo: number("todo") };
}
function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
interface ProcessSample { pid: number; ppid: number; pgid: number; session: number; started: string }
function readProcessTable(): ProcessSample[] {
  const result = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,sess=,lstart="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) throw new Error(`cannot sample verify process table:${String(result.stderr ?? "").trim()}`);
  return String(result.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) throw new Error(`invalid verify process sample:${line}`);
    return { pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), session: Number(match[4]), started: match[5] };
  });
}
function sampleOwnedTree(rootPid: number, ownedGroup: number, tracked: Map<number, ProcessSample>): string | undefined {
  const rows = readProcessTable(); const root = rows.find((row) => row.pid === rootPid);
  if (root) {
    const prior = tracked.get(rootPid); if (prior && prior.started !== root.started) return `verify root PID identity changed:${rootPid}`;
    tracked.set(rootPid, root);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) if (!tracked.has(row.pid) && tracked.has(row.ppid)) { tracked.set(row.pid, row); changed = true; }
  }
  const rootSession = tracked.get(rootPid)?.session;
  for (const row of tracked.values()) {
    const current = rows.find((item) => item.pid === row.pid && item.started === row.started);
    if (!current) continue;
    if (current.pgid !== ownedGroup) return `verify descendant escaped owned process group:${current.pid}:${current.pgid}`;
    if (rootSession !== undefined && current.session !== rootSession) return `verify descendant escaped session:${current.pid}:${current.session}`;
    if (current.pid !== rootPid && current.ppid !== rootPid && !tracked.has(current.ppid)) return `verify descendant was reparented:${current.pid}:${current.ppid}`;
  }
  return undefined;
}
async function waitForOwnedGroupGone(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!readProcessTable().some((row) => row.pgid === pgid)) return true;
    await sleep(20);
  }
  return !readProcessTable().some((row) => row.pgid === pgid);
}
function appendBounded(current: Buffer, chunk: Buffer, limit: number): Buffer {
  if (chunk.length >= limit) return chunk.subarray(chunk.length - limit);
  const combined = current.length + chunk.length;
  return combined <= limit ? Buffer.concat([current, chunk]) : Buffer.concat([current.subarray(combined - limit), chunk]);
}

export async function executeVerifyCommands(
  cwd: string,
  commands: readonly VerifyArgv[],
  reviewedHead: string,
  maxBuffer = 2 * 1024 * 1024,
  runtimeRoot?: string,
  timeoutMs = 5 * 60_000,
): Promise<VerifyExecutionResult> {
  const before = resolveVerifyPlan(cwd, commands, reviewedHead);
  const isolated = safeEnvironment(before.cwd, runtimeRoot); const cleanupErrors: string[] = [];
  const profileText = createVerifySandboxProfile(before, isolated.dir); const profilePath = path.join(isolated.dir, "sandbox.sb"); fs.writeFileSync(profilePath, profileText, { mode: 0o600 });
  const environment: VerifyExecutionEnvironment = { ...isolated.evidence, sandboxProfileSha256: sha256(profileText) };
  let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0); let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0); let stdoutBytes = 0; let stderrBytes = 0;
  let status = 1; let errorText: string | undefined; let exitCode: number | null = null;
  const termination: VerifyTerminationObservation = { pid: null, pgid: null, descendantPids: [], descendantPgids: [], signals: [], groupGone: false, timedOut: false };
  try {
    const item = before.commands[0];
    await new Promise<void>((resolve) => {
      let finishing = false; let finished = false; let containmentError: string | undefined;
      const child = spawn(item.sandbox.path, ["-f", profilePath, item.executable.path, ...item.argv], {
        cwd: before.cwd, shell: false, env: isolated.env, detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
      termination.pid = child.pid ?? null; termination.pgid = child.pid ?? null;
      const tracked = new Map<number, ProcessSample>();
      const sample = (): void => {
        if (!child.pid || !termination.pgid || containmentError) return;
        try { containmentError = sampleOwnedTree(child.pid, termination.pgid, tracked); }
        catch (error) { containmentError = error instanceof Error ? error.message : String(error); }
        if (containmentError) void finish(containmentError);
      };
      sample(); const monitor = setInterval(sample, 5); monitor.unref?.();
      const hardTimer = setTimeout(() => { termination.timedOut = true; void finish("verify command timed out"); }, timeoutMs); hardTimer.unref?.();
      const signalGroup = (pgid: number | null, signal: "SIGTERM" | "SIGKILL"): void => {
        if (!pgid) { termination.signals.push({ signal, targetPgid: null, attempted: false, delivered: false, error: "process group unavailable" }); return; }
        try { process.kill(-pgid, signal); termination.signals.push({ signal, targetPgid: pgid, attempted: true, delivered: true }); }
        catch (error) { termination.signals.push({ signal, targetPgid: pgid, attempted: true, delivered: false, error: error instanceof Error ? error.message : String(error) }); }
      };
      const finish = async (reason?: string): Promise<void> => {
        if (finishing || finished) return;
        finishing = true; clearTimeout(hardTimer); clearInterval(monitor);
        sample();
        termination.descendantPids = [...tracked.keys()].filter((pid) => pid !== termination.pid).sort((a, b) => a - b);
        termination.descendantPgids = [...new Set([...tracked.values()].map((row) => row.pgid))].filter((pgid) => pgid !== termination.pgid).sort((a, b) => a - b);
        if ((reason || containmentError) && !errorText) errorText = reason || containmentError;
        signalGroup(termination.pgid, "SIGTERM"); await sleep(100); signalGroup(termination.pgid, "SIGKILL");
        try { termination.groupGone = termination.pgid ? await waitForOwnedGroupGone(termination.pgid, 2_000) : false; }
        catch (error) { errorText = error instanceof Error ? error.message : String(error); termination.groupGone = false; }
        if (!termination.groupGone && !errorText) errorText = `verify owned process group ${termination.pgid} survived SIGTERM/SIGKILL`;
        child.stdout?.destroy(); child.stderr?.destroy(); status = exitCode ?? child.exitCode ?? 1;
        if (termination.timedOut || stdoutBytes > maxBuffer || stderrBytes > maxBuffer || !termination.groupGone || errorText) status = 1;
        finished = true; finishing = false; resolve();
      };
      child.stdout?.on("data", (value: Buffer | string) => { const chunk = Buffer.from(value); stdoutBytes += chunk.length; stdout = appendBounded(stdout, chunk, maxBuffer); if (stdoutBytes > maxBuffer) void finish(`verify stdout exceeded ${maxBuffer} bytes`); });
      child.stderr?.on("data", (value: Buffer | string) => { const chunk = Buffer.from(value); stderrBytes += chunk.length; stderr = appendBounded(stderr, chunk, maxBuffer); if (stderrBytes > maxBuffer) void finish(`verify stderr exceeded ${maxBuffer} bytes`); });
      child.once("error", (error) => { void finish(`verify spawn failed:${error.message}`); });
      child.once("exit", (code) => { exitCode = code; }); child.once("close", (code) => { exitCode = code; void finish(); });
    });
    if (status === 0 && !errorText) {
      try {
        const summary = tapSummary(stdout);
        if (summary.tests <= 0 || summary.pass <= 0 || summary.fail !== 0 || summary.cancelled !== 0 || summary.tests <= summary.skipped + summary.todo) {
          status = 1; errorText = `node test gate did not execute a passing non-skipped test:${canonicalJson(summary)}`;
        }
      } catch (error) { status = 1; errorText = error instanceof Error ? error.message : String(error); }
    }
  } finally {
    try { fs.rmSync(isolated.dir, { recursive: true, force: true }); } catch (error) { cleanupErrors.push(error instanceof Error ? error.message : String(error)); }
  }
  const after = resolveVerifyPlan(cwd, commands, reviewedHead);
  if (!samePlan(before, after)) { status = 1; errorText = "verify executable/config/module closure identity drifted during execution"; }
  if (cleanupErrors.length) { status = 1; errorText = `verify isolated environment cleanup failed:${cleanupErrors.join(" | ")}`; }
  return { status, stdout, stderr, ...(errorText ? { error: errorText } : {}), plan: before, identityBefore: before, identityAfter: after, environment, termination, cleanupErrors };
}
