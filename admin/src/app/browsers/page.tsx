import { redirect } from "next/navigation";

/** The page's old address: it is Remote Control now. */
export default function BrowsersPage() {
  redirect("/remote-control");
}
