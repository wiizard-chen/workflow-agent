import "server-only";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import YAML from "yaml";
import { getProject } from "./config";
import { getStore } from "./store";

const pExecFile = promisify(execFile);

/**
 * DSH-workflow lane 集成层:把 cockpit 按钮接到 dsh-lane runner。
 * 数据契约见 DSH-workflow 仓库 docs/v2/DSH_COCKPIT_API.md。
 */

export const WF_LANE_RUNNER =
  process.env.WF_LANE_RUNNER ??
  path.join(os.homedir(), "ghq/github.com/wiizard-chen/DSH-workflow/scripts/dsh-lane.mjs");

export const WF_DSH_BIN = process.env.WF_DSH_BIN ?? process.env.DSH_BIN ?? "dsh";

/** 项目级角色配置 JSON(模板 + effortLevels),实时读取,可直接编辑。 */
export const WF_LANE_CONFIG =
  process.env.WF_LANE_CONFIG ??
  path.join(os.homedir(), "ghq/github.com/wiizard-chen/DSH-workflow/lane-config.json");

export class LaneError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "LaneError";
    this.code = code;
  }
}

function projectPathFor(projectId: string): string {
  const project = getProject(projectId);
  if (!project || !project.path) throw new LaneError(`Unknown project: ${projectId}`, "unknown_project");
  return project.path;
}

function laneRoot(projectPath: string, epicId: string): string {
  return path.join(projectPath, ".workflow", "dsh", epicId);
}

async function runSync(projectPath: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await pExecFile(process.execPath, [WF_LANE_RUNNER, ...args], {
      cwd: projectPath,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, DSH_BIN: WF_DSH_BIN },
    });
    return { stdout, stderr };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    throw new LaneError((e.stderr || e.message || "").trim().slice(0, 2000), "lane_failed");
  }
}

async function laneWorktree(projectPath: string, epicId: string, ensure: boolean) {
  try {
    const { stdout } = await pExecFile(process.execPath, [WF_LANE_RUNNER, ensure ? "worktree-ensure" : "worktree-resolve", projectPath, epicId], {
      cwd: projectPath,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, DSH_BIN: WF_DSH_BIN },
    });
    const parsed = JSON.parse(stdout) as { ok?: boolean; exists?: boolean; worktreePath?: string; branch?: string; head?: string };
    if (!parsed?.ok || (ensure !== true && parsed.exists === false)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readJsonOrNull(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** 从 ~/.dsh/settings.yaml 读取可用 provider/model 目录(供下拉)。 */
export function laneModelCatalog() {
  const settingsPath = path.join(
    process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh"),
    "settings.yaml",
  );
  const providers: { id: string; displayName: string; models: string[] }[] = [];
  try {
    const parsed = YAML.parse(fs.readFileSync(settingsPath, "utf8")) as {
      "llm-pi-ai"?: { providers?: Record<string, { displayName?: string; models?: { id: string }[] }> };
    };
    const map = parsed?.["llm-pi-ai"]?.providers ?? {};
    for (const [id, cfg] of Object.entries(map)) {
      providers.push({
        id,
        displayName: cfg?.displayName ?? id,
        models: (cfg?.models ?? []).map((m) => m.id).filter(Boolean),
      });
    }
  } catch (_e) {
    // 目录读取失败时返回空;UI 退化为自由输入。
  }

  // 模板/effortLevels 来自项目级 lane-config.json(实时读,可直接编辑)。
  let templates: Record<string, { label: string; roles: Record<string, { provider: string; model: string; effort?: string }> }> = {};
  let effortLevels: string[] = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(WF_LANE_CONFIG, "utf8")) as {
      templates?: typeof templates;
      effortLevels?: string[];
    };
    templates = cfg.templates ?? {};
    effortLevels = cfg.effortLevels ?? [];
  } catch (_e) {
    // 配置文件缺失/损坏时返回空模板;UI 仍可用自由输入。
  }
  return { providers, templates, effortLevels };
}

export async function laneStatus(projectId: string, epicId: string) {
  const projectPath = projectPathFor(projectId);
  const wt = await laneWorktree(projectPath, epicId, false);
  const lanePath = wt?.worktreePath ?? projectPath;
  const root = laneRoot(lanePath, epicId);
  const lane = readJsonOrNull(path.join(root, "lane.json"));
  const active = readJsonOrNull(path.join(root, "runs", "active-run.json"));
  const runs: unknown[] = [];
  const runsDir = path.join(root, "runs");
  if (fs.existsSync(runsDir)) {
    for (const f of fs.readdirSync(runsDir)) {
      if (f === "active-run.json" || !f.endsWith(".json")) continue;
      const rec = readJsonOrNull(path.join(runsDir, f));
      if (rec && typeof rec === "object") runs.push(rec);
    }
  }
  runs.sort((a, b) => String((b as { startedAt?: string })?.startedAt ?? "").localeCompare(String((a as { startedAt?: string })?.startedAt ?? "")));

  // bd children of this epic (authoritative state layer).
  let children: { id: string; title: string; status: string; issue_type: string }[] = [];
  try {
    const store = await getStore(projectId);
    const beads = await store.list();
    // parent-child 关系来自 bd export 的 dependencies(type=parent-child,
    // depends_on_id = parent epic id),与壳自身 childrenOf 语义一致。
    children = beads
      .filter((b) => (b.dependencies ?? []).some((d) => d.type === "parent-child" && d.depends_on_id === epicId))
      .map((b) => ({ id: b.id, title: b.title, status: b.status, issue_type: b.issue_type }));
  } catch (_e) {
    children = [];
  }

  const candidatesRaw = readJsonOrNull(path.join(root, "results", "split-candidates.json")) as {
    subtasks?: { id: string; title: string }[];
  } | null;
  const splitCandidates = candidatesRaw?.subtasks?.length
    ? { count: candidatesRaw.subtasks.length, titles: candidatesRaw.subtasks.map((t) => `${t.id} ${t.title}`) }
    : null;

  let revision: {
    active: { requestId?: string; state?: string } | null;
    controllerState: string;
    nextAction: { kind: string; command: string; summary: string } | null;
  } | null = null;
  if (wt?.worktreePath) {
    try {
      const { stdout } = await pExecFile(process.execPath, [WF_LANE_RUNNER, "revise-status", projectPath, epicId], {
        cwd: projectPath,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, DSH_BIN: WF_DSH_BIN },
      });
      revision = JSON.parse(stdout);
    } catch (_e) {
      revision = null;
    }
  }

  return {
    epicId,
    projectPath: lanePath,
    lane,
    activeRun: active ?? null,
    runs,
    children,
    splitCandidates,
    revision,
    worktree: wt ? { path: wt.worktreePath, branch: wt.branch, head: wt.head } : null,
  };
}

