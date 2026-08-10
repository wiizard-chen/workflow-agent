import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { readPaneRunState, resolveCurrentEpicPane, type PaneExecutionContext } from "./pane-execution.ts";
import { suggestedVerifyCommandRisk } from "./runtime.ts";

interface PaneConfig {
  schemaVersion: 1;
  epicId: string;
  worktreePath: string;
  verifyCommand: string;
  updatedAt: string;
}

function configPath(context: PaneExecutionContext): string { return path.join(context.runtimeRoot, "config.json"); }
function lockPath(context: PaneExecutionContext): string { return path.join(context.runtimeRoot, "config.lock"); }

function ensureRuntime(context: PaneExecutionContext): void {
  readPaneRunState(context);
  fs.mkdirSync(context.runtimeRoot, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(context.runtimeRoot);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(context.runtimeRoot) !== path.resolve(context.runtimeRoot)) {
    throw new Error(`unsafe pane runtime root:${context.runtimeRoot}`);
  }
}

function validConfig(value: unknown, context: PaneExecutionContext): value is PaneConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Partial<PaneConfig>;
  return config.schemaVersion === 1 && config.epicId === context.epicId && config.worktreePath === context.worktreePath
    && typeof config.verifyCommand === "string" && !suggestedVerifyCommandRisk(config.verifyCommand)
    && typeof config.updatedAt === "string";
}

export function readPaneVerifyCommand(context: PaneExecutionContext): string | undefined {
  ensureRuntime(context);
  const file = configPath(context);
  if (!fs.existsSync(file)) return undefined;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`unsafe pane config:${file}`);
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!validConfig(value, context)) throw new Error(`invalid pane config:${file}`);
  return value.verifyCommand;
}

export function writePaneVerifyCommand(context: PaneExecutionContext, command: string): string {
  const verifyCommand = command.trim();
  const risk = suggestedVerifyCommandRisk(verifyCommand);
  if (risk) throw new Error(`verify command rejected:${risk}`);
  ensureRuntime(context);
  const lock = lockPath(context);
  let lockHandle: number | undefined;
  let acquired = false;
  try {
    lockHandle = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    acquired = true;
    fs.writeFileSync(lockHandle, `${process.pid}\n`);
    const config: PaneConfig = {
      schemaVersion: 1, epicId: context.epicId, worktreePath: context.worktreePath,
      verifyCommand, updatedAt: new Date().toISOString(),
    };
    const file = configPath(context);
    const temp = `${file}.${randomUUID()}.tmp`;
    const handle = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try { fs.writeFileSync(handle, `${JSON.stringify(config, null, 2)}\n`); fs.fsyncSync(handle); }
    finally { fs.closeSync(handle); }
    fs.renameSync(temp, file);
    return verifyCommand;
  } finally {
    if (lockHandle !== undefined) fs.closeSync(lockHandle);
    if (acquired) fs.rmSync(lock, { force: true });
  }
}

export function cmdPaneVerify(ctx: ExtensionCommandContext, args: string): string | undefined {
  try {
    const context = resolveCurrentEpicPane(ctx.cwd);
    if (fs.realpathSync(ctx.cwd) !== context.worktreePath) throw new Error(`/wf verify 必须在 epic pane root 执行:${context.worktreePath}`);
    if (!args.trim()) {
      const current = readPaneVerifyCommand(context);
      ctx.ui.notify(current ? `pane verify command:${current}` : "pane 尚未配置 verify command。用法:/wf verify <safe test/lint/build command>", current ? "info" : "warning");
      return current;
    }
    const command = writePaneVerifyCommand(context, args);
    ctx.ui.notify(`pane verify command saved:${command}`, "info");
    return command;
  } catch (error) {
    ctx.ui.notify(`pane verify failed:${(error as Error).message}`, "error");
    return undefined;
  }
}
