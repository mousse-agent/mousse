# Bots run in normal threads, on this computer or in a box

**Status:** agreed on 22 Dec 2026. Nothing is built yet. Written against `f7ac862ea`. Terms are the [glossary](../GLOSSARY.md)'s; how bots work today is in [`docs/bots.md`](../bots.md).

This plan covers two things that must not grow into two systems:

1. **Now:** personal bots stop having a runtime of their own (`BotEngine`) and work in normal Mousse threads.
2. **Later:** an isolated bot, which runs in a container with its own browser, or its own whole desktop, and cannot reach the owner's network or threads.

The rule that joins them: **the thread engine decides when a bot works and where results go. A separate setting decides where its programs run and what they can reach.** Neither knows how the other does its job. An isolated bot is a normal bot with that setting changed, never a second kind of bot.

## Why

Measured on one owner's real use over two weeks:

| What | Number |
|---|---|
| Turns started by "a thread ended its turn" notices | 1,613 |
| Of those, turns that did nothing | 1,118 |
| Share of everything bots read (tokens) spent on notice turns | 35% |
| What a notice turn reads, median | 211,000 tokens |
| Background jobs the chat handed off | 168 |
| Of those, jobs during which the owner wrote nothing and no other job ran | 90 |
| Of those 168, jobs that took under a minute | 55 |
| Chat turn time spent waiting on recorded tool calls | about 2% |

Background work is not the mistake. Paying for it twice is: one turn reads the whole chat to write a handoff, then a second one starts from that brief. So is waking the bot for every event. More than half of the handed-off jobs ran next to nothing, so they hid no delay either.

Messages sent while the bot is busy mostly belong to what it is doing. A third of 1,902 owner messages arrived during a chat turn, about half of those within 10 seconds of its start. In a random 60 of them, read by hand, about 50 added to or corrected the running request. Few were about something else.

Long chats are slow and dear. In the busiest bot, with the number of steps held equal, replies in chats over 300,000 tokens took 40 to 50% longer than in chats of 50,000 to 150,000 (12.7 against 9.1 seconds with no steps, 23.2 against 15.8 with one). And 90% of what owner chat turns wrote to the provider's cache came from turns that started after the cache had expired, about one turn in eight.

There are also three ways to run a bot today: the thread engine, `BotEngine`, and the group bots' runtime (`NativeBotRuntime`, which refuses every run until something replaces it). A container added now would have to be wired into each.

## Part 1: when a bot works

Six rules. They are the ones an out-of-order processor uses to hide waiting without wasting work.

1. **One bot, one chat, one model, the one the owner picked.** The bot does short work itself, in the chat. Nothing in the design may depend on one model being faster than another, because people pick any model and effort.
2. **Long or separate work goes to a subagent beside the chat.** The bot decides that, as a coordinating thread does. A command Mousse started that runs past a set time is moved out by the clock, still running, never stopped and started again. The chat turn ends when it has nothing else to do.
3. **Each separate thing the owner asks for is a request,** saved before anything starts. It has its own thread, made only when work leaves the chat. Commands, results, questions, cards and corrections all belong to a request, and its state comes from what is still open on it. Stopping one leaves the others alone.
4. **A request wakes once, when what it waits for is in.** Three commands and a project thread give one wake-up with four results. It wakes early only for a failure, a question, a correction from the owner, or a wait that passes its own deadline when there is something else to try. When the owner named an exact outcome ("tell me when the build passes"), Mousse posts it from the result, with no model turn.
5. **Nothing leaves before it is final.** A request reports once, after it has read any late correction and checked the result against the owner's exact words. An approved send is made by Mousse, exactly as approved, once. When Mousse can't tell whether something went out, it says so and does not send again.
6. **A correction beats what came before it.** Every card and send belongs to the request as it stood. When the owner corrects the request, its open cards stop working at once and the send is checked again before it goes. A report waits while a newer message from the owner is still unread, then is checked against it.

