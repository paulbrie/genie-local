# The Claude connector (step 2: it reads, replies in threads and opens tasks; your page follows)

A custom connector for your Claude app (web, desktop, phone, voice mode) that asks this server about its projects and
the factory's state, reads the Chief of Staff's threads, posts your replies in them and opens tasks, shows the thread
you talk about on your Chief of Staff page, and answers in French sentences meant to be read aloud. It never answers
a decision (a push, a deploy, a mail, a key, a deletion, a setting, a spending): those are answered on the Chief of
Staff page only. How it works: AGENTS.md, "The Claude connector".

## Set it up (once, on the server, after the deploy that brings migration 0050)

```sh
cd /opt/project/admin
npm run -s mcp -- owner set you@example.com   # the only person who may connect Claude: you, as in Settings → Users
npm run -s mcp -- client create               # prints the Client ID and the Server URL
```

The owner must be an enabled **admin** in Settings → Users, and you approve the connection signed in with **Google
(Sign in with Genie)**: the shared password login is refused.

Replying and opening tasks need migration **0052** too (the deploy that brings step 2 runs it). Before it, those two
say "le connecteur n'est pas encore prêt" and post nothing; the rest works as before.

## Add it in Claude

1. Claude (claude.ai on the web is the simplest) → Settings → Connectors → **Add custom connector**.
2. Name: anything ("Spiridush factory"). URL: `https://<this server's public host>/admin/api/mcp` (what `client
   create` printed as Server URL).
3. Advanced settings: **OAuth Client ID** = the `mcpc_…` id `client create` printed; no client secret.
4. Connect. A page of this server opens: sign in with Google if asked, check it names Claude and `claude.ai`, and that
   it says it will "post messages and open tasks as you … it never answers decisions", then **Approve**. You land back
   in Claude, connected. The connector then shows in the app on your phone too.

If Claude says it can't find the authorization server, tell the Chief of Staff: one nginx line is the fix (the
metadata lives under `/admin`, and Claude may only look at the host's root).

## Connected before step 2? Reconnect it

A connection made with step 1 can only read: replying or opening a task answers "Ce branchement de Claude ne peut que
lire. Pour répondre ou ouvrir une tâche, reconnecte le connecteur dans Claude." In Claude: Settings → Connectors → the
connector → **Disconnect**, then **Connect** again and Approve (the page now names the write access). If it still says
so, remove the connector and add it again (same URL and Client ID). `npm run -s mcp -- tokens` says of each connection
"reads only" or "reads and writes".

## What to say (in French), tool by tool

- **The projects** (`list_projects`): « Quels projets sont suivis sur mon serveur ? »
- **The factory's state** (`get_factory_status`): « Quel est l'état de l'usine ? », « Qu'est-ce qui m'attend ? » It
  says whether the Chief of Staff runs, and names up to three threads waiting for you by number and short title (« Le
  fil T-1, Passerelle vocale, attend ta réponse. »). Claude sees every open thread's number, so you can go on with
  « Lis-moi ce fil ».
- **Read a thread** (`read_thread`): « Lis-moi le fil T-12 », « Que dit le fil 12 ? », « Qu'y a-t-il de nouveau dans le
  chat principal ? » It says whether the thread waits for you, the decisions waiting in it (only their numbers: they
  are answered on the page), then who wrote last and the gist; a long message is cut with « … ». On a screen Claude
  has the last 10 messages (up to 30 if you ask for more), who wrote each, its attachments by name only.
- **Reply in a thread** (`reply_thread`): « Réponds dans le fil T-12 : oui, vas-y, déploie ce soir après les tests. »,
  « Dis au Chief of Staff dans le chat principal que je serai absent demain. » Your words are posted as your message,
  exactly as if typed on the page, with a small "by voice / Claude" mark; the chief is told that a message waits and
  reads it like any other, marked as coming through the connector. Claude repeats only the first 12 words. A closed
  thread opens again. If it wasn't clear which thread or what to say, Claude should ask you first.
