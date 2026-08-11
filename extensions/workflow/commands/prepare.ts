import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { prepareDelivery, type PrepareDeliveryResult, type DeliveryPrepareDeps } from "../delivery.ts";

export interface PrepareCommandDeps {
  prepare: (repository: string, epicId: string) => PrepareDeliveryResult;
}

export function cmdPrepare(ctx: ExtensionCommandContext, args: string, overrides: Partial<PrepareCommandDeps> = {}): PrepareDeliveryResult[] {
  const epicIds = args.trim().split(/\s+/).filter(Boolean);
  if (epicIds.length !== 1) {
    ctx.ui.notify("用法:/wf prepare <epicId>。prepare 只生成 external delivery manifest 并分配 task，不创建 worktree/pane、不启动 role、不修改 Git。", "error");
    return [];
  }
  const prepare = overrides.prepare ?? ((repository: string, epicId: string) => prepareDelivery({ repository, epicId }));
  try {
    const result = prepare(ctx.cwd, epicIds[0]);
    const m = result.manifest;
    if (result.kind === "failed") {
      ctx.ui.notify(`✗ ${epicIds[0]} prepare 部分失败:${result.error ?? result.manifest.assignment.error ?? "unknown error"}\n` +
        `  manifest:${m.manifestPath}\n  assigned:${m.assignment.assignedTaskIds.join(",") || "none"}\n  pending:${m.assignment.pendingTaskIds.join(",") || "none"}`, "error");
      return [];
    }
    ctx.ui.notify(`${result.reused ? "✓ 已复用" : "✓ 已准备"} delivery ${m.epicId}\n` +
      `  manifest:${m.manifestPath}\n  baseline:${m.baselineHead}\n` +
      `  tasks:${m.assignment.assignedTaskIds.length}/${m.tasks.length} assigned=${m.assignment.assignedTaskIds.join(",")}`, "info");
    return [result];
  } catch (error) {
    ctx.ui.notify(`✗ ${epicIds[0]} prepare 失败:${(error as Error).message}`, "error");
    return [];
  }
}

export { prepareDelivery, prepareDeliveryManifest, deliveryManifestPath, readDeliveryManifest } from "../delivery.ts";
export type { DeliveryManifest, DeliveryTask, PrepareDeliveryResult, DeliveryPrepareDeps } from "../delivery.ts";
