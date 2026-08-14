#!/usr/bin/env node
/**
 * dsh-lane-metrics — 聚合 DSH session JSONL 的 usage 与 model 审计数据。
 * 数据源:$DSH_HOME/sessions/<projectKey(cwd 编码)>/session-<id>/session.jsonl(.zstd)
 *
 * 用法:
 *   node scripts/dsh-lane-metrics.mjs <cwd>          # 该 worktree 全部会话
 *   node scripts/dsh-lane-metrics.mjs <cwd> --since 2026-08-14T19:00:00Z
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const cwd = process.argv[2];
if (!cwd) { console.error("用法: node dsh-lane-metrics.mjs <cwd> [--since ISO]"); process.exit(2); }
const sinceI = process.argv.indexOf("--since");
const since = sinceI >= 0 ? Date.parse(process.argv[sinceI + 1]) : 0;

const sessionsRoot = path.join(process.env.DSH_HOME || path.join(process.env.HOME, ".dsh"), "sessions");
const projectKey = `--${cwd.replace(/^\//, "").split("/").join("-")}--`;
const projectDir = path.join(sessionsRoot, projectKey);
if (!fs.existsSync(projectDir)) { console.error(`无会话目录:${projectDir}`); process.exit(1); }

function readJsonl(file) {
  const raw = file.endsWith(".zstd")
    ? spawnSync("zstd", ["-dc", file], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }).stdout
    : fs.readFileSync(file, "utf8");
  const events = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch (_e) { /* skip torn */ }
  }
  return events;
}

const sessions = [];
for (const dir of fs.readdirSync(projectDir)) {
  const base = path.join(projectDir, dir);
  const file = fs.existsSync(path.join(base, "session.jsonl.zstd"))
    ? path.join(base, "session.jsonl.zstd")
    : fs.existsSync(path.join(base, "session.jsonl")) ? path.join(base, "session.jsonl") : null;
  if (!file) continue;
  const events = readJsonl(file);
  const header = events.find((e) => e.type === "session");
  if (!header || header.createdAt < since) continue;
  const models = new Map();
  for (const e of events) {
    if (e.type === "request/header") {
      const hc = e.data?.header?.config;
      const provider = hc?.provider ?? e.data?.provider;
      const model = hc?.model ?? e.data?.model;
      if (model) {
        const key = `${provider ?? "?"}/${model}`;
        models.set(key, (models.get(key) || 0) + 1);
      }
    }
  }
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, chunks: 0 };
  for (const e of events) {
    const u = e.data?.chunk?.usage;
    if (e.type === "assistant/chunk" && u) {
      usage.inputTokens += u.inputTokens || 0;
      usage.outputTokens += u.outputTokens || 0;
      usage.cacheReadTokens += u.cacheReadTokens || 0;
      usage.chunks++;
    }
  }
  sessions.push({ id: dir.replace(/^session-/, ""), createdAt: new Date(header.createdAt).toISOString(), models: Object.fromEntries(models), usage });
}

const totals = sessions.reduce((acc, s) => {
  acc.inputTokens += s.usage.inputTokens;
  acc.outputTokens += s.usage.outputTokens;
  acc.cacheReadTokens += s.usage.cacheReadTokens;
  return acc;
}, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });

const hitRate = totals.inputTokens + totals.cacheReadTokens > 0
  ? totals.cacheReadTokens / (totals.inputTokens + totals.cacheReadTokens)
  : 0;

console.log(JSON.stringify({
  projectKey,
  sessions: sessions.length,
  totals: {
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheHitRate: Number(hitRate.toFixed(4)),
  },
  bySession: sessions.map((s) => ({
    id: s.id.slice(0, 8),
    createdAt: s.createdAt,
    models: s.models,
    usage: s.usage,
  })),
}, null, 2));
