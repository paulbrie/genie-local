import { attachRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/**
 * A picture or a video for the chat, from whoever is signed in: `{ name, size }` → 201 `{ id, partSize, parts }`; the
 * bytes follow in parts (./[id]/parts/[n]), then ./[id]/complete. Its type comes from its bytes (src/lib/chief/attach-api.ts).
 */
export const POST = (req: Request) => attachRoutes().create(req);