- **Open a task** (`create_task`): « Crée une tâche sur le projet Portail : ajoute un bouton d'export CSV sur la page
  des factures. » It opens a thread with the Chief of Staff for that project, your words its first message (« C'est
  noté : j'ai ouvert le fil T-13 pour Portail. Le Chief of Staff le prendra en charge. »). It starts nothing itself: no
  agent, no ticket, no command. The Chief of Staff decides how to do it, and anything that needs your approval comes
  back as a decision on the Chief of Staff page. The project is matched by its name or folder name, exactly or by a
  unique start; when several match or none, nothing is opened and Claude asks which.
- **The tasks you opened** (`list_recent_tasks`): « Où en sont mes tâches ? », « Quelles tâches attendent ma
  réponse ? »
- **Show a thread on your page** (`show_thread`): « Montre-moi le fil 12 », « Ouvre le fil sur l'Armata » (Claude
  finds its number first), « Affiche le chat principal ». If the Chief of Staff page is open in your browser, it opens
  that thread within a few seconds, with a small "Shown by Claude · voice" note in its header (« Le fil T-12, Export
  CSV des factures, est affiché sur la page Chief of Staff. »); if it isn't, Claude says it will show once the page is
  open (open it within the minute). Reading, replying and opening a task show their thread the same way, so « Lis-moi
  le fil 12 » brings it on screen too. It changes nothing but what your own page shows; nobody else's page follows.

Then the same in voice mode on the phone, to hear how the answers sound.

**When does a thread "wait for you"?** When a decision of it waits for your answer; or the chief marked it needing you
and you haven't written in it since; or the chief's last message asks a question (a "?" ending a phrase) and you
haven't written in it after.

**Your page following Claude:** it never moves while you are typing, dictating, sending a file, answering a
decision's card or in a dialog: a small "Claude is on T-12 · Show" chip appears at the top of the chat instead (30
seconds). The main chat is the page's **General**, shown in place of the thread as any thread is: when Claude reads
it, the page opens General (or offers the chip). To stop the page from moving at all,
turn off **follow voice** in the chat bar's foot (beside the dictation language; this browser remembers it): then you
only get the chip. The focus is kept in the admin's memory: a restart or a deploy forgets it.

**What it never does:** answer a decision, run a command, push, deploy, send a mail, touch a key or a setting, or
type anything into a terminal. A reply counts as yours (30 messages in 10 minutes, 4,000 characters each, as on the
page) and is refused, saying so, if your account is no longer an enabled admin. Nor does it read or write the threads
of a project closed to voice (below).

## Projects closed to voice (from migration 0053)

Some projects' threads never leave the server through the connector, nor through the voice call in the admin
(docs/voice-call.md): by default the payroll project, `evoplayground` (and its old folder name `omv-prototype`, for
threads tagged with it). For a thread of such a project, Claude gets its number and its state, never its title, its
messages or "where it stands":

- « Quels projets sont suivis ? » leaves it out (the answer's details count it, without its name).
- « Quel est l'état de l'usine ? » names it by number only (« …T-18 ; et T-17, Passerelle vocale »).
- « Lis-moi le fil 18 » answers « Le fil T-18 appartient à un projet fermé à la voix : il se lit sur la page Chief of
  Staff, où il est affiché. » and shows it on your page, where you read it.
- « Réponds dans le fil 18 : … » and « Crée une tâche pour OMV payroll : … » are refused, saying so; nothing is posted
  or opened. Answer and open those on the page.
- « Où en sont mes tâches ? » gives such a task by number and state only.

The list is the server's, kept in the database; change it on the server:

```sh
npm run -s mcp -- closed list            # the projects closed to voice, with their names
npm run -s mcp -- closed add portal      # by folder name, display name or a unique start of one
npm run -s mcp -- closed remove portal
```

Before migration 0053 the default list applies (it can't be changed then). A change takes effect within 15 seconds.

## See, revoke

```sh
npm run -s mcp -- tokens                 # live connections: reads only, or reads and writes (never a token)
npm run -s mcp -- audit                  # the last tool calls and what was answered (of a reply, a hash and a length)
npm run -s mcp -- revoke fam_…           # end one connection (from `tokens`)
npm run -s mcp -- revoke --all           # end them all: Claude must connect again
npm run -s mcp -- client revoke mcpc_…   # retire the client id (then make a new one and re-add the connector)
```

A connection renews itself while Claude uses it (an hour at a time, 60 days at most without use). Making someone else
the owner ends your connections; so does disabling your account or taking away its admin role.
