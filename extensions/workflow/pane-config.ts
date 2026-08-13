import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { readPaneRunState, resolveCurrentEpicPane, type PaneExecutionContext } from "./pane-execution.ts";
import { assertDefaultGitIndexFlags, canonicalVerifyCommand, parseVerifyCommand } from "./verify-command.ts";
import { readJsonStableNoFollow, sha256Bytes } from "./safe-artifacts.ts";

interface PaneConfig {
  schemaVersion: 3;
  revision: number;
  epicId: string;
  worktreePath: string;
  verifyCommand: string;
  verifyCommandDigest: string;
  updatedAt: string;
}
export interface PaneVerifyConfigSnapshot {
  path: string;
  sha256: string;
  bytes: number;
  dev: number;
  ino: number;
  size: number;
  revision: number;
  verifyCommand: string;
  verifyCommandDigest: string;
}

function configPath(context: PaneExecutionContext): string { return path.join(context.runtimeRoot, "config.json"); }
function lockPath(context: PaneExecutionContext): string { return path.join(context.runtimeRoot, "config.lock"); }
function ensureRuntime(context: PaneExecutionContext): void {
  readPaneRunState(context);
  fs.mkdirSync(context.runtimeRoot, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(context.runtimeRoot);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(context.runtimeRoot) !== path.resolve(context.runtimeRoot)) throw new Error(`unsafe pane runtime root:${context.runtimeRoot}`);
}
function validConfig(value: unknown, context: PaneExecutionContext): value is PaneConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Partial<PaneConfig>;
  if (config.schemaVersion !== 3 || !Number.isInteger(config.revision) || Number(config.revision) < 1 || config.epicId !== context.epicId || config.worktreePath !== context.worktreePath
    || typeof config.verifyCommand !== "string" || typeof config.verifyCommandDigest !== "string" || !/^[0-9a-f]{64}$/.test(config.verifyCommandDigest) || typeof config.updatedAt !== "string") return false;
  try { return canonicalVerifyCommand(parseVerifyCommand(config.verifyCommand)) === config.verifyCommand && sha256Bytes(config.verifyCommand) === config.verifyCommandDigest; } catch { return false; }
}
export function readPaneVerifyConfigSnapshot(context: PaneExecutionContext): PaneVerifyConfigSnapshot | undefined {
  assertDefaultGitIndexFlags(context.worktreePath);
  ensureRuntime(context);
  const file = configPath(context);
  if (!fs.existsSync(file)) return undefined;
  let read: ReturnType<typeof readJsonStableNoFollow>;
  try { read = readJsonStableNoFollow(file, "pane verify config", context.runtimeRoot); }
  catch (error) { throw new Error(`unsafe pane config:${file}:${(error as Error).message}`); }
  if (!validConfig(read.value, context)) throw new Error(`invalid pane config:${file}`);
  const value = read.value;
  return { path: file, sha256: read.sha256, bytes: read.bytes.length, dev: read.dev, ino: read.ino, size: read.bytes.length,
    revision: value.revision, verifyCommand: value.verifyCommand, verifyCommandDigest: value.verifyCommandDigest };
}
export function samePaneVerifyConfigSnapshot(a: PaneVerifyConfigSnapshot, b: PaneVerifyConfigSnapshot): boolean {
  return a.path === b.path && a.sha256 === b.sha256 && a.bytes === b.bytes && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.revision === b.revision && a.verifyCommand === b.verifyCommand && a.verifyCommandDigest === b.verifyCommandDigest;
}
export function readPaneVerifyCommand(context: PaneExecutionContext): string | undefined { return readPaneVerifyConfigSnapshot(context)?.verifyCommand; }

function acquirePaneConfigLease(context: PaneExecutionContext): { lock: string; token: string; handle: number; dev: number; ino: number } {
  ensureRuntime(context); const lock = lockPath(context); const token = randomUUID();
  const handle = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  const stat = fs.fstatSync(handle);
  fs.writeFileSync(handle, `${JSON.stringify({ schemaVersion: 1, pid: process.pid, token })}\n`); fs.fsyncSync(handle);
  return { lock, token, handle, dev: stat.dev, ino: stat.ino };
}
function releasePaneConfigLease(lease: ReturnType<typeof acquirePaneConfigLease>): void {
  fs.closeSync(lease.handle);
  try {
    const stat = fs.lstatSync(lease.lock);
    if (!stat.isSymbolicLink() && stat.dev === lease.dev && stat.ino === lease.ino) {
      const value = JSON.parse(fs.readFileSync(lease.lock, "utf8"));
      if (value?.token === lease.token) fs.unlinkSync(lease.lock);
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
export async function withPaneConfigLease<T>(context: PaneExecutionContext, fn: () => Promise<T> | T): Promise<T> {
  const lease = acquirePaneConfigLease(context);
  try { return await fn(); } finally { releasePaneConfigLease(lease); }
}
function withPaneConfigLeaseSync<T>(context: PaneExecutionContext, fn: () => T): T {
  const lease = acquirePaneConfigLease(context);
  try { return fn(); } finally { releasePaneConfigLease(lease); }
}

export function writePaneVerifyCommand(context: PaneExecutionContext, command: string): string {
  let verifyCommand: string;
  try { verifyCommand = canonicalVerifyCommand(parseVerifyCommand(command)); }
  catch (error) { throw new Error(`verify command rejected:${(error as Error).message}`); }
  return withPaneConfigLeaseSync(context, () => {
    const previous = readPaneVerifyConfigSnapshot(context);
    const verifyCommandDigest = sha256Bytes(verifyCommand);
    const config: PaneConfig = { schemaVersion: 3, revision: (previous?.revision ?? 0) + 1, epicId: context.epicId, worktreePath: context.worktreePath,
      verifyCommand, verifyCommandDigest, updatedAt: new Date().toISOString() };
    const file = configPath(context); const temp = `${file}.${randomUUID()}.tmp`;
    const handle = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try { fs.writeFileSync(handle, `${JSON.stringify(config, null, 2)}\n`); fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
    fs.renameSync(temp, file);
    const readback = readPaneVerifyConfigSnapshot(context);
    if (!readback || readback.revision !== config.revision || readback.verifyCommandDigest !== verifyCommandDigest) throw new Error("pane verify config exact readback failed");
    return verifyCommand;
  });
}
export function cmdPaneVerify(ctx: ExtensionCommandContext, args: string): string | undefined {
  try {
    const context = resolveCurrentEpicPane(ctx.cwd);
    if (fs.realpathSync(ctx.cwd) !== context.worktreePath) throw new Error(`/wf verify 必须在 epic pane root 执行:${context.worktreePath}`);
    if (!args.trim()) {
      const current = readPaneVerifyCommand(context);
      ctx.ui.notify(current ? `pane verify command:${current}` : "pane 尚未配置 verify command。用法:/wf verify <strict direct node --test gate>", current ? "info" : "warning");
      return current;
    }
    const command = writePaneVerifyCommand(context, args); ctx.ui.notify(`pane verify command saved:${command}`, "info"); return command;
  } catch (error) { ctx.ui.notify(`pane verify failed:${(error as Error).message}`, "error"); return undefined; }
}
