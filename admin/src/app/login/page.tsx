import { LoginForm } from "@/components/login-form";
import { genieIdentity } from "@/lib/genie-sso";
import { signInReturn } from "@/lib/mcp/paths";

export const dynamic = "force-dynamic";

/** /login: Sign in with Google (through Genie) when this server is set up for it, and the emergency password login. */
export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string; next?: string }> }) {
  const { error, next } = await searchParams;
  // (Sign in with Genie comes back to `next` only when it is the Claude connector's consent page)
  const genieNext = signInReturn(typeof next === "string" ? next : null);
  return <LoginForm genie={genieIdentity() !== null} genieError={typeof error === "string" ? error : null} genieNext={genieNext} />;
}
