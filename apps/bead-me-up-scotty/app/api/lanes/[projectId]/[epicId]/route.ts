import { z } from "zod";
import { laneStatus, laneAct, LaneError } from "@/lib/lanes";
import { ok, fail } from "@/lib/api";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ projectId: string; epicId: string }> };

const actSchema = z.object({
  action: z.enum(["init", "split", "execute", "integrate", "close", "verify", "final-review", "finalize", "stop", "custom", "roles-set", "roles-list", "roles-apply", "review", "split-apply", "open-3080"]),
  taskId: z.string().optional(),
  runId: z.string().optional(),
  spec: z.string().optional(),
  verify: z.string().optional(),
  verifyCommand: z.string().optional(),
  commitSha: z.string().optional(),
  reason: z.string().optional(),
  prompt: z.string().optional(),
  role: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  roles: z.record(z.string(), z.object({ provider: z.string(), model: z.string(), effort: z.string().optional() })).optional(),
});

export async function GET(_req: Request, { params }: Ctx) {
  try {
    const { projectId, epicId } = await params;
    return ok(await laneStatus(projectId, epicId));
  } catch (e) {
    return fail(e instanceof LaneError ? e : e);
  }
}

export async function POST(req: Request, { params }: Ctx) {
  try {
    const { projectId, epicId } = await params;
    const body = actSchema.parse(await req.json());
    return ok(await laneAct(projectId, epicId, body));
  } catch (e) {
    return fail(e instanceof LaneError ? e : e);
  }
}
