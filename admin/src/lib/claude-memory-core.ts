// Pure (tested): two edits to the user's Claude settings (claude-memory.ts applies them at each start): where Claude
// Code keeps its memory on this box, and the project .mcp.json servers approved by name.
//
// The box's managed Claude policy (/etc/claude-code/managed-settings.json, from the genie setup) denies Claude every
// read and write under ~/.claude, to keep it from the login token and the other sessions there; the default memory
// folders, ~/.claude/projects/<project>/memory, are under it, so no session could keep a memory. The CLI takes the
// base of those folders from CLAUDE_CODE_REMOTE_MEMORY_DIR instead when it's set (<base>/projects/<project>/memory,
// the project folders named as under ~/.claude), so the admin sets it in the user's Claude settings, where every
// session reads it (a terminal's, an SSH one, an agent's), and the lock stays as it is.

/** The variable the Claude CLI reads as the base of its memory folders, in place of ~/.claude. */
export const MEMORY_ENV = "CLAUDE_CODE_REMOTE_MEMORY_DIR";

/**
 * ~/.claude/settings.json (its text; null: there is none) with env[MEMORY_ENV] set to `base`, and the base the
 * sessions will use. One set already is kept, whatever it names (someone chose it; ~/.claude itself puts the memory
 * back there). A file that isn't a JSON object is left alone: `error`.
 */
export function withMemoryEnv(text: string | null, base: string): { text: string; changed: boolean; base: string } | { error: string } {
  const parsed = parseSettings(text);
  if ("error" in parsed) return parsed;
  const { settings } = parsed;
  const env = settings.env ?? {};
  if (typeof env !== "object" || env === null || Array.isArray(env)) return { error: "its env isn't an object" };
  const current = (env as Record<string, unknown>)[MEMORY_ENV];
  if (typeof current === "string" && current.trim()) return { text: text ?? "", changed: false, base: current };
  const next = { ...settings, env: { ...env, [MEMORY_ENV]: base } };
  return { text: `${JSON.stringify(next, null, 2)}\n`, changed: true, base };
}

/** ~/.claude/settings.json's text as a JSON object (none: empty), or why it can't be read as one. */
function parseSettings(text: string | null): { settings: Record<string, unknown> } | { error: string } {
  if (text === null || !text.trim()) return { settings: {} };
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return { error: "it isn't valid JSON" };
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return { error: "it isn't a JSON object" };
  return { settings: settings as Record<string, unknown> };
}

function stringList(settings: Record<string, unknown>, key: string): string[] | { error: string } {
  const v = settings[key] ?? [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return { error: `its ${key} isn't a list of names` };
  return v as string[];
}

/**
 * ~/.claude/settings.json (its text; null: there is none) with the project .mcp.json servers called `names` approved
 * (enabledMcpjsonServers), and which were added. The CLI loads a project's .mcp.json servers only once someone has
 * said yes to them, in a dialog at the start of a session; an agent the admin starts has nobody at its keyboard, so
 * on a fresh box it would work without local-genie. One refused by name (disabledMcpjsonServers) stays refused, and
 * with enableAllProjectMcpServers on there is nothing to add. A file that isn't a JSON object is left alone: `error`.
 */
export function withMcpApproval(text: string | null, names: string[]): { text: string; changed: boolean; added: string[] } | { error: string } {
  const parsed = parseSettings(text);
  if ("error" in parsed) return parsed;
  const { settings } = parsed;
  const same = { text: text ?? "", changed: false, added: [] as string[] };
  if (settings.enableAllProjectMcpServers === true) return same;
  const enabled = stringList(settings, "enabledMcpjsonServers");
  if ("error" in enabled) return enabled;
  const disabled = stringList(settings, "disabledMcpjsonServers");
  if ("error" in disabled) return disabled;
  const added = [...new Set(names)].filter((n) => !enabled.includes(n) && !disabled.includes(n));
  if (!added.length) return same;
  const next = { ...settings, enabledMcpjsonServers: [...enabled, ...added] };
  return { text: `${JSON.stringify(next, null, 2)}\n`, changed: true, added };
}

/** The repo's .mcp.json entry for the local-genie MCP server (tools/local-genie-mcp), as deploy/install.sh writes it. */
export const LOCAL_GENIE = "local-genie";

/**
 * The repo's .mcp.json (its text; null: there is none) with local-genie registered as `node <serverPath>` when it isn't
 * yet: a box provisioned by the genie manager has that file with the genie-* servers before install.sh runs, which
 * leaves a file it finds as it is, so its agents had no local-genie. One registered, however, is kept as it is. A file
 * that isn't a JSON object is left alone: `error`.
 */
export function withLocalGenie(text: string | null, serverPath: string): { text: string; changed: boolean } | { error: string } {
  const parsed = parseSettings(text);
  if ("error" in parsed) return parsed;
  const servers = parsed.settings.mcpServers ?? {};
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return { error: "its mcpServers isn't an object" };
  if (LOCAL_GENIE in servers) return { text: text ?? "", changed: false };
  const next = { ...parsed.settings, mcpServers: { ...servers, [LOCAL_GENIE]: { command: "node", args: [serverPath] } } };
  return { text: `${JSON.stringify(next, null, 2)}\n`, changed: true };
}