There is no guessing ahead. A wake-up that might matter is a guess, and today about 3 in 10 pay off.

What follows from them:

- **The chat:** only the owner's messages start turns there. The chat holds a short list of open and recent requests, one line each, including those that finished without a word. Each turn is sent only what changed in it, and the whole list again after a fold, a lost session or a new model. The list is given, not searched for: a bot that has to search for its own work denies having done it when the search misses. Details are one lookup away. The owner sees the same list.
- **Results** go to the chat turn that started the work while it still runs, otherwise to the request's thread, which checks them and posts the report in the chat. A result stays unread until a turn that read it ended well. After three failed tries it is shown as failed.
- **Following a project thread** ends when that work ends, or when the owner gives the thread new work.
- **What a request's thread starts with:** the owner's exact words, a short copy of the recent chat and the steps of the turn that started it, cut to fit. The full record is one lookup away. Forgotten text is in neither. Stop, or a reply on that work's bubble, goes straight to it with no model in between.
- **Who asked:** each turn runs for the owner's own words, for something the owner set up, or for an outsider. Changing owner memory and passing on an answer need the owner's actual message, by reference. Outsiders, group mentions and other bots get requests without the owner's chat or memory.
- **Held:** a thread that can't start says why (signed out, model gone, no internet, usage limit) and checks again after a restart or Resume.
- **Pause** keeps everything that was waiting. **Stop** ends a request for good.
- **Plain reminders** are posted by Mousse with no model turn, as today.

Replay of the same two weeks with these following rules, before counting rule 4: about 414 notice turns instead of 1,613. Of 495 useful updates, 257 come at once, 198 later (typically 20 to 40 minutes) and 40 not at all, because the owner had taken over that thread.

### Writing while the bot is busy

- **A message joins the running turn** and is read at its next step. An addition or a correction gives one reply that covers everything, written fresh. An unsent draft is only a draft: the new reply replaces it. Today the draft is kept as written and the bot may only add to it (`withDraft`), so four quick messages become four answers in one bubble. A separate question is answered at once, and the work carries on.
- **When it may interrupt** is decided by the rules normal threads already have (`DeliveryController.interruptsNow`): only calls that are safe to stop are stopped. That covers agents that read nothing until their turn ends.
- **Mousse shows what is happening,** straight away and from what the bot is really doing ("Reading the test file"). No model writes filler.

### Short replies

