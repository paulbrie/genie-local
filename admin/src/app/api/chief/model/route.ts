import { viewerOfRequest, refreshChief } from "@/lib/chief";
import { switchChiefModel } from "@/lib/chief/model-server";

export async function POST(req: Request) {
  const user = await viewerOfRequest(req);
  if (!user?.admin) return Response.json({ error: "Admin access required." }, { status: user ? 403 : 401 });
  const body = await req.json().catch(() => null);
  try {
    const result = await switchChiefModel(body?.model, typeof body?.fullAccess === "boolean" ? body.fullAccess : undefined);
    refreshChief();
    return Response.json(result);
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : "Could not switch Chief model." }, { status: 422 });
  }
}
