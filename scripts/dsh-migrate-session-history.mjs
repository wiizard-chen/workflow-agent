#!/usr/bin/env node
/**
 * dsh-migrate-session-history — 把旧 web 会话根(~/.dsh/sessions, zstd)
 * 迁移进 workflow/web 共用的明文根(~/.dsh/sessions-workflow, jsonl)。
 *
 * 背景:
 *   c2b.38.3 把 web profile 的 session-persistence-jsonl root 切到了
 *   sessions-workflow。切换前没有迁移历史会话,导致 3080 侧栏“记录消失”。
 *   本脚本只做加法:旧 zstd 文件绝不删除;目标已存在同 id 会话时保留新根版本。
 *
 * 用法:
 *   node scripts/dsh-migrate-session-history.mjs --dry-run
 *   node scripts/dsh-migrate-session-history.mjs --execute
 *   node scripts/dsh-migrate-session-history.mjs --execute --verify-web
 *
 * 离线阶段(必须等 3080 web 进程停止后执行,否则内存态可能覆盖):
 *   node scripts/dsh-migrate-session-history.mjs --prepare-reindex [--dry-run]
 *
 *   # 只想补回现有 workspace 的历史会话(默认,推荐):
 *   node scripts/dsh-migrate-session-history.mjs --prepare-reindex
 *
 *   # 强制完整 bootstrap,会为所有历史 cwd 创建 workspace 分组:
 *   node scripts/dsh-migrate-session-history.mjs --prepare-reindex --full-bootstrap
 *
 * 之后重启:
 *   dsh web --port 3080
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const SRC_ROOT = process.env.DSH_SESSIONS_ROOT || path.join(DSH_HOME, "sessions");
const DST_ROOT = process.env.DSH_SESSIONS_WORKFLOW_ROOT || path.join(DSH_HOME, "sessions-workflow");
const MANIFEST_PATH = path.join(DSH_HOME, "storages", "session-history-migration.json");
const WORKSPACE_PATH = path.join(DSH_HOME, "storages", "workspace.json");
const ZSTD_BIN = process.env.ZSTD_BIN || "zstd";
const WEB_PORT = Number(process.env.DSH_WEB_PORT || 3080);
const MAX_ZSTD_DECOMPRESS_BYTES = 1024 * 1024 * 1024;

const args = process.argv.slice(2);
const modeIndex = args.findIndex((a) => a === "--dry-run" || a === "--execute" || a === "--prepare-reindex");
const mode = modeIndex >= 0 ? args[modeIndex].slice(2) : undefined;
const verifyWeb = args.includes("--verify-web");

function usage() {
  console.error(`用法:
  node scripts/dsh-migrate-session-history.mjs --dry-run
  node scripts/dsh-migrate-session-history.mjs --execute [--verify-web]
  node scripts/dsh-migrate-session-history.mjs --prepare-reindex`);
  process.exit(2);
}
if (!mode) usage();

/** 与 @deepseek-ai/dsh-session-persistence-jsonl 一致的目录编码。 */
function encodeSegment(raw) {
  if (raw.length === 0) throw new Error("cannot encode an empty path segment");
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += "~" + code.toString(16).toUpperCase().padStart(4, "0");
  }
  return out;
}

