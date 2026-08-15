import { laneModelCatalog } from "@/lib/lanes";
import { ok, fail } from "@/lib/api";

export const dynamic = "force-dynamic";

/** provider/model 目录 + 固定模板,供 lane 面板下拉与一键套用。 */
export async function GET() {
  try {
    return ok(laneModelCatalog());
  } catch (e) {
    return fail(e);
  }
}
