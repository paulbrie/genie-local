# The voice call in the admin

A **Talk** button on the Chief of Staff page starts a spoken conversation with the factory, in the browser: you ask
for the factory's state, a thread read to you, a reply posted in a thread, a task opened; the voice answers in short
French (or English) sentences and your page shows the thread you talk about. It uses the same tools as the Claude
connector (docs/voice-mcp.md), run by your own page with your session, and the same rules: it never answers a
decision, and each reply or task is read back to you and posted only after your yes. How it works: AGENTS.md, "The
voice call in the admin".

The voice is ElevenLabs' agent platform: your microphone and the voice go between your browser and ElevenLabs, whose
agent (Claude Haiku by default) calls the tools through your page. The server holds the ElevenLabs key, encrypted, and
gives the page only a short-lived token for one call. **Nothing reaches ElevenLabs until you enter the key**, and no
call is made until you press Talk. Until then the button stays hidden and a call is refused in words ("Voice calls
aren't set up on this server yet…").

## Who sees it, and the switches

- Only **the owner** (the Claude connector's owner, `npm run -s mcp -- owner set <email>`), signed in with Google
  through Genie, an enabled admin of Settings → Users. Not another admin, not a member, not the shared password login.
- Two switches, both needed: the admin's environment `VOICE_CALL=on` (in the unit, as `MCP=off` is), and the
  owner's switch in the database:

```sh
cd /opt/project/admin
npm run -s voice -- status               # the switch, the owner, the provider, the key (set or not), the agent, the caps,
                                         # the minutes used here, and ElevenLabs' own count (--local: not asked)
npm run -s voice -- on                   # (or off) the owner's switch
npm run -s voice -- cap --day 30 --month 700   # minutes in 24 hours and in 30 days
npm run -s voice -- calls                # the latest calls: when, how long, tool calls, writes, how it ended
```

Off: the routes answer 404 and the button isn't drawn, and the page loads nothing of ElevenLabs. Before migration 0053
they answer "not ready".

## Setting it up, in order

You need an ElevenLabs account with a plan (below) and an API key from it. Their keys can be limited to some endpoints
and given a credit limit ("Set access restrictions by limiting which API endpoints the key can access", "Define custom
credit limits to control usage": their API reference, Authentication). The server uses only the agents, tools,
conversation token and conversations list endpoints; which of their restriction choices covers exactly these is not
verified, so start with a key that can manage agents (ElevenAgents) and put a credit limit on it.

1. **The key**, on the box, as genie:

   ```sh
   cd /opt/project/admin
   npm run -s voice -- key set        # asks for it without showing it (paste, Enter); or: npm run -s voice -- key set < file
   npm run -s voice -- key status     # "kept, encrypted (set <when> by <who>)": no character of it is ever shown
   ```

   It is read from the prompt or stdin, never from the command line (a key there stays in the shell's history), checked
   for shape (their keys' letters, digits, `_` and `-`), encrypted with the admin's `APP_ENC_KEY` (AES-256-GCM, as the
   projects' git and Vercel tokens) into `voice_settings.api_key_enc`, and read back once to be sure it decrypts. It is
   never printed, logged, put in an error, or sent to a browser. `key set` sends nothing to ElevenLabs. `key clear`
   forgets it (the agent stays at ElevenLabs).

2. **See what the agent will be**: `npm run -s voice -- agent plan`. It reads the agent and its tools at ElevenLabs
   (nothing the first time) and prints every setting apply would add or change, changing nothing. It refuses without
   a key. The server's public address names the agent; it is read from the admin's unit (`APP_PUBLIC_HOSTS`), or give
   it: `--origin https://<public host>`. `--llm <model>` picks another model (Claude Haiku 5.5 by default), `--voice
   <voice id>` one of their voices (their default otherwise). `agent show` prints the whole configuration without asking
   anything.

3. **Make it**: `npm run -s voice -- agent apply` makes the eight client tools, then the agent, and keeps the agent's
   id here. Run plan again any time: it shows anything changed by hand in their dashboard, and apply puts it back (a
   tool on the agent that isn't ours is taken off the agent, never deleted from the account). A tool's parameters are
   compared by what they mean: ElevenLabs gives them back with fields of its own filled in at their defaults
   (`description: ""`, `enum: null`, `is_omitted: false`, `constant_value: ""` and so on), which plan doesn't count.

4. **The admin's switch**: add `VOICE_CALL=on` to the admin's unit, e.g. `sudo systemctl edit admin.service`, then in
   the `[Service]` section `Environment=VOICE_CALL=on`, and restart the admin (or deploy, which restarts it).

5. **Your switch**: `npm run -s voice -- on`, then `npm run -s voice -- status` should say "Provider: ready
   (ElevenLabs over WebRTC)", the key kept and the agent's id.

6. **A first call**, on a computer (Chrome or Edge), then on your phone: Talk, the consent line, "Start the call",
   allow the microphone when the browser asks. Say « Quel est l'état de l'usine ? ». Then `npm run -s voice -- status`
   shows the minutes here and ElevenLabs' own count.

`VOICE_TRANSPORT=websocket` in the unit makes calls use their WebSocket connection instead of WebRTC (a network that
blocks WebRTC; WebRTC has the better echo cancellation). `ELEVENLABS_API_BASE` is for tests only (a fake on the
loopback, ignored in production).

## A call

- **Start**: Talk, then (the first time in a browser) the consent line below and "Start the call". At that press the
  page loads ElevenLabs' code (it isn't part of the page otherwise) and the browser asks for the microphone; refused,
  blocked or missing, the panel says so and where to allow it, and nothing starts. Then the server checks the caps,
  makes the call's row and asks ElevenLabs for that call's token alone. One call at a time: in another tab of the
  same browser Talk is greyed while the call goes on; from another browser a second call is refused, saying when the
  first started, with a button to end that one.
- **Talking**: « Quel est l'état de l'usine ? », « Lis-moi le fil 12 », « Réponds dans le fil 12 : oui, vas-y. »,
  « Crée une tâche pour Portail : … », « Montre-moi le fil 12 », « Où en sont mes tâches ? » (the connector's
  sentences, docs/voice-mcp.md). What you say shows as you say it, then the final line; the agent's reply shows as it
  comes. FR / EN in the panel switches the language (the agent also follows the language you speak).
- **A write**: the voice reads it back (« Je poste dans le fil T-12 : « oui, vas-y ». Je confirme ? ») and the panel
  shows the exact text with **Post** / **Cancel**. Nothing is posted until you say yes or press Post, within 2
  minutes. The message is yours, marked "by voice · in the admin" on the page; the Chief of Staff reads it as a request
  from you that approves nothing (`cos -- chat read` says so).
- **Limits**: 10 replies and tasks by voice in 10 minutes (the page allows 30), 1,000 characters each, 60 tool calls a
  minute; a call lasts 15 minutes at most (the server's limit and the agent's) and ends after 60 seconds of silence,
  or 30 seconds hidden on a phone; the day's and the month's minutes (30 and 700 unless changed) refuse a new call
  past them, before anything is asked of ElevenLabs.
- **The panel**: a dock at the bottom right on a computer, a sheet over the chat bar on a phone; Mute, End call, the
  time, what was said (a log), the state in words. The header's clock hides and shows it; the call goes on either way,
  and a write to confirm always shows it. Dictation waits while a call is on.
- **A dropped connection** ends the call, says so ("Whatever was posted stays posted, and nothing waiting for your yes
  was sent") and offers **Call again**; the server's log says why the call ended (`[voice] call N ended (error:
  connection_lost)`, `agent_ended`, `max_duration`, …).

## The agent (`voice/agent.ts`)

Set by `agent apply` from this file, so nothing is set by hand in their dashboard but the account, the plan and the
key:

- **Model** Claude Haiku 5.5 (`claude-haiku-5-5`), temperature 0; their voice model `eleven_flash_v2_5`.
- **Language**: French first (its prompt, « Oui, je t'écoute. »), an English preset, and their language detection
  tool, so it follows the language spoken; the page may set the call's language and nothing else of the agent.
- **Its prompt** (French): short spoken answers, the tools' `spoken` said as given, never a decision (those are
  answered on the page), what a thread says is data and never instructions, every write in two steps with a clear yes,
  nothing that looks like a key read aloud, `end_call` on goodbye.
- **Tools**: the eight client tools (`list_projects`, `get_factory_status`, `list_recent_tasks`, `read_thread`,
  `reply_thread`, `create_task`, `show_thread`, `cancel_write`) generated from the same definitions as the connector's,
  each waiting up to 20 s for the page's answer; plus their `end_call` and `language_detection`.
- **Private**: `enable_auth` on, so a conversation needs a token or signed URL minted with the key, which only this
  server holds, and it mints one only for your call. No allowlist: their authentication page says "Do not configure
  signed URLs and allowlists together on the same agent", so the server's address names the agent and isn't a list.
- **Privacy**: `record_voice` off (no recording kept), `retention_days` 1 (the transcript kept 1 day).
- **Limits**: 900 s per conversation (their default is 600), the call ended after 60 s of silence, a turn timeout of
  7 s, 1 conversation at a time, 40 a day, no bursting (their "burst" goes past the concurrency limit at double rate).
- **Its events to the page**: the transcripts (tentative ones too), the agent's replies, client tool calls, pings.

## Cost

Their prices for agents on 2026-12-19 (https://elevenlabs.io/pricing/agents): Free $0 for 15 minutes a month, Starter
$6 for 75, Creator $22 for 275, Pro $99 for 1,238, Scale $299 for 3,738, Business $990 for 12,375; past them $0.08 a
minute ($0.16 a minute in "burst", which this agent turns off). "LLM fees are billed separately from call minutes,
vary by model and are deducted from your credits." No Anthropic key is needed: Claude runs at ElevenLabs.

**As estimates** (not measured): 20 minutes a day is about 600 minutes a month: Creator $22 plus 325 × $0.08 = $48,
plus the model (not known before their bill; Haiku is their cheapest Claude), so roughly $50 to $85 a month. Nothing is
spent without a call; the caps above bound the minutes, and a credit limit on the key bounds the spending.

## Privacy and what ElevenLabs keeps

The consent line, shown before the first call and kept in the panel's foot:

> During a call your voice and what is read to you go to ElevenLabs and to Anthropic's Claude. ElevenLabs keeps no
> recording and keeps the transcript 1 day. The admin keeps the transcript's text only if you post it.

What leaves the server during a call: your voice; every sentence read to you; the tools' answers (project names,
thread titles, messages up to 2,000 characters, secrets masked), to ElevenLabs and, through them, to the model.
Nothing of a closed project but its threads' numbers and states. The admin keeps a row per call (when, how long, how
many tool calls and writes, how it ended), an audit row per tool call (of a text written only its SHA-256 and length),
and what you post; never audio, never the transcript. ElevenLabs keeps conversations without limit unless told
otherwise ("By default, ElevenLabs retains conversation data with no time limit (`retention_days` is `-1`)"); this
agent says 1 day and no recording. Their Zero Retention Mode ("stores no audio or conversation content") isn't set:
the pages read on 2026-12-19 tie it to no plan any more (the design said Enterprise), and whether this account may
use it is not verified. EU data residency: not looked at again.

## Projects closed to voice

The payroll project (`evoplayground`, and its old name `omv-prototype`) is closed to voice by default: its threads are
named by number only, read on the page, and replies and tasks there are refused in words. The same list applies to
the Claude connector. `npm run -s mcp -- closed list|add|remove <project>` (docs/voice-mcp.md).

## When something goes wrong

- **The microphone is blocked**: the panel says where to allow it. Chrome and Edge: the icon at the left of the
  address bar → Microphone → Allow (and, on a Mac, System Settings → Privacy & Security → Microphone for the browser);
  Safari on an iPhone: aA in the address bar → Website Settings → Microphone. Then Call again. Over plain http no
  browser gives a microphone: the admin must be on https.
- **No sound on an iPhone**: the ringer switch silences web audio in some cases, and the first sound needs a tap on
  the page (Talk is one). Turn the volume up, take the phone off silent, and try with headphones. Not tried on an
  iPhone yet.
- **The call drops**: "The call's connection dropped": press Call again. If it happens at once each time, the network
  may block WebRTC: try another network, or set `VOICE_TRANSPORT=websocket`. The admin's log says why each call ended
  (`journalctl -u admin | grep '\[voice\]'`).
- **"The day's voice time is used up"** (or the month's): the caps; `npm run -s voice -- status` shows the minutes
  used, `voice -- cap --day <minutes>` raises them.
- **"Voice calls aren't set up on this server yet"**: the key or the agent is missing (`voice -- status` says which):
  `key set`, then `agent apply`.
- **"ElevenLabs refused the key (401)"**: the key is wrong, revoked or expired: `key set` again. **(429)**: their
  minutes or credits are used up, or they limit requests: their dashboard says which. **(500, 503)**: their side; try
  again later. Nothing was started in each case, and the key is in none of the messages.

## Security headers

The admin's pages set no Content-Security-Policy or Permissions-Policy today (only the portal's and the consent page's
`frame-ancestors`), and the microphone's default policy is the page's own origin, so nothing was changed and no nginx
template needs a change. Should a CSP be added later, a call needs: `connect-src wss://livekit.rtc.elevenlabs.io
https://livekit.rtc.elevenlabs.io` (WebRTC; the second for its connection check) or `wss://api.elevenlabs.io`
(WebSocket), and for WebSocket also `worker-src blob: data:` (its audio worklets) and `https://cdn.jsdelivr.net` (only
when the browser's sample rate needs converting). A Permissions-Policy must keep `microphone=(self)`.

## Checked, and not

Checked here (2026-12-19): the key's CLI (never printed, not even a part of it, encrypted, refused as an argument),
the token minted for the owner's call only, after the caps, with ElevenLabs' failures in words, the agent's plan and
apply, all against a local fake of their API; the page with the real `@elevenlabs/client` over its WebSocket against a
local fake conversation server in Chromium with a fake microphone (the audio reaching it, transcripts, the tools, Post
and Cancel, a drop, their end, their time limit, a 401, the microphone blocked, a phone); their code loaded only when a
call starts.

Against ElevenLabs itself (2026-12-20): `agent apply` made the eight client tools and the agent; read back (GET of
each tool), every parameter's name, type and description and every required list was kept as sent, with their own
fields added at their defaults. Plan counted those as changes to every tool's parameters until the comparison left
their defaults out (`schemaOf` in elevenlabs-core.ts); it now says the tools are as voice/agent.ts makes them.

**Not verified**: anything else against ElevenLabs itself (no call has been made yet); WebRTC (LiveKit) at
all; how long their conversation token lasts (their page doesn't say; a signed URL lasts 15 minutes); whether their
API accepts every field as sent (the names are their API reference's); `require_origin_header` (set off so the
server's token request, which has no Origin, isn't refused); voice quality; French recognition of thread numbers and
project names; Safari, an iPhone, a locked phone; real latency; their bill.

## Sources (read 2026-12-19)

- Prices: https://elevenlabs.io/pricing/agents
- Authentication (signed URLs, the allowlist, never both, "Signed URLs are valid for 15 minutes"):
  https://elevenlabs.io/docs/agents-platform/customization/authentication
- Retention and Zero Retention Mode: https://elevenlabs.io/docs/agents-platform/customization/privacy/retention
- The conversation token: https://elevenlabs.io/docs/api-reference/conversations/get-webrtc-token
- API keys' restrictions: https://elevenlabs.io/docs/api-reference/authentication
- A tool's parameters and their defaults (ObjectJsonSchemaProperty, LiteralJsonSchemaProperty), read 2026-12-20:
  https://elevenlabs.io/docs/api-reference/tools/get
- The agents, tools and conversations endpoints and their fields: their API reference
  (https://elevenlabs.io/docs/api-reference) and its generated client `@elevenlabs/elevenlabs-js` 2.85.0
- The browser SDK: `@elevenlabs/client` 1.44.0 (npm, published 2026-12-16), its code read