/**
 * 读取某个 run 的实时输出。
 * 优先 runs/<runId>.out(headless stdout 只在结束时完整输出);为空时实时
 * 尾随该 run 的 DSH session JSONL(workflow profile 已配置明文 + 独立 root),
 * 把增量事件(assistant 文本/工具调用/结果)投影成可读文本。
 */
export async function laneRunOutput(projectId: string, epicId: string, runId: string) {
  const projectPath = projectPathFor(projectId);
  const wt = await laneWorktree(projectPath, epicId, false);
  const lanePath = wt?.worktreePath ?? projectPath;
  const root = laneRoot(lanePath, epicId);
  const outFile = path.join(root, "runs", `${runId}.out`);
  if (fs.existsSync(outFile)) {
    const buf = fs.readFileSync(outFile);
    const tail = buf.length > 16 * 1024 ? buf.subarray(buf.length - 16 * 1024) : buf;
    if (tail.length > 0) return { runId, output: tail.toString("utf8"), source: "stdout" };
  }

  // .out 为空:从明文 session JSONL 投影实时事件流
  const runFile = path.join(root, "runs", `${runId}.json`);
  let startedAt = 0;
  try {
    const rec = JSON.parse(fs.readFileSync(runFile, "utf8")) as { startedAt?: string };
    startedAt = Date.parse(rec.startedAt ?? "") - 10_000;
  } catch (_e) { /* ignore */ }

  const sessionsRoot = path.join(
    process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh"),
    process.env.DSH_LANE_SESSIONS ?? "sessions-workflow",
  );
  const projectKey = `--${lanePath.replace(/^\//, "").split("/").join("-")}--`;
  const projectDir = path.join(sessionsRoot, projectKey);
  if (!fs.existsSync(projectDir)) return { runId, output: "(会话目录不存在)", source: "session" };

  let newest: { createdAt: number; file: string } | null = null;
  for (const dir of fs.readdirSync(projectDir)) {
    const base = path.join(projectDir, dir);
    const file = path.join(base, "session.jsonl");
    if (!fs.existsSync(file)) continue;
    let createdAt = 0;
    try {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        const e = JSON.parse(line);
        if (e.type === "session") { createdAt = e.createdAt; break; }
      }
    } catch (_e) { continue; }
    if (createdAt < startedAt) continue;
    if (!newest || createdAt > newest.createdAt) newest = { createdAt, file };
  }
  if (!newest) return { runId, output: "(会话尚未产生事件)", source: "session" };

  // 投影:取事件,组装可读文本(限尾部)
  const parts: string[] = [];
  try {
    for (const line of fs.readFileSync(newest.file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let e: { type: string; data?: Record<string, unknown> };
      try { e = JSON.parse(line); } catch { continue; }
      const d = e.data ?? {};
      if (e.type === "assistant/chunk") {
        const chunk = d.chunk as { text?: string; type?: string } | undefined;
        if (chunk?.type === "text" && typeof chunk.text === "string") parts.push(chunk.text);
      } else if (e.type === "tool/call") {
        const name = typeof d.name === "string" ? d.name : "?";
        parts.push(`\n▸ 调用工具 ${name}\n`);
      } else if (e.type === "tool/result") {
        parts.push("◂ 工具返回\n");
      } else if (e.type === "step/start") {
        parts.push("\n── step ──\n");
      }
    }
  } catch (_e) { /* ignore */ }
  let text = parts.join("");
  if (text.length > 16 * 1024) text = text.slice(text.length - 16 * 1024);
  return { runId, output: text || "(会话运行中,等待事件…)", source: "session" };
}

