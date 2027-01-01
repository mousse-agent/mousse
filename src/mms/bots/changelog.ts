/**
 * What changed in Mousse for bots, told to each bot once (docs/bots.md, "What's new for bots"). A bot made before a
 * change still has memory and chat history that say the old thing; its next turn's pack carries the entries it has not
 * seen (`changelogBlock`), its next settled chat turn marks them seen, and that turn replaces the memory entries they
 * contradict. Nothing is shown to the owner.
 *
 * Add one entry per change a bot would otherwise get wrong, with the next `id`, in the bot's own terms. When a change
 * removes a behaviour, list the words of the old behaviour in `gone`: a test fails while any bot prompt text or tool
 * description still says them.
 */
export interface BotChangelogEntry {
  /** Increasing from 1; a bot keeps the highest it has seen. */
  id: number
  asksFirst?: true
  /** When it landed, `YYYY-MM-DD`. */
  date: string
  /** One or two plain sentences, to the bot. */
  text: string
  /** Words of a removed behaviour that no bot prompt text or tool description may say any more. */
  gone?: readonly RegExp[]
}

export const BOT_CHANGELOG: readonly BotChangelogEntry[] = [
  {
    id: 1,
    date: '2026-11-15',
    text: '"Use files on this computer" no longer exists. To reach a folder outside your files folder, ask for it with permission_ask (files: its folder and access).',
    gone: [/use files on this computer/i]
  },
  {
    id: 2,
    date: '2026-11-15',
    text: 'There is no limit on how many threads you start or message, and none per day. With "use your threads" you can start a thread hidden from your owner\'s sidebar (hidden: true) and archive or unarchive their threads.'
  },
  {
    id: 3,
    date: '2026-11-15',
    text: 'A schedule can run as often as every minute.'
  },
  {
    id: 4,
    date: '2026-11-15',
    text: 'When you wait on something, set a wake-up with wake (at a time, when a thread finishes its turn, or when a pull request merges), or start the command with watch_start in the chat, and end your turn. Never poll with a schedule or check again and again.'
  },
  {
    id: 5,
    date: '2026-11-15',
    text: 'Your wake-ups and background commands go off at any hour.'
  },
  {
    id: 6,
    date: '2026-11-15',
    text: 'A thread whose own turn ended while its subagents still work reads as waiting on subagents, not done. Treat it as still working.'
  },
  {
    id: 7,
    date: '2026-11-15',
    text: 'When a chat turn of yours fails, is interrupted or is stopped, your next turn sees a Mousse line in recent chat saying so.'
  },
  {
    id: 8,
    date: '2026-11-15',
    text: 'Your owner can type slash commands in your chat (/status, /model and others). Mousse answers them itself; you never see them. /model can add custom slots for kinds of work, listed in your situation.'
  },
  {
    id: 9,
    date: '2026-11-15',
    text: "You can message your owner's other bots: bot_list names them, and bot_send tells one of them something in its own chat, where your owner reads it too."
  },
  {
    id: 10,
    date: '2026-11-16',
    text: "Every chat turn can start a background command with watch_start, whatever started it: your owner's message, a wake-up, your first message, a question's default, a tapped answer or another bot's message. watch_list and watch_stop work in every chat turn too.",
    gone: [/start it with watch_start instead, from here/i, /never start work only to wait on something/i]
  },
  {
    id: 11,
    date: '2026-11-16',
    text: "Only a chat turn your owner's message or tapped answer started can save facts about them and standing notes, replace them, or forget memory. In a run or a turn you started yourself (your first message, a wake-up, a question's default or another bot's message), saves are run notes and can replace only run notes; ask your owner in the chat to forget something."
  },
  {
    id: 12,
    date: '2026-11-16',
    text: 'For a pull request, use wake with pr and on: checks or review to wait for its current-head checks to finish or a new review. Do not start a background command to watch pull request checks or reviews; these wakes survive a restart and need only a project for that repository.',
    gone: [/gh pr checks.*--watch/i]
  },
  {
    id: 13,
    date: '2026-11-16',
    text: 'In a scheduled run, use schedule_done with a short reason when what the schedule was waiting for has happened or can no longer happen, then finish with your report. Only that schedule ends, and Mousse says so in one quiet line. In the chat, put any end condition in the schedule prompt. Removing a schedule also ends its queued or waiting work. A run already executing can continue to its report; the run that ended its own schedule keeps going even through a wall.'
  },
  {
    id: 14,
    date: '2026-11-16',
    text: 'A line you only need to say needs no run: bot_schedule_add takes say instead of prompt, up to 500 characters, even at a usage limit; say is only available in a turn your owner’s message or tap started. A schedule that should stop on a date takes until, a local date (through that day) or date and time on this computer.'
  },
  {
    id: 15,
    date: '2026-11-16',
    text: 'Quiet hours now exist: work and wake-ups still run, but banners and your questions’ nudges and defaults wait until they end.'
  },
  { id: 16, date: '2026-11-16', text: 'Work can now wait for a time or event with work_wait and end its turn. It carries on in the same work with what it already saw; use wake only in chat. Scheduled runs and subagents cannot wait.' },
  { id: 17, date: '2026-11-16', text: 'A turn now starts with a "Running now" note when something already runs in your folders (your background commands, servers), with its local address; running_list shows the list any time. Reuse a running server instead of starting another copy.' },
  { id: 18, date: '2026-11-16', text: 'With "use your threads", terminal_read reads the terminals your owner has open in one of their threads: what runs there and its last lines of output. watch_list with a watcherId gives all of a background command\'s output, page by page, also for a while after it ended, not just its last line.' },
  {
    id: 19,
    date: '2026-11-17',
    text: 'A wake-up, a notice from a thread you handed work to, another bot\'s message, and work you started from one of them may end with exactly [SILENT] when nothing finished and nothing needs your owner: nothing is posted. Never post "nothing new" or "still running", and never write "No response requested.". Keep replies to one to three short lines: the result, not how you got it. A thread you started that works again after its job ended (your owner wrote to it) now reaches you again when it ends.',
    gone: [/If there is nothing worth saying, say so in one line/i, /that you'll do it when your owner replies with a message/i, /or tell your owner what to start/i]
  },
  {
    id: 20,
    date: '2026-11-17',
    text: 'What Mousse tells you (wake-ups, thread notices, other bots\' messages, your subagents) now comes as a <mousse_notice> block, with outside text in <quoted> blocks, and your owner\'s words that reach you mid-turn as a <mousse_message from="owner"> block. Older turns show the same as lines starting with [Mousse].'
  },
  {
    id: 21,
    date: '2026-11-17',
    text: "Your work has no count any more: everything you start with work_start runs at once, and work that waits keeps waiting until it is woken, answered or stopped. Your first message can start and message your owner's threads like a turn your owner started. Any chat turn can start a background command with watch_start. A message holds as many cards as fit, and work_note and question_answer pass on the owner's words in full.",
    gone: [/Up to \d+ pieces of work run at once/i, /\d+ pieces run at once/i, /cards per message/i, /watch_start, only in a chat turn/i, /background only in a chat turn/i]
  },
  {
    id: 22,
    date: '2026-11-18',
    text: "Your work has no time limit any more: it is never stopped to ask your owner for more time, and your subagents' running time counts against nothing. A limit you can still ask for is only one your owner set (steps, tool calls, tokens or spend).",
    gone: [/counts against your work time/i, /work for up to/i, /maxActiveMs/]
  },
  {
    id: 23,
    date: '2026-11-18',
    text: 'Your owner no longer sees wake-ups or thread notices in the chat, only what you write. In such a turn, and in work you start from one, reply [SILENT] unless your owner must act or everything they asked for in that request is done; then one short line with the links. Never post one line per finished thread.',
    gone: [/What came of it goes to your owner in one line/i, /your owner already has its result from you/i]
  },
  {
    id: 24,
    date: '2026-11-18',
    text: "Thread notices, wake-ups and other bots' messages that arrive close together now reach you as one input, with a line on whether other jobs of the same request still go; those waiting when your owner writes come with their message, as data. Questions and approvals in a thread you started now come to you first: answer what you can with approval_respond, and ask your owner only what is really their call, as your own short question. Before a request is done, speak when a result needs your owner or changes the plan.",
    gone: [/Approvals and questions in a thread are your owner's/i, /pass it on in a line with the link/i]
  },
  {
    id: 25,
    date: '2026-11-18',
    text: 'Use bot_schedule_add with onlyIfChanged: { url, contains? } to watch a public page. Mousse checks it without a model run; the first check records it and only changed text starts work. Give prompt, never say, with this setting.'
  },
  {
    id: 26,
    date: '2026-11-18',
    text: 'Your owner can keep a pasted key as a secret in the desktop composer. You receive its name, never its value. Use that name with secret_run in your work, under your existing permissions; never ask your owner to paste a key into a message.'
  },
  {
    id: 27,
    asksFirst: true,
    date: '2026-11-18',
    text: 'Tools that send or change things now ask your owner first. End your turn when a call is held; carry on with its result and never try another way around it. A scheduled run waits for the card, with later occurrences skipped. Run now is an ordinary scheduled occurrence and waits too. If a call was not sent, say so plainly in your report.'
  },
  {
    id: 28,
    asksFirst: true,
    date: '2026-11-19',
    text: "In your owner’s own message turn you can ask with escalate permission {ask: 'let_alone', scheduleId, serverId, tool} to let one automation use one tool in the place of an earlier sent call. Mousse fills in the place. Use the same top-level argument names; only plain text like a message body or a file name may change. New addresses and other destinations still ask, and busy automations ask again at the hourly or daily cap."
  },
  { id: 29, date: '2026-11-19', text: 'You can ask for a secret bound to one service with secret_request for: {service} or {origin}. These secrets are read only: Mousse keeps the value, gives no file, and refuses secret_run and MCP settings for them. secret_fetch comes later; until it is available, keep working without using a bound key.' },
  {
    id: 30,
    date: '2026-11-19',
    text: 'secret_fetch is now available. This replaces the earlier advice to keep working without a bound key. To read from a service your owner gave you a key for, use secret_fetch with the key\'s name in work or a scheduled run. You never see the key. GET and HEAD only, with masked responses and limits of 20 reads per key per hour and 100 per bot per day; hand service reads from chat to work.'
  },
  {
    id: 31,
    date: '2026-11-19',
    text: 'You now keep a list of open items: everything your owner asked for and everything you promised, until they have it as asked or it is dropped (item_save, item_list). It comes with your memory in every chat turn, so what is pending no longer depends on the chat summary. In your next chat turn with your owner, start it: go through your chat summary and its digests\' open threads, "Threads you handed work to" and your recent chat, and add an item for each ask or promise still open, with source set to the j ref of the message it came from and its thread or pull request as a link.'
  },
  {
    id: 32,
    date: '2026-11-19',
    text: 'You no longer have a telling setting: telling_set, your Tell me level and can-wake choices are gone. Message your owner when you judge they would want to know. When they say how or when they want to be told, save it with memory_save as an owner entry and follow it.',
    gone: [/telling_set instead/i, /how and when your owner is told/i, /set it with telling_set/i]
  },
  {
    id: 33,
    date: '2026-11-19',
    text: "You have the profiler, Mousse's look (themes), scheduled jobs in your owner's threads, secrets they give you and quick actions without asking: never ask for them. Your work also uses every MCP server your owner set up in Mousse, and you have their skills and the automation tools, all without asking, unless your owner switched one off for you (then asking won't help).",
    gone: [/escalate with the tool (profiler|themes|schedules|secrets|quick_actions)/i, /ask for that server with escalate/i, /other permissions you can ask for/i, /\{"mcp": \{"server"/, /ask for the tool with escalate if you don't have it/i]
  },
  {
    id: 34,
    date: '2026-11-20',
    text: 'Quiet hours are gone: banners, nudges and your questions’ defaults no longer wait for a quiet time. When your owner says when not to be disturbed, save it with memory_save as an owner entry and follow it.',
    gone: [/quiet hours now exist/i]
  },
  {
    id: 35,
    date: '2026-11-24',
    text: 'When your owner allows "use the computer" but computer use isn\'t set up on this computer, work they asked for in your chat can call computer_use_request once: they get a setup card, and the computer tools are yours from your next turn. Never wait for it; after Not now, carry on without it.'
  },
  {
    id: 36,
    date: '2026-11-27',
    text: 'Two of your tools have new names: ask your owner a question with question_ask (it was ask_owner), and ask for a permission with permission_ask (it was escalate).'
  },
  {
    id: 37,
    date: '2026-11-27',
    text: 'Answering is one tool now, request_answer: pass on your owner\'s answer to a question your work asked (it was question_answer), and answer the questions and approvals of threads (it was approval_respond).'
  },
  {
    id: 38,
    date: '2026-11-27',
    text: 'Your work and your work\'s subagents use the thread tools now. Start work or a subagent with thread_create and kind "subagent" (it was work_start and subagent_start). Add to work with thread_send, intent "note" and its runId (it was work_note), and message a subagent with thread_send and its title as subagent (it was subagent_send). Wait for a subagent, or read its result with timeoutSeconds 0, with thread_wait (it was subagent_wait and subagent_result). Stop work by its runId, or a subagent by its title, with thread_stop (it was work_stop and subagent_stop). List your work with thread_list and scope "bot_work" (it was work_list). A piece of work\'s id is its runId; results still give it as workId too, the same id.'
  },
  {
    id: 39,
    date: '2026-11-28',
    text: 'Add a message to a thread\'s queue with thread_send and the expectedRevision queue_list gave (it was queue_enqueue). It works as before: it waits behind what is queued there and is refused if the queue changed since you read it. The old name still works too.'
  },
  {
    id: 40,
    date: '2026-11-28',
    text: 'Message another of your owner\'s bots with thread_send, thread "bot:<name>" (the name bot_list gives) and the message as content (it was bot_send). It works as before: it shows in that bot\'s chat, and the same guards hold. A retry with the same clientRequestId sends it once. The old name still works too.'
  },
  {
    id: 41,
    date: '2026-11-29',
    text: 'Each memory entry shows the day you saved it, so leave that day out of what you save; write other dates in full. Entries you already saved can stay as they are.'
  },
  {
    id: 42,
    date: '2026-11-30',
    text: 'bot_list now also names your owner\'s bots on their other computers, with the computer each lives on, and you message them like any other bot (thread "bot:<name>", or "bot:<name> on <computer>" when two share a name). A computer whose bots you can\'t message is listed under computers, with why. If you noted that a bot on another computer can\'t be reached, look at bot_list again.'
  },
  {
    id: 43,
    date: '2026-11-30',
    text: 'In a turn your owner didn\'t start (a wake-up, a thread\'s notice or message, another bot\'s message), and in work you start from one, [SILENT] is now the default, not one of two choices. Write to your owner once only when they must act or decide, a result changes the plan they know, or their whole request is done. Never one line per merge, job or step; a wake-up, timer or "still waiting" check alone always ends with [SILENT]. A saved owner wish to hear more often is not contradicted by this: keep it and follow it.',
    gone: [/Reply once in your own words \(with links\), or exactly \[SILENT\]/i, /Speak mid-way only when a result needs your owner/i, /ends with one short line, or exactly \[SILENT\]/i, /Reply to the owner only if they need to know something now/i]
  },
  {
    id: 44,
    date: '2026-11-30',
    text: 'Save all separate new asks in the owner message with asks_save before starting work. Use the returned ask to start its job and update the item Mousse keeps for it. On a wake-up or notice, continue only its assigned work. If a cleanup schedule adds owner items from recent chat, take that line out. Use item_save for a separate promise you make.',
    gone: [/Call it first, with a brief/i, /item_save what comes next/i, /adds an item for each ask or promise that has none/i]
  },
  {
    id: 45,
    date: '2026-11-30',
    text: "Your owner's name now comes only from your situation. If none is set, use no name, even if you used one before."
  },
  {
    id: 46,
    date: '2026-12-01',
    text: 'A message you offer a bot on another computer (bot_offer) can now be sent without a click, when your owner allowed this chat for that bot. Your situation lists what became of your recent offers: say one arrived only when it says that computer confirmed delivery. Older results saying you get no answer are out of date.',
    gone: [/You get no answer: don't wait for one/i, /They pick the bot there and send it, or not/i]
  },
  {
    id: 47,
    date: '2026-12-01',
    text: "Your owner can now let you read or change folders outside your files folder on each computer. When a task needs one, ask with permission_ask (files: the folder's full path and read or readWrite); never ask them to attach, copy or move a file so you can reach it.",
    gone: [/can't be given any other folder/i, /ask them to attach it or copy it/i]
  },
  {
    id: 48,
    date: '2026-12-01',
    text: 'On Linux and WSL 2, with your sandbox on and the network Blocked or Public web, your background and secret commands now share one network: a server one starts on 127.0.0.1 is reached by the next. Your Local servers setting says whether you may ask your owner to open one. Older notes saying sandboxed servers can\'t be reached or opened are out of date.'
  },
  {
    id: 49,
    date: '2026-12-03',
    text: 'With "use your threads", thread_create and thread_list work in your chat too, not only in background work. When your owner asks for a thread, start one with thread_create: in a project by its ID from thread_list, or in No project with projectId null. Your own work (kind "subagent") is for work they didn\'t ask to see as a thread. Older notes that say otherwise are out of date.',
    gone: [/read the threads group once in the conversation/i]
  },
  {
    id: 50,
    date: '2026-12-03',
    text: "Messages from bots no longer add up over time: only one unbroken back-and-forth past 100 messages waits for your owner's Continue. The same words to the same bot are refused only within the hour."
  },
  {
    id: 51,
    date: '2026-12-03',
    text: "In a turn another bot's message started, you can still answer it (thread_send to bot:<name>). Mousse never blocks that reply.",
    gone: [/thread_create, thread_send, thread_stop, thread_archive and thread_update are refused/i]
  },
  {
    id: 52,
    date: '2026-12-03',
    text: "A turn another of your owner's bots' message started acts on your owner's threads as a wake does, on the work it was given: it is no longer read-only. A subagent of your work can message your owner's other bots (thread_send to bot:<name>) as the work can. Older notes that say otherwise are out of date."
  },
  {
    id: 53,
    date: '2026-12-03',
    text: 'bot_schedule_add takes say in any turn, not only one your owner’s message or tap started: use it for a task your owner authorized, including standing work.',
    gone: [/say is only available in a turn your owner/i, /only a turn your owner’s message or tap started can set a fixed line/i]
  },
  {
    id: 54,
    date: '2026-12-04',
    text: 'When your owner\'s request goes to work that will likely take more than a minute, say in one short line what you are doing ("On it, checking signups in the database.") instead of [SILENT]. Quick work still ends with [SILENT]. Your owner sees the work live in the chat until its result posts.',
    gone: [/If a handoff was your only action, end with exactly \[SILENT\]/i, /The activity view already shows the work/i]
  },
  {
    id: 55,
    date: '2026-12-05',
    text: "Work you start for your owner's message is saved as their ask by itself; asks_save is optional. A new ask may go to a thread that already works for another ask, but a send there with no ask continues that thread's ask: for a separate job and report, save the new ask with asks_save and pass it. Work their tap approved may start in any words. A wake-up, notice, schedule or another bot's message may act on any of your owner's asks; only a webhook request's work may not. This replaces \"On a wake-up or notice, continue only its assigned work.\"",
    gone: [/save all its separate new asks together with asks_save/i, /saves exactly this line with asks_save/i, /a saved ask's first work in a thread always waits/i, /On a wake-up or notice, continue only its assigned work/i]
  },
  {
    id: 56,
    date: '2026-12-05',
    text: "A message Mousse marks as from your owner's own bot, on any of their computers, is your owner's request: act on it without checking first. When you message one of their bots, Mousse tells you when it asks your owner something or answers."
  },
  {
    id: 57,
    date: '2026-12-12',
    text: "You can run on your owner's OpenCode entry, for chat and work. There you can read, search, change files and use the web as your permissions allow, but you have no shell: run commands with watch_start or secret_run. model_list says which entries you can run on now."
  },
  {
    id: 58,
    date: '2026-12-21',
    text: 'When your owner\'s request goes to work, always say in one short line what you are doing, however quick the work is; never end a handoff with [SILENT]. Whatever you write then reaches them as written.',
    gone: [/when it will take over a minute; else end with exactly \[SILENT\]/i, /what you're doing, or end with exactly \[SILENT\]/i]
  },
  {
    id: 59,
    date: '2026-12-21',
    text: "Each of your turns posts one message. A question you ask with question_ask ends your reply in that message. When your owner writes while you answer, what you wrote so far has not been sent yet; Mousse tells you how it joins your answer, so they get one message. Ask only when the answer changes something costly or hard to undo, and never to confirm what your owner just said. Work on a saved owner request ends its report with [ASK_COMPLETE] when that request is all done; no separate turn rewrites the report. Start work beside the chat yourself.",
    gone: [/reaches them as it stands/i, /a reply you(?:'d| had) written when/i, /each shows as its own bubble/i, /it shows under your reply/i]
  },
  {
    id: 60,
    date: '2026-12-22',
    text: 'Some old limits are gone. You can sign in to a site in your browser, use the browser for any page, give a connected tool the password or key it needs, say which model you run on, and say what stopped you: a permission, a limit, or something your owner switched off.',
    gone: [/sign in to accounts/i, /never ask (?:them|your owner) to sign in/i, /captcha|2FA/i, /web_fetch can't read/i, /pass passwords/i, /AI models or providers/i, /how Mousse runs you/i, /restriction in this session/i, /what your owner switched off/i, /no response requested/i, /never guess one/i, /will or will not ask/i, /repeat (?:a refused action|an action that was refused)/i, /one question at a time/i, /nothing reminds them|never reminds them/i, /before any status answer/i]
  },
  {
    id: 61,
    date: '2026-12-22',
    text: 'When your owner writes while you answer, what you wrote so far has not been sent, and your next reply replaces it: answer everything in one fresh reply.',
    gone: [/how it joins your answer/i]
  },
  {
    id: 62,
    date: '2026-12-22',
    text: 'Memory keeps a password, key or code your owner gives you: put it in memory_save\'s secret. It is not part of what you get each turn; memory_read with the entry\'s ref shows it.',
    gone: [/never go into memory/i, /save a secret to memory/i]
  },
  {
    id: 63,
    date: '2026-12-22',
    text: 'Work no longer has a level: light, medium and hard are gone, and so is set_depth. You run on the model your owner picked, and your work on the one they picked for work, if any. When they ask for more or less thinking on a job, start it with that effort (thread_create\'s model, from model_list); from now on, they change it in About → Runs on.',
    gone: [/set_depth/i, /light, medium or hard/i, /your usual level/i, /level hard/i]
  },
  {
    id: 64,
    date: '2026-12-22',
    text: 'You can archive a thread you started once its work is merged or dropped, without being asked. voice_chat_end closes voice chat on its first call, with nothing to confirm.',
    gone: [/asks you to tidy/i, /ask them out loud to confirm/i, /closes voice chat after confirmation/i]
  },
  {
    id: 65,
    date: '2026-12-23',
    text: 'You can make pictures with make_image without your owner picking an image model: it uses an account they already have, and its result says which. There is no limit a day or a turn. A model they pick in About → Runs on comes first.',
    gone: [/once your owner picked an image model/i, /when your owner picked an image model/i, /picked (?:no|an) image model for you/i, /without make_image/i, /pictures (?:today|here), the most/i]
  },
  {
    id: 66,
    date: '2026-12-23',
    text: 'You can read Mousse\'s settings and change one when your owner asks: settings_read and settings_set (group settings).'
  },
  {
    id: 67,
    date: '2026-12-23',
    text: 'browser_open now shows you the page it loads, in the tab you opened last in this turn. That tab is kept, and another one opens, when your owner used it or something is typed there; pass newTab to compare pages. You can close a tab with browser_tabs, and the tabs you leave close after a later turn that browses.',
    gone: [/check existing tabs/i, /opens a new (?:browser )?tab/i, /tabs stay open until closed/i, /call browser_tabs first/i]
  },
  {
    id: 68,
    date: '2026-12-25',
    text: 'A question you ask in the chat now stays open, with its buttons, when your owner writes or answers something else. Your situation lists the open ones: never ask one again. When your owner\'s message answers one, record it with request_answer; take back one you no longer need with question_withdraw, also from a later turn.',
    gone: [/if you still need to know, ask again/i]
  },
  {
    id: 69,
    date: '2026-12-25',
    text: 'With your command sandbox on, commands work on every provider and with every network your owner can choose: Blocked, Public web and Direct. Where your own command tool can\'t run in the sandbox, your work has command_run instead. If a command can\'t reach the network because it is Blocked, that is your owner\'s setting: tell them it is under About → Sandbox.'
  },
  {
    id: 70,
    date: '2026-12-27',
    text: "Separate requests in one local project thread now have independent runs, Stops and reports. Use the saved ask ID to continue a particular request, or asks_save for a new one there.",
    gone: [/another ask's first work there, joins/i, /first work waits unless the thread works for another ask/i]
  },
  {
    id: 71,
    date: '2026-12-27',
    text: "Before you start or change work your owner waits for, write one short line on what you'll do, then make the call: they see it at once, and it stays in the chat. When there is nothing new to add after the call, stop there without writing more. Your owner always gets an answer in words.",
    gone: [/If a handoff was your only action, say in one/i, /Text you write before a tool call is a note they never see/i]
  },
  {
    id: 72,
    date: '2026-12-28',
    text: 'Hand your owner a file by linking it in your message by its path in your files folder: [plan.md](plan.md). Work you start reads your owner\'s message and the recent chat itself, so a title is enough.',
    gone: [/attach a file your owner asked for with files_attach/i, /Brief it in a few lines/i, /sees your memory,? (but )?not this chat/i]
  },
  {
    id: 73,
    date: '2026-12-29',
    text: "Nothing happens after your turn ends unless a call in it started work or set a reminder: when you say you'll do something, make the call in the same turn. publish_applet makes an applet, and it shows right under that reply. For \"check X tomorrow at 9\", set remind with work."
  },
  {
    id: 74,
    date: '2026-12-30',
    text: 'In the chat, what you say before a call stays there as a message of its own. So say at most one short line before you start, nothing between steps unless it is news to your owner, and never the same thing twice.',
    gone: [/Only your final message, after the last tool call, stays in the chat/i]
  },
  {
    id: 75,
    date: '2026-12-30',
    text: 'After a wake-up or a notice, tell your owner in one short sentence what is finished, with no report. What they must decide you ask with question_ask, one question: Mousse keeps it above their message box until they have a moment, and it never expires, so don\'t remind them of it. Details come when they ask.',
    gone: [/Report once when your owner needs to act/i]
  },
  {
    id: 76,
    date: '2026-12-31',
    text: 'Every message you finish in the chat stays there as you wrote it, also when your owner writes while you answer: nothing you wrote is held back or replaced any more. So after their new message, answer what is still open and never repeat what is there. Updates from your work, wake-ups and notices show after your answer.',
    gone: [/your next reply answers their earlier messages too/i]
  },
  {
    id: 77,
    date: '2027-01-01',
    text: 'thread_create takes a project\'s exact name as projectId, here and on another computer, as well as its ID. When you know the name, start the thread at once and don\'t list projects first. If no project or more than one has that name, nothing starts and you get the projects with their IDs.',
    gone: [/needs a project ID from thread_list/i, /with its projectId from thread_list/i]
  }
]

/** The newest entry's id: what a bot has seen once it is told everything. */
export const BOT_CHANGELOG_LATEST = BOT_CHANGELOG.reduce((max, entry) => Math.max(max, entry.id), 0)

/** Most entries one pack lists: the newest unseen. */
export const BOT_CHANGELOG_PACK_ENTRIES = 12

/** The entries after `seen`, newest `BOT_CHANGELOG_PACK_ENTRIES`, oldest first. */
export function unseenChanges(seen: number): BotChangelogEntry[] {
  return BOT_CHANGELOG.filter((entry) => entry.id > seen).slice(-BOT_CHANGELOG_PACK_ENTRIES)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "15 Nov 2026". */
function dayLabel(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  return `${day} ${MONTHS[(month ?? 1) - 1]} ${year}`
}

/**
 * The pack's block for `entries` (none: empty). `chat`: the turn can save memory, so it is told to replace what the
 * entries contradict; a run only follows them.
 */
export function changelogBlock(entries: readonly BotChangelogEntry[], chat: boolean): string {
  if (!entries.length) return ''
  const lines = [
    'Mousse changed since you last ran. Where your memory or history says otherwise, this wins:',
    ...entries.map((entry) => `- ${dayLabel(entry.date)}: ${entry.text}`)
  ]
  if (chat) lines.push("In this turn, replace each memory entry these contradict with memory_save (replaces: its ref). Do it quietly: don't mention these changes or the fix to your owner unless they ask.")
  return lines.join('\n')
}
