import { NextResponse } from "next/server";

import { BASE_PATH } from "@/lib/config";

/** The portal as an installable web app (Chrome's "Install"): its own window and icon, always the latest page. */
export function GET() {
  return NextResponse.json(
    {
      name: "Spiridush Portal",
      short_name: "Portal",
      description: "Ask for changes to your project and follow them.",
      start_url: `${BASE_PATH}/portal`,
      scope: `${BASE_PATH}/portal`,
      display: "standalone",
      background_color: "#ffffff",
      theme_color: "#ffffff",
      icons: [{ src: `${BASE_PATH}/icon.svg`, sizes: "any", type: "image/svg+xml", purpose: "any" }],
    },
    { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=3600" } },
  );
}
