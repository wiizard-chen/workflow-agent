#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PIN = "4a6928a11ee45fb3c26edc945b5ef4dd4f2a9b35";
const sourceRoot = realpathSync(resolve(process.argv[2] || process.cwd()));
const agentHome = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const roots = [...new Set([
  process.env.WF_PI_SUBAGENTS_ROOT,
  join(sourceRoot, ".pi", "git", "github.com", "wiizard-chen", "pi-subagents"),
  join(agentHome, "git", "github.com", "wiizard-chen", "pi-subagents"),
].filter(Boolean).map((value) => resolve(value)))];

let selected;
for (const root of roots) {
  const file = join(root, "src", "api", "project-panes.ts");
  if (!existsSync(file)) continue;
  const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 5_000 });
  if (head.status === 0 && head.stdout.trim() === PIN) {
    selected = { root, file };
    break;
  }
}
if (!selected) throw new Error(`No pi-subagents checkout at exact commit ${PIN}`);

const api = await import(pathToFileURL(selected.file).href);
if (api.PROJECT_PANES_API_VERSION !== 1) throw new Error(`Expected project panes API v1, got ${String(api.PROJECT_PANES_API_VERSION)}`);
for (const name of ["openProjectPane", "getProjectPaneStatus", "closeProjectPane", "readProjectPaneBinding"]) {
  if (typeof api[name] !== "function") throw new Error(`Missing public project pane API function ${name}`);
}
if (String(api.openProjectPane).includes("handleHerdrProjectPaneAction")) {
  throw new Error("Public project pane API unexpectedly aliases the model-facing action handler");
}
console.log(JSON.stringify({ ok: true, commit: PIN, packageRoot: selected.root, apiVersion: 1 }));