function projectKey(cwd) {
  if (cwd.length === 0) throw new Error("cannot encode an empty project path");
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

function scanArtifacts(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const proj of fs.readdirSync(root, { withFileTypes: true })) {
    if (!proj.isDirectory()) continue;
    const projDir = path.join(root, proj.name);
    for (const session of fs.readdirSync(projDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const sessionDir = path.join(projDir, session.name);
      const zstd = path.join(sessionDir, "session.jsonl.zstd");
      const plain = path.join(sessionDir, "session.jsonl");
      if (fs.existsSync(zstd)) {
        out.push({ project: proj.name, session: session.name, file: zstd, kind: "zstd" });
      } else if (fs.existsSync(plain)) {
        out.push({ project: proj.name, session: session.name, file: plain, kind: "plain" });
      }
    }
  }
  return out;
}

function decompressZstd(file) {
  const r = spawnSync(ZSTD_BIN, ["-q", "-dc", file], {
    encoding: "buffer",
    maxBuffer: MAX_ZSTD_DECOMPRESS_BYTES,
  });
  if (r.error) throw new Error(`zstd 启动失败 ${file}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`zstd 解压失败 ${file}: ${Buffer.from(r.stderr || "").toString("utf8").trim()}`);
  return r.stdout;
}

function parseHeader(buf) {
  const end = buf.indexOf(0x0a);
  const first = (end >= 0 ? buf.subarray(0, end) : buf).toString("utf8");
  const parsed = JSON.parse(first);
  if (parsed?.type !== "session" || typeof parsed.id !== "string" || typeof parsed.cwd !== "string") {
    throw new Error(`会话头不合法: ${first.slice(0, 120)}`);
  }
  return parsed;
}

function expectedPaths(header) {
  return {
    project: projectKey(header.cwd),
    session: encodeSegment(header.id),
  };
}

function atomicWriteJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function verifyWebList() {
  const payload = {
    type: "client-request",
    rpcId: `migration-verify-${crypto.randomUUID()}`,
    method: "session.list",
    payload: {},
  };
  const r = await fetch(`http://127.0.0.1:${WEB_PORT}/api/session.list`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error(`session.list HTTP ${r.status}`);
  const body = await r.json();
  const items = body?.result?.value?.items;
  if (!Array.isArray(items)) throw new Error(`session.list 响应不合法: ${JSON.stringify(body).slice(0, 200)}`);
  return items;
}

function runMigration(dryRun) {
  if (!fs.existsSync(SRC_ROOT)) throw new Error(`源根不存在: ${SRC_ROOT}`);
  const artifacts = scanArtifacts(SRC_ROOT).filter((a) => a.kind === "zstd");
  const records = [];
  const summary = { scanned: artifacts.length, migrated: 0, skippedDuplicate: 0, failed: 0 };
  const errors = [];

  for (const artifact of artifacts) {
    const source = artifact.file;
    const rel = `${artifact.project}/${artifact.session}`;
    let buf;
    let header;
    try {
      buf = decompressZstd(source);
      header = parseHeader(buf);
    } catch (error) {
      summary.failed++;
      errors.push({ rel, error: String(error) });
      if (!dryRun) throw new Error(`源会话损坏,已中止(避免半迁移): ${rel}: ${error}`);
      records.push({ rel, status: "invalid-source", error: String(error) });
      continue;
    }

    const expected = expectedPaths(header);
    if (artifact.project !== expected.project || artifact.session !== expected.session) {
      const msg = `目录与 header 不匹配: ${artifact.project}/${artifact.session} != ${expected.project}/${expected.session}`;
      summary.failed++;
      errors.push({ rel, error: msg });
      if (!dryRun) throw new Error(msg);
      records.push({ rel, id: header.id, cwd: header.cwd, status: "path-mismatch", error: msg });
      continue;
    }

    const destDir = path.join(DST_ROOT, expected.project, expected.session);
    const destFile = path.join(destDir, "session.jsonl");
    if (fs.existsSync(destFile)) {
      summary.skippedDuplicate++;
      records.push({
        id: header.id,
        cwd: header.cwd,
        source,
        dest: destFile,
        status: "skipped-duplicate",
        reason: "sessions-workflow 已有同 id 会话,保留新根版本;旧 zstd 原样保留",
      });
      continue;
    }

    const record = {
      id: header.id,
      cwd: header.cwd,
      source,
      dest: destFile,
      status: dryRun ? "planned" : "migrated",
      bytes: buf.length,
    };
    records.push(record);

    if (!dryRun) {
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      const tmp = path.join(destDir, `.session.jsonl.migrate-${process.pid}`);
      try {
        fs.writeFileSync(tmp, buf, { mode: 0o600, flag: "wx" });
        fs.renameSync(tmp, destFile);
        fs.chmodSync(destFile, 0o600);
        summary.migrated++;
      } catch (error) {
        summary.failed++;
        errors.push({ rel, error: String(error) });
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw error;
      }
    }
  }

  const manifest = {
    unit: "dsh-session-history-migration",
    version: 1,
    createdAt: new Date().toISOString(),
    sourceRoot: SRC_ROOT,
    destRoot: DST_ROOT,
    mode: dryRun ? "dry-run" : "executed",
    summary,
    errors,
    records,
  };
  if (!dryRun) atomicWriteJson(MANIFEST_PATH, manifest);

  console.log(`源根: ${SRC_ROOT}`);
  console.log(`目标根: ${DST_ROOT}`);
  console.log(`扫描: ${summary.scanned} 个旧会话;计划迁移: ${records.filter((r) => r.status === "planned" || r.status === "migrated").length}`);
  console.log(`跳过重复: ${summary.skippedDuplicate};失败: ${summary.failed}`);
  if (dryRun) {
    console.log("DRY-RUN:未写任何文件。");
  } else {
    console.log(`清单: ${MANIFEST_PATH}`);
  }
  return manifest;
}

function listPlainSessionHeaders() {
  const out = [];
  if (!fs.existsSync(DST_ROOT)) return out;
  for (const proj of fs.readdirSync(DST_ROOT, { withFileTypes: true })) {
    if (!proj.isDirectory()) continue;
    const projDir = path.join(DST_ROOT, proj.name);
    for (const session of fs.readdirSync(projDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const file = path.join(projDir, session.name, "session.jsonl");
      if (!fs.existsSync(file)) continue;
      const firstLine = fs.readFileSync(file, "utf8").split("\n", 1)[0];
      try {
        const parsed = JSON.parse(firstLine);
        if (parsed?.type === "session" && typeof parsed.id === "string" && typeof parsed.cwd === "string") {
          out.push({
            id: parsed.id,
            cwd: parsed.cwd,
            createdAt: parsed.createdAt ?? 0,
            file,
          });
        }
      } catch {
        // 单个文件头损坏交给 DSH 自己的 startup 校验报错;这里不吞掉整个重建。
        throw new Error(`会话头无法解析: ${file}`);
      }
    }
  }
  return out;
}

function canonicalExisting(cwd) {
  try {
    return fs.realpathSync(cwd);
  } catch {
    return undefined;
  }
}

function prepareReindex() {
  const dryRun = args.includes("--dry-run");
  const fullBootstrap = args.includes("--full-bootstrap");
  if (!fs.existsSync(WORKSPACE_PATH)) throw new Error(`workspace.json 不存在: ${WORKSPACE_PATH}`);
  const original = fs.readFileSync(WORKSPACE_PATH, "utf8");
  const data = JSON.parse(original);
  const headers = listPlainSessionHeaders();
  const backup = `${WORKSPACE_PATH}.before-reindex-${new Date().toISOString().replace(/[:.]/g, "-")}`;

  if (fullBootstrap) {
    if (data?.global?.initialized !== true) {
      console.log(`无需处理: workspace.json global.initialized 当前=${String(data?.global?.initialized)}`);
      return;
    }
    data.global.initialized = false;
    if (dryRun) {
      console.log("DRY-RUN(完整 bootstrap): 会将 global.initialized 置为 false;下次 dsh web 启动时重建全部 workspace 分组。");
      return;
    }
    fs.writeFileSync(backup, original, { mode: 0o600 });
    atomicWriteJson(WORKSPACE_PATH, data);
    console.log(`已备份: ${backup}`);
    console.log(`已将 ${WORKSPACE_PATH} 的 global.initialized 置为 false。`);
    console.log("下次 dsh web 启动时会用 sessionPersistence.list() 重建 workspace 会话索引。");
    return;
  }

  const canonicalWorkspacePaths = new Map();
  for (const [workspaceId, record] of Object.entries(data?.tables?.workspaces || {})) {
    const canonical = canonicalExisting(record.path);
    if (canonical !== undefined) canonicalWorkspacePaths.set(canonical, workspaceId);
  }

  const sessionsByCanonicalPath = new Map();
  for (const header of headers) {
    const canonical = canonicalExisting(header.cwd);
    if (canonical === undefined) continue;
    const list = sessionsByCanonicalPath.get(canonical) || [];
    list.push(header);
    sessionsByCanonicalPath.set(canonical, list);
  }

  const changes = [];
  for (const [workspaceId, record] of Object.entries(data?.tables?.workspaces || {})) {
    const canonical = canonicalExisting(record.path);
    if (canonical === undefined) continue;
    const group = sessionsByCanonicalPath.get(canonical) || [];
    group.sort((a, b) => (b.createdAt - a.createdAt) || String(a.id).localeCompare(String(b.id)));
    const ids = group.map((h) => h.id);
    const current = Array.isArray(record.sessionIds) ? record.sessionIds : [];
    const same = ids.length === current.length && ids.every((id, index) => id === current[index]);
    if (!same) {
      changes.push({ workspaceId, path: record.path, before: current, after: ids });
      record.sessionIds = ids;
      record.updatedAt = new Date().toISOString();
    }
  }

  if (changes.length === 0) {
    console.log("现有 workspace 的会话索引已经与 sessions-workflow 根一致,无需修改。");
    return;
  }

  for (const change of changes) {
    console.log(`workspace ${change.workspaceId} (${change.path})`);
    console.log(`  before(${change.before.length}): ${change.before.join(", ")}`);
    console.log(`  after(${change.after.length}): ${change.after.join(", ")}`);
  }

  if (dryRun) {
    console.log("DRY-RUN: 未写 workspace.json。");
    return;
  }
  fs.writeFileSync(backup, original, { mode: 0o600 });
  atomicWriteJson(WORKSPACE_PATH, data);
  console.log(`已备份: ${backup}`);
  console.log("已更新 workspace.json。重启 dsh web 后分组即恢复。");
}

try {
  if (mode === "prepare-reindex") {
    prepareReindex();
  } else if (mode === "dry-run" || mode === "execute") {
    const manifest = runMigration(mode === "dry-run");
    if (verifyWeb && mode === "execute") {
      const items = await verifyWebList();
      const ids = new Set(items.map((i) => i.sessionId));
      const migratedIds = manifest.records.filter((r) => r.status === "migrated").map((r) => r.id);
      const visibleMigrated = migratedIds.filter((id) => ids.has(id));
      console.log(`\n3080 session.list 可见 ${items.length} 个会话;本次迁移 ${migratedIds.length} 个,已可见 ${visibleMigrated.length} 个。`);
      const missing = migratedIds.filter((id) => !ids.has(id));
      if (missing.length > 0) console.log(`暂未出现在列表中的 id: ${missing.join(", ")}`);
    }
  }
} catch (error) {
  console.error(`❌ ${error.message}`);
  process.exit(1);
}
