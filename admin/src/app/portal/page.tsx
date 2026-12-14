import type { Metadata, Viewport } from "next";

import { PortalApp } from "@/components/portal/portal-app";
import { BASE_PATH } from "@/lib/config";

export const metadata: Metadata = {
  title: "Spiridush Portal",
  description: "Ask for changes to your project and follow them.",
  manifest: `${BASE_PATH}/portal/manifest.webmanifest`,
  robots: { index: false, follow: false },
  // the invitation's token rides in the link's fragment: never sent on, wherever a link in a ticket leads
  referrer: "no-referrer",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

/**
 * /portal: the project portal, for people outside the server (public: src/lib/proxy-rules.ts). The page itself holds
 * nothing: everything comes from /api/portal with the token of the person's invitation link.
 */
export default function PortalPage() {
  return <PortalApp />;
}