/** 3080 DSH web 工作台地址;可用 WF_DSH_WEB_URL 覆盖(仅本壳后端使用)。 */
export const WF_DSH_WEB_URL =
  process.env.WF_DSH_WEB_URL ?? "http://127.0.0.1:3080";

/** 壳侧 lane launcher:调 3080 /wf/lane-launch(apiproxy create + lane 权限钉定),返回可点击的会话链接。 */
export async function openLaneIn3080(projectId: string, epicId: string) {
  const projectPath = projectPathFor(projectId);
  const wt = await laneWorktree(projectPath, epicId, true);
  if (!wt?.worktreePath) throw new LaneError(`无法解析 epic worktree:${epicId}`, "worktree_unavailable");
  const cwd = wt.worktreePath;
  const sessionId = `wf-lane-${projectId}-${epicId}`;
  const payload = { cwd, sessionId, agentPreset: "wf-lane", permissionPreset: "workspace-write" };

  let res: Response;
  try {
    res = await fetch(`${WF_DSH_WEB_URL}/wf/lane-launch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    throw new LaneError(
      `3080 DSH web 不可达(${WF_DSH_WEB_URL}):${(e as Error).message ?? String(e)}。请先运行 dsh web --port 3080。`,
      "dsh_web_unreachable",
    );
  }
  const text = await res.text().catch(() => "");
  let body: {
    ok?: boolean;
    sessionId?: string;
    agentPreset?: string;
    permissionPreset?: string;
    error?: { code?: string; message?: string };
  };
  try {
    body = JSON.parse(text);
  } catch {
    throw new LaneError(`3080 /wf/lane-launch HTTP ${res.status}: ${text.slice(0, 500)}`, "dsh_web_http_error");
  }
  if (!res.ok || !body.ok || !body.sessionId) {
    throw new LaneError(
      `3080 /wf/lane-launch 失败:${body.error?.code ?? "unknown"}: ${body.error?.message ?? text.slice(0, 500)}`,
      body.error?.code ?? "dsh_web_rpc_error",
    );
  }
  return {
    done: true,
    sessionId: body.sessionId,
    agentPreset: body.agentPreset ?? "wf-lane",
    permissionPreset: body.permissionPreset ?? "workspace-write",
    worktree: { path: cwd, branch: wt.branch, head: wt.head },
    url: `${WF_DSH_WEB_URL}/?session=${encodeURIComponent(body.sessionId)}`,
  };
}

type LaneAction =
  | "init" | "split" | "execute" | "integrate" | "close" | "verify" | "final-review" | "finalize" | "stop" | "custom" | "roles-set" | "roles-list" | "roles-apply" | "review" | "split-apply" | "open-3080";

export async function laneAct(projectId: string, epicId: string, body: Record<string, unknown>) {
  const projectPath = projectPathFor(projectId);
  const action = body.action as LaneAction;
  const repo = projectPath;

  if (action === "open-3080") return openLaneIn3080(projectId, epicId);

  // Deterministic quick ops — synchronous.
  if (action === "init") {
    const { stdout } = await runSync(projectPath, ["init", repo, epicId, String(body.verifyCommand ?? "")]);
    return { done: true, output: stdout.trim() };
  }
  if (action === "integrate") {
    const { stdout } = await runSync(projectPath, ["integrate", repo, epicId, String(body.taskId ?? ""), String(body.runId ?? "")]);
    return { done: true, output: stdout.trim() };
  }
  if (action === "close") {
    const { stdout } = await runSync(projectPath, ["close", repo, epicId, String(body.taskId ?? ""), String(body.commitSha ?? ""), String(body.reason ?? "")]);
    return { done: true, output: stdout.trim() };
  }
  if (action === "verify") {
    const { stdout } = await runSync(projectPath, ["verify", repo, epicId]);
    return { done: true, output: stdout.trim() };
  }
  if (action === "finalize") {
    const { stdout } = await runSync(projectPath, ["finalize", repo, epicId]);
    return { done: true, output: stdout.trim() };
  }
  if (action === "split-apply") {
    const { stdout } = await runSync(projectPath, ["split-apply", repo, epicId]);
    return { done: true, output: stdout.trim() };
  }
  if (action === "stop") {
    const { stdout } = await runSync(projectPath, ["stop", repo, epicId]);
    return { done: true, output: stdout.trim() };
  }
  if (action === "roles-set") {
    const { stdout } = await runSync(projectPath, ["role-set", repo, epicId, String(body.role ?? ""), String(body.provider ?? ""), String(body.model ?? ""), String(body.effort ?? "")]);
    return { done: true, output: stdout.trim() };
  }
  if (action === "roles-list") {
    const { stdout } = await runSync(projectPath, ["role-list", repo, epicId]);
    return { done: true, output: stdout.trim() };
  }
  if (action === "roles-apply") {
    const roles = body.roles;
    if (!roles || typeof roles !== "object" || Array.isArray(roles)) throw new LaneError("roles-apply 需要 roles 对象", "invalid_input");
    const outputs: string[] = [];
    for (const [role, cfg] of Object.entries(roles as Record<string, unknown>)) {
      const c = cfg as { provider?: string; model?: string; effort?: string } | undefined;
      if (!c?.provider || !c?.model) continue;
      const { stdout } = await runSync(projectPath, ["role-set", repo, epicId, role, String(c.provider), String(c.model), String(c.effort ?? "")]);
      outputs.push(stdout.trim());
    }
    return { done: true, output: outputs.join("\n") || "无有效角色配置" };
  }

  if (action === "review") {
    const taskId = String(body.taskId ?? "");
    if (!taskId) throw new LaneError("review 需要 taskId", "invalid_input");
    const child = spawn(process.execPath, [WF_LANE_RUNNER, "review-task", repo, epicId, taskId], {
      cwd: projectPath,
      env: { ...process.env, DSH_BIN: WF_DSH_BIN },
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    const activeFile = path.join(laneRoot(projectPath, epicId), "runs", "active-run.json");
    let runId: string | null = null;
    for (let i = 0; i < 40 && !runId; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const active = readJsonOrNull(activeFile);
      if (active && typeof active === "object" && typeof (active as { runId?: string }).runId === "string") {
        runId = (active as { runId: string }).runId;
      }
    }
    return { done: false, runId, poll: `/api/lanes/${projectId}/${epicId}` };
  }

  // Long agent runs — detached; poll active-run.json for the runId.
  const args = ["run", repo, epicId];
  if (action === "split") args.push("split");
  else if (action === "final-review") args.push("final-review");
  else if (action === "execute") {
    args.push("execute", "--task", String(body.taskId ?? ""), "--spec", String(body.spec ?? ""), "--verify", String(body.verify ?? ""));
  } else if (action === "custom") {
    args.push("custom", "--prompt", String(body.prompt ?? ""));
  } else {
    throw new LaneError(`未知 lane action:${action}`, "unknown_action");
  }
  const child = spawn(process.execPath, [WF_LANE_RUNNER, ...args], {
    cwd: projectPath,
    env: { ...process.env, DSH_BIN: WF_DSH_BIN },
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  // Runner writes runs/active-run.json immediately after spawn; wait for it.
  const activeFile = path.join(laneRoot(projectPath, epicId), "runs", "active-run.json");
  let runId: string | null = null;
  for (let i = 0; i < 40 && !runId; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const active = readJsonOrNull(activeFile);
    if (active && typeof active === "object" && typeof (active as { runId?: string }).runId === "string") {
      runId = (active as { runId: string }).runId;
    }
  }
  return { done: false, runId, poll: `/api/lanes/${projectId}/${epicId}` };
}
