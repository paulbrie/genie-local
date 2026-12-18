# The Claude connector (step 1: it reads)

A custom connector for your Claude app (web, desktop, phone, voice mode) that asks this server about its projects and
the factory's state, and answers in French sentences meant to be read aloud. Step 1 only reads: nothing it does starts,
changes or approves anything. How it works: AGENTS.md, "The Claude connector".

## Set it up (once, on the server, after the deploy that brings migration 0050)

```sh
cd /opt/project/admin
npm run -s mcp -- owner set you@example.com   # the only person who may connect Claude: you, as in Settings → Users
npm run -s mcp -- client create               # prints the Client ID and the Server URL
```

The owner must be an enabled **admin** in Settings → Users, and you approve the connection signed in with **Google
(Sign in with Genie)**: the shared password login is refused.

## Add it in Claude

1. Claude (claude.ai on the web is the simplest) → Settings → Connectors → **Add custom connector**.
2. Name: anything ("Spiridush factory"). URL: `https://<this server's public host>/admin/api/mcp` (what `client
   create` printed as Server URL).
3. Advanced settings: **OAuth Client ID** = the `mcpc_…` id `client create` printed; no client secret.
4. Connect. A page of this server opens: sign in with Google if asked, check it names Claude and `claude.ai`, then
   **Approve**. You land back in Claude, connected. The connector then shows in the app on your phone too.

If Claude says it can't find the authorization server, tell the Chief of Staff: one nginx line is the fix (the
metadata lives under `/admin`, and Claude may only look at the host's root).

## What to try first

- "Quels projets sont suivis sur mon serveur ?" (`list_projects`)
- "Quel est l'état de l'usine ?" (`get_factory_status`: the Chief of Staff, its threads, decisions waiting, tickets in
  progress, staff at work)
- "Y a-t-il des tâches lancées à la voix ?" (`list_recent_tasks`: none yet; starting tasks by voice is step 2)

Then the same in voice mode on the phone, to hear how the answers sound.

## See, revoke

```sh
npm run -s mcp -- tokens                 # live connections (never a token)
npm run -s mcp -- audit                  # the last tool calls and what was answered
npm run -s mcp -- revoke fam_…           # end one connection (from `tokens`)
npm run -s mcp -- revoke --all           # end them all: Claude must connect again
npm run -s mcp -- client revoke mcpc_…   # retire the client id (then make a new one and re-add the connector)
```

A connection renews itself while Claude uses it (an hour at a time, 60 days at most without use). Making someone else
the owner ends your connections; so does disabling your account or taking away its admin role.
