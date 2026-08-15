import { laneRunOutput, LaneError } from "@/lib/lanes";
import { ok, fail } from "@/lib/api";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ projectId: string; epicId: string; runId: string }> };

/** 实时输出:lane run 的 stdout 尾部(轮询用)。 */
export async function GET(_req: Request, { params }: Ctx) {
  try {
    const { projectId, epicId, runId } = await params;
    return ok(await laneRunOutput(projectId, epicId, runId));
  } catch (e) {
    return fail(e instanceof LaneError ? e : e);
  }
}
