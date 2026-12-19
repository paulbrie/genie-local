# The voice call in the admin (part 1: everything but the voice)

A **Talk** button on the Chief of Staff page starts a spoken conversation with the factory, in the browser: you ask
for the factory's state, a thread read to you, a reply posted in a thread, a task opened; the voice answers in short
French (or English) sentences and your page shows the thread you talk about. It uses the same tools as the Claude
connector (docs/voice-mcp.md), run by your own page with your session, and the same rules: it never answers a
decision, and each reply or task is read back to you and posted only after your yes. How it works: AGENTS.md, "The
voice call in the admin".

**Part 1** (this build) is everything on the server and the page, with a stand-in in place of the voice: no
ElevenLabs account, no key, no call to any outside service, no spending. On the live server the Talk button stays
hidden until part 2 is set up, and a call is refused in words ("Voice calls aren't set up on this server yet…").
**Part 2** brings the voice: ElevenLabs' agent in the browser (WebRTC), set up with you.

## Who sees it, and the switches

- Only **the owner** (the Claude connector's owner, `npm run -s mcp -- owner set <email>`), signed in with Google
  through Genie, an enabled admin of Settings → Users. Not another admin, not a member, not the shared password login.
- Two switches, both needed: the admin's environment `VOICE_CALL=on` (in the unit, as `MCP=off` is), and the
  owner's switch in the database:

```sh
cd /opt/project/admin
npm run -s voice -- status               # the switch, the owner, the provider, the caps, the minutes used
npm run -s voice -- on                   # (or off) the owner's switch
npm run -s voice -- cap --day 30 --month 700   # minutes in 24 hours and in 30 days
npm run -s voice -- calls                # the latest calls: when, how long, tool calls, writes, how it ended
```

Off: the routes answer 404 and the button isn't drawn. Before migration 0053 they answer "not ready".

## A call

- **Start**: Talk, then (the first time in a browser) the consent line below and "Start the call". One call at a
  time: in another tab of the same browser Talk is greyed while the call goes on; from another browser a second call
  is refused, saying when the first started, with a button to end that one.
- **Talking**: « Quel est l'état de l'usine ? », « Lis-moi le fil 12 », « Réponds dans le fil 12 : oui, vas-y. »,
  « Crée une tâche pour Portail : … », « Montre-moi le fil 12 », « Où en sont mes tâches ? » (the connector's
  sentences, docs/voice-mcp.md). FR / EN in the panel switches the language.
- **A write**: the voice reads it back (« Je poste dans le fil T-12 : « oui, vas-y ». Je confirme ? ») and the panel
  shows the exact text with **Post** / **Cancel**. Nothing is posted until you say yes or press Post, within 2
  minutes. The message is yours, marked "by voice · in the admin" on the page; the Chief of Staff reads it as a request
  from you that approves nothing (`cos -- chat read` says so).
- **Limits**: 10 replies and tasks by voice in 10 minutes (the page allows 30), 1,000 characters each, 60 tool calls a
  minute; a call lasts 15 minutes at most and ends after 60 seconds of silence, or 30 seconds hidden on a phone; the
  day's and the month's minutes (30 and 700 unless changed) refuse a new call past them.
- **The panel**: a dock at the bottom right on a computer, a sheet over the chat bar on a phone; Mute, End call, the
  time, what was said (a log), the state in words. The header's clock hides and shows it; the call goes on either way,
  and a write to confirm always shows it. Dictation waits while a call is on.

## Projects closed to voice

The payroll project (`evoplayground`, and its old name `omv-prototype`) is closed to voice by default: its threads are
named by number only, read on the page, and replies and tasks there are refused in words. The same list applies to
the Claude connector. `npm run -s mcp -- closed list|add|remove <project>` (docs/voice-mcp.md).

## Privacy (once part 2 is on)

The consent line, shown before the first call and kept in the panel's foot:

> During a call your voice and what is read to you go to ElevenLabs and to Anthropic's Claude. ElevenLabs keeps the
> recording and transcript 1 day. The admin keeps the transcript's text only if you post it.

What leaves the server during a call: your voice; every sentence read to you; the tools' answers (project names,
thread titles, messages up to 2,000 characters, secrets masked), to ElevenLabs and, through them, to the model.
Nothing of a closed project but its threads' numbers and states. The admin keeps a row per call (when, how long, how
many tool calls and writes, how it ended), an audit row per tool call (of a text written only its SHA-256 and length),
and what you post. ElevenLabs keeps conversations without limit unless told otherwise: part 2 sets 1 day. Their
zero-retention mode and EU data residency are on their Enterprise plan only.

## What part 2 needs (each a decision of yours)

1. **An ElevenLabs account** and a plan (spending): their Agents pricing on 2026-12-19 was Free 15 minutes a month,
   Starter $6 for 75, Creator $22 for 275, Pro $99 for 1,238, then $0.08 a minute; the model is billed apart.
2. **Its API key**, accepting their terms. It will be kept in the database encrypted with the admin's own key
   (`voice_settings.api_key_enc`, AES-256-GCM as the projects' git and Vercel tokens), set by a CLI command reading it
   from stdin, never printed, never sent to a browser: the browser only gets a token for one call.
3. **The agent**, made by a script from a configuration in this repository (its prompt, the tools, Claude as its
   model, French with English, private, retention 1 day), so nothing is set by hand in their dashboard but the
   account, the plan and the key.
4. A first call with you, on a computer and on your phone.

**Cost, as estimates** (not measured): 20 minutes a day is about 600 minutes a month: Creator $22 plus 325 × $0.08 =
$48, plus about $12 to $36 of the model, so roughly $60 to $85 a month. Nothing is spent without a call; the caps
above bound it.

No Anthropic key is needed: Claude runs at ElevenLabs.

## Not known until part 2

Voice quality; how well French recognition takes thread numbers and project names; Safari on an iPhone; a locked
phone; real latency; their bill.