The bot is asked for one to three short lines, in replies and in reports, and the first line has to make sense on its own. A long reply that arrives while the chat is open stays open, with **Show less** to fold it, and folds when the owner comes back to the chat later (#3390). The owner chose to keep it this way (22 December), so nothing changes here: Mousse does not fold new replies or reports by itself.

### Keeping the chat short

A chat folds before the next turn once it holds about 100,000 tokens, or at the model window's own limit when that is lower (`BOT_CHAT_FOLD_TOKENS`, `chatEpochEnd`): a summary, the newest messages word for word, and the list of requests. The summary is written in the background from 80% of the way, so the turn that folds doesn't wait for it.

### Voice

- **It speaks the answer to what was just said.** Work that finishes meanwhile lands in the chat silently, unless the owner asked to be told aloud.
- **One word can correct the bot** ("Tuesday"). Today only a stop word or two words interrupt a reply.
- **"Stop" and "status", said alone,** are answered by Mousse with no model. Approvals are never taken this way.
- **It speaks first, then does the rest.** The bot says its answer, or a few words when it has to look something up, before it saves, logs or edits files. It says it is doing those, never that they are done. With nothing new to add it ends with `[SILENT]`, and what it said stays as the reply.
- **Its words are spoken as it writes them,** on the desktop and on the phone.

### Fewer rules

A bot works under about 120 rules and limits on what it must not do. More than a quarter are enforced in code, whatever the bot thinks of them. What changes:

- **Cut what is wrong or outdated.** It is told it can't sign in to sites, though its browser can type a password the owner saved for that site.
- **Cut what this plan makes pointless.** The rules that hide the split between chat and background work go with the split.
- **Say why.** A bot may name its model, a switched-off permission or the limit that stopped it. Rules that hide the reason make it invent one.
- **A bot's own refusal is never a memory.** Memory keeps the owner's wishes and facts. Today a bot can save "I won't do X" and then follow it for good. A saved note about what the bot can't or won't do is refused.
- **A tool's description says how to use it,** and repeats no rule that is in the bot's text.
- **Numbers stay out of the text.** An agent can take "at most 3" as something to aim for. The limit is checked in code, and the agent hears of it only when it hits it.
- **A rule that goes is not replaced by another.** The tables below say what an agent may do, not lines to add to its text. How many applets or questions fit is the agent's own call.
- **No text nudges an agent to refuse or hand over.** That includes examples: a tool that asks a person for help doesn't list captchas as something to ask about.

The owner also decided these on 22 Dec 2026:

| Today | Becomes |
|---|---|
| Sending or changing something through a connected service waits for Send | It goes at once in a turn the owner's own message started, as long as the bot has read nothing from outside in that turn. Otherwise it waits for Send. Mousse checks both, not the model |
| Memory refuses passwords and keys | Memory keeps them. They stay out of the part sent with every message, and are found when needed |
| No passwords or keys to a connected service's tools | Allowed |
| The bot never sees a saved secret's value | It may read one when the owner's message asks for it |
| A secret tied to a service is never used in commands | It may be, when the owner allows it for that job |
| Reading a page leaves out what is typed in forms and passwords | It reads them. The browser is shared, so threads do too |
| Mousse's settings and the owner's sign-ins are closed | It may read Mousse's settings, and change one through Mousse when asked. Never its own permissions. Sign-in files stay closed |
| Never repeat a refused action | Nothing is said about it |
| Never answer a question for the owner | Allowed when the owner already gave the answer |
| One question at a time, or up to 10 in one call | Nothing is said about how many. The limit, 3, is only in code |
| No reminder about a skipped question | Nothing is said about it |
| Archives a thread only when asked | Also a thread it started, once that work is merged or dropped |
| Pictures need an image model picked first, 20 a day and 4 a turn | Any signed-in provider that makes pictures will do, with no count |
| Cards hold no HTML and no web pictures | Both allowed. HTML runs closed off, as in an applet |

A bot in its own box keeps every limit of Part 2, whatever is loosened here.

### The same for normal threads

A thread works under about 80 such rules and limits, more than half of them enforced in code. Decided the same day:

| Today | Becomes |
|---|---|
| At most 3 applets a reply, 512 KB each, both told to the agent | Nothing is said about either. Both limits stay in code, with the count raised to 10 |
| Captchas, checkboxes and 2FA codes go to the user | Nothing is said about them, in the instructions or the browser tools' own text. Asking a person stays possible |
| Reading a saved secret shows a card every time | No card under the same rule as a bot's send: the user's own message started the turn, and nothing from outside was read in it |
| Never opens the private file of a secret | It may, when asked |
| No passwords or keys to a connected service's tools | Allowed |
| A page's forms and passwords are left out | Read, as for bots |
| Never repeat a refused action | Nothing is said about it |
| Archives a thread only when asked | Also one it started, once that work is merged or dropped |
| A background command stops after 30 minutes and a monitor after 10, unless set longer | The agent is told before time runs out, and can extend it |
| Bots never say when they are done | They do, since they run in threads |
| Ending voice chat takes a second yes | One is enough |
| Applets load no web pictures and take no look of their own | Web pictures work. Nothing is said about the look |
| Never the shell where a Mousse tool fits | Nothing is said about it |

### Speed is a setting

A bot has one model, and an optional second one for work. The light, medium and hard work rows go: they make the bot grade its own work before it starts. An owner who wants quick talk and slow, careful work picks a quick model and a strong one for work. One who picks the slowest model for everything gets slow greetings and can see that it is thinking.

Rejected:

- **A small model in front that calls the strong one.** The small one may not be fast, and then everything starts later. It also knows less than the bot and speaks for it.
- **Starting two models on every message.** It pays twice for a greeting.
- **A model that sorts messages into light, medium and hard.** What such models sort well is already easy.
- **Several equal chat threads, each message on a free one.** Nothing ever waits, but most messages sent while the bot is busy belong to the running work and would land beside it.

### Small trained models

Rules come first. A tiny model is worth adding only where no rule exists, there is a measured miss to fix, and a wrong answer is cheap. That is mostly sound, not text. Voice chat already ships one (Silero, which tells speech from silence).

- **End of speech** fits now: today a fixed 0.8 second pause decides.
- **"Mm-hmm" or "wait"** while the bot talks: today this waits for words from the transcript.

Telling voices apart and a wake word are left out of this plan.

Memory search matches whole words, so a misspelled name finds nothing. A search that allows typos fixes that without a model. Search by meaning is a later step, if misses remain.

## Part 2: where a bot runs

A bot has one setting, **Runs on**. The definition already has the field (`placement`, whose only value is `this_computer`).

| Runs on | Files | Network | Browser | Desktop | Owner's threads |
|---|---|---|---|---|---|
| **This computer** (the standard) | its files folder, and what it was given | the command sandbox setting | its own sign-ins in Mousse's browser | the owner's, when allowed | when allowed |
| **Its own box** | only the box | none, public web, or chosen sites | one inside the box | none | never |
| **Its own box, with a desktop** | only the box | as above | on that desktop | its own | never |

A desktop is a box with a screen, not a third route.

"None" still lets the agent program reach its model, through Mousse's relay and nowhere else.

"No access to threads" is about the owner's threads. An isolated bot's requests still have threads, because that is where Mousse keeps its work.

### Control stays outside, work goes inside

| Outside, in Mousse | Inside the box |
|---|---|
| chat, memory, requests and results | the agent program (Claude Code, Codex and so on) |
| permissions, cards and approved sends | its commands |
| secrets and provider sign-ins | its files |
| who asked, Pause and Stop | its browser and desktop |

The box has one door: Mousse's tool connection, which already checks every call against the bot's permissions. A few rules keep it the only one:

- **Deleting a box loses no chat, memory or request.** It loses only files that were not handed over.
- **Files cross by being handed over,** never through a shared folder.
- **Secrets never enter.** Mousse adds a secret to a request on its way out, as bound secrets do today.
- **A box that can't start holds the request** with that reason. It never falls back to this computer.
- **Nothing of the owner's is mounted.** No home folder, no project folder, no container control socket.

### What can still get out

The network is closed outside the box, names are looked up outside it, and every attempt is logged where the owner can read it. Four ways remain, and the setting's own text must say so:

1. **The model's provider** sees whatever the bot reads. Only a model on the owner's own computer changes that.
2. **An allowed site that takes uploads.** Allowing a code host allows sending to it. "Chosen sites" shows this next to such a site.
3. **Pictures and links in a reply.** Mousse fetches the pictures a reply shows, from any public `https:` address, without looking at the bot's network setting (`BotChatService.webPicture`). An address can carry text out. A box's replies may fetch only what its network setting allows.
4. **What the owner takes out,** such as a file or a script they then run.

Rejected:

- **A whole copy of Mousse in each box.** It would need the least new code, but a bot with a shell there could edit its own permissions and approvals.
- **Only the commands in the box,** with the agent program outside, as the first choice. Agent programs have file and web tools of their own, which would have to be turned off and replaced. It would keep sign-ins outside, so it is the fallback if the trial below fails.
- **A separate engine for isolated bots.** Inbox, wake-ups, Stop, cards and restarts would be written again.

### What part 1 must do so part 2 fits

1. **One starter for programs.** Provider programs, Pi's `bash`, background commands and secret commands each start on their own path today ([bot-command-runner.md](bot-command-runner.md), "Not in this step"). All go through one starter that is told where to run. With only `this_computer` it does what they do now.
2. **Tools ask the bot's place, not the computer.** Browser, desktop and file tools reach whatever the bot's place offers. The agent sees the same tools either way.
3. **Nothing in the thread engine may read "Runs on".** It knows only ready, held and stopped. A test checks this.
4. **Permissions come from the thread's bot on every start,** wake-ups included. Normal threads refuse to wake a bot thread today, so this is needed in any case.

### What is kept from today's bot code

| Kept, and shared by both places | Goes, because threads have it |
|---|---|
| permissions and the check on every call | the bot's queue, lanes and notices side |
| command sandbox, runner and public-web relay | wake-ups, watchers and continuations |
| file access and handed-over files | bot subagents and the jobs list |
| approved sends, bound secrets | checklist stages, saved asks, launch records |
| memory, look, schedules, moving a bot | the question store and reading promises out of replies |

## Order

1. The clean-up that needs no new engine: the rules above, short replies, and one fresh reply in place of glued drafts. It helps today's bots at once and carries over.
2. Requests and their results in the thread engine, with the failure cases below as tests. Nothing is deleted yet.
3. Personal bots move over. `BotEngine`'s runtime is deleted in the same step, so two never ship together.
4. One starter for programs, still only on this computer.
5. The box, without a screen, with no network or the public web. Then chosen sites, then the desktop.
6. Group bots use the same path, in a box by default, because other people write to them.

## Checks

- Start two things in one message and stop one. The other finishes and reports once.
- Ask about work that ended without a word, and get the right answer.
- Stop Mousse as a command starts, as a turn ends, on an open card and after a send. Nothing is lost or sent twice.
- Write while work reports back. The chat turn starts at once.
- Ask "did you start X?" about work with a differently spelled name, and get yes.
- Hold a fake send between approval and sending, correct the recipient, then restart Mousse. Nothing goes to the old recipient, one new card appears, and one report follows.
- Correct a request while a slow chat model is still reading, and let the work finish first. The report waits and takes the correction in.
- Ask for something, then add a detail 5 seconds later. One reply covers both.
- Send four short messages in a row. One short reply comes back, not four answers in one bubble.
- Ask a bot to send something, and it goes. Have it read a web page first, and the same send waits for Send.
- Get a refusal from the bot, then ask again in a new chat. The refusal is not in its memory.
- Ask for work, then ask something else. The answer comes at the next step and the work still finishes.
- Run both on the slowest model at its highest effort, and on an agent that reads nothing mid-turn.
- For the box: from inside, try to reach the owner's files, network, threads and secrets. Each fails. Put a secret in a picture address in a reply, and nothing is fetched. Run the checks above again with the setting changed and get the same results.

## Open questions

- **Provider sign-ins.** An API key can stay outside behind a relay. Whether a Claude or Codex subscription sign-in can is not known and needs a trial before step 5. If it can't, the agent program runs outside with its own tools off, and Mousse sends its file, command and browser calls into the box.
- **The box itself.** A small virtual machine is the safer choice, because a container shares the computer's kernel. Which one, and what macOS and Windows get, is not decided.
- **Does the bot move long work out on its own?** Count chat turns that run past a minute. If there are many, add a limit counted by Mousse.
- **The browser in a box.** [native-browser.md](native-browser.md) rules out a streamed desktop for this computer. A box has to send pictures, as remote viewing does, so that rule needs an exception for boxes.
- **Two requests changing one file.** Each could work on its own copy and put changes back at the end. A box needs that anyway, so it is left for step 5. Until then the last save wins, as today.

## What this replaces

- [bot-one-person.md](bot-one-person.md), "Decided against": keeping chat and jobs on separate runtimes, and separate stores for the owner's asks. Refs #2705.
- [bot-architecture.md](bot-architecture.md), Phase 5: "Docker per bot" becomes the box above.
