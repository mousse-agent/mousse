import type { GroupTurnBegun } from '../../shared/groupTurn'
import type { Starter } from '../../shared/access'
import type { OtherComputerBotsStatus } from '../../shared/bots/personal/botMessages'
import type { BotChatContext, BotChatContextInput, BotChatEpochSide, BotEpochTools } from './memory/contextPack'
import type { BotChatEpochEnd } from './memory/contextBudget'
import type { BotChip } from '../../shared/bots/personal/chat'
import type { BotChipCall, BotChipContext } from '../../shared/bots/personal/chips'
import type { BotLane, BotModelPick, BotModelSlots, BotSchedule, BotWorkModelName } from '../../shared/bots/personal/definition'
import type { BotModelRows, BotPickMiss } from '../../shared/bots/personal/modelSlots'
import type { BotQuestionAsk, BotQuestionStatus } from '../../shared/bots/personal/questions'
import type { BotCard } from '../../shared/bots/personal/cards'
import type { BotWakeEvent } from '../../shared/bots/personal/wakes'
import type { BotJob, BotJobStopCause, WorkStanding } from '../../shared/bots/personal/jobs'
import type { JobSetupFailure } from '../../shared/bots/personal/jobs'
import type { BotSandboxPolicy } from '../../shared/bots/personal/sandbox'
import type { BotJournalKind, BotJournalWho, BotMemoryEntry, BotMemoryForgetResult, BotMemoryListing } from '../../shared/bots/personal/memory'
import type { Enforceability, ProviderSelection, RunPolicy } from '../../shared/harness/types'
import type { BotStoreTx } from './store/BotStore'
import type { BotMemoryStore } from './memory/BotMemoryStore'
import type { ReviewOffer } from './memory/itemReviews'
import type { OwnerAskLaunch, OwnerAskLaunchKind, OwnerAskLaunchResult, OwnerAskTarget } from './ownerAsks'
import type { PermissionMode } from '../../shared/permissionMode'

/**
 * The seams between Bot Phase 1's work packages (docs/plans/bot-architecture.md §7.1). `BotEngine`
 * is WP2's alone; the runtime (WP1), the tools and model choice (WP3) and memory (WP6) reach it
 * only through these interfaces, and each package exports a factory that `MmsProfileServices`
 * wires. Interfaces only.
 */

export type { BotStoreTx } from './store/BotStore'

/** Process control of bot dispatches, outside the daemon's event loop. WP1 implements; WP2's engine calls. */
export interface BotProcessSupervision {
  /** Records a dispatch and its deadline before its runtime starts. */
  arm(d: { dispatchId: string; activationId: string; deadlineAt: number }): void
  /** The runtime reported its process: writes `child_pid`/`child_group` and starts the supervisor. */
  attach(dispatchId: string, proc: { pid: number; pgid: number }): void
  /** Resolves when the dispatch's process group is gone, and writes `exit_at`. */
  settled(dispatchId: string): Promise<{ exitAt: string } | { stillAlive: true }>
  /** At startup: kills the recorded groups of unfinished dispatches and folds supervisor journals in. */
  reconcile(): Promise<Array<{ dispatchId: string; exitAt?: string }>>
}

/**
 * Why no model could be chosen. Never shown as such: it becomes a `BotError` in plain words. `pick_unavailable`: a model
 * the owner picked on an entry can't run there (#673), and nothing else is tried; `all_limited` also covers a pick at
 * its usage limit.
 */
export type BotModelProblem = 'no_provider' | 'named_unavailable' | 'all_limited' | 'pick_unavailable'

/** A pick that can't run (#673), and why: the chat says so once, to the owner only (`modelSlots.ts`). */
export type { BotPickMiss, BotPickReason } from '../../shared/bots/personal/modelSlots'

export type BotModelResolution =
  | { selection: ProviderSelection }
  | { problem: BotModelProblem; until?: string; instanceId?: string; missed?: BotPickMiss }

/** The model choice (§5.6, #673). WP3 implements; WP2's engine calls at the first dispatch of each activation. */
export interface BotModelResolver {
  /**
   * A turn's model. A pick on an entry runs there, at its reasoning level, or not at all: at its usage limit
   * `all_limited` with the reset, otherwise `pick_unavailable` with `missed`. A pick by name from an older bot, and a row
   * on which Mousse chooses (null), resolve as before picks: by name across entries, else by usage.
   */
  resolve(input: { botId: string; pick: BotModelPick | null; policy: RunPolicy }): Promise<BotModelResolution>
  /** A bot turn on `instanceId` hit its usage limit; skip it until `until`. */
  markLimited(instanceId: string, until: string): void
  /** The owner's Resume: forget `instanceId`'s limit, so the next turn tries it again. */
  clearLimited?(instanceId: string): void
}

/**
 * Whether an instance's runtime can hold a bot's policy: `checkPolicy` with the bot's compiled
 * policy and the driver's bot authority. WP1 adds it to the gateway; WP3's candidates call it.
 */
export interface BotRuntimeHold {
  canHoldBot(instanceId: string, policy: RunPolicy, model?: string): Enforceability
}

/** What became of a note to work. `other_starter`: it isn't known which device the work or the note came from. */
export type BotWorkNoteOutcome = 'noted' | 'held' | 'ended' | 'not_found' | 'question' | 'approval' | 'waiting' | 'other_starter'

/** Asked from inside a Group: the plan is about that Group alone, and only the bot that made it may ask. */
export interface GroupSetupPlace { groupId: string; by: string; still(): boolean }

/** The engine's side of the bot app tools. WP2 implements; WP3's and WP6's app tools call. */
export interface BotToolHost {
  viewChatAttachment?(botId: string, activationId: string, path: string): Promise<{ name: string; mimeType: string; data: string } | undefined>
  ownerAsks?: {
    save(botId: string, from: string, texts: readonly string[], memory: BotMemoryStore): Array<{ ask: string; item: string; text?: string }>
    reserve<T>(botId: string, from: string, caller: string, input: {
      ask?: string; kind: OwnerAskLaunchKind; destination: string; payload: T; retryFrom?: string; target?: OwnerAskTarget
    }): OwnerAskLaunch<T> | undefined
    /**
     * A send with no saved ask that `reserve` let through, to a thread here: the run a restart cut off there that it
     * carries on (`recover`), and, for a restart the owner's tap chose, the key that makes it that tap's one operation on
     * the thread (`key`, after the turn's request prefix). Throws when the turn may not send it now, with the next step.
     */
    unsavedSend(botId: string, from: string, threadId: string, target: OwnerAskTarget): { recover?: string; fence?: string; key?: string }
    /**
     * Work to a thread on another computer, whose state can't be read here: throws, before anything is sent, unless the
     * turn is the owner's own message or the work is ordinary work on a job known to have ended by itself, and unless
     * the mode that computer gave the thread (`mode`, when known) is within the turn's and the saved ask's (`key`) device.
     */
    remoteSend(botId: string, from: string, threadId: string, input: { computer: string; mode?: PermissionMode; key?: string }): void
    settle(botId: string, from: string, launch: OwnerAskLaunch, result: OwnerAskLaunchResult & {
      title?: string; project?: string; sent?: string
    }): { jobId: string } | undefined
    /**
     * `send`: a message of work, which a restart the owner's tap chose for that thread may be; no other call is one.
     * `runId`: the run the call names, whose own ask decides.
     */
    checkThread(botId: string, from: string, threadId: string, options?: { send?: true; runId?: string }): void
    /** The one saved ask the thread works on now: that of its running turn, or the only one an idle thread has. */
    trackedThread(botId: string, threadId: string): string | undefined
    /** Whether any saved ask of the bot works in the thread, running or not. */
    hasAsks(botId: string, threadId: string): boolean
    /** Saved work joins its current attempt alone. An unsaved message cannot join a saved ask. */
    joins(botId: string, ask: string | undefined, threadId: string, runId: string): boolean
    /** Whether the turn was issued for one ask on the thread while it now works on another: it may inform that one, never steer it. */
    givenOther(botId: string, from: string, threadId: string): boolean
    /** A job's thread on another computer ended (`thread_wait` there); `stoppedBy`: who or what stopped it, when known. */
    remoteEnded(botId: string, threadId: string, runId: string, status: 'done' | 'failed' | 'stopped', stoppedBy?: BotJobStopCause): void
    /** The live main turn `runId` opened finding `ref` with memory_read. */
    reviewRead(botId: string, from: string, runId: string, ref: string): void
    /** A finding was given to other items. */
    reviewsChanged(): void
    /** The reviews the live main turn `runId` holds, for its own item saves (`BotItemSave.reviews`). */
    reviewsHeld(botId: string, from: string, runId: string): ReviewOffer[]
    /** Only a live owner chat or the principal worker for the current attempt may record claims. */
    evidence(botId: string, from: string, runId: string, item: string): { ask: string; attempt?: string; outside: boolean } | undefined
    item(botId: string, from: string, input: { ask?: string; id?: string; source?: string; state?: string }): string | undefined
    attempt(botId: string, ask: string): string | undefined
  }
  /**
   * The bot activation a thread's turn belongs to. Lane and bot always come from here, never from
   * tool arguments; `memoryLane` is the activation's memory rights (missing means run notes only); `role` is the calling thread's (a consult calls from a `context` thread); `outside`: something from outside has reached the turn (`BotActivationRow.readOutside`); `passwords`: the memory entries whose password its owner let it look up since.
   */
  activationOf(threadId: string): { botId: string; activationId: string; starter: Starter; lane: BotLane; memoryLane?: BotLane; role?: 'home' | 'activation' | 'context' | 'subagent'; outside?: boolean; passwords?: string[] } | undefined
  schedules: {
    /** `from`: the turn that adds it; its next message shows the automation as a card (`card`). */
    add(botId: string, s: { when: BotSchedule['when']; prompt?: string; say?: string; until?: string; onlyIfChanged?: import('./pageChecks').PageSetting }, from?: string): { scheduleId: string; label: string; card?: true }
    /** `from`: the chat turn that removes it; its next message shows it as removed. */
    remove(botId: string, scheduleId: string, from?: string): boolean
    /** The calling thread ends only the schedule on its own activation. */
    done?(threadId: string, why: string): void
    /** `from`: the chat turn that lists them; its next message shows each as a card, as `add` does. */
    list(botId: string, from?: string): Array<{ scheduleId: string; label: string; nextAt?: string; leftOff?: string }>
  }
  /** `look`: the fields given replace the bot's own, the rest stay. */
  setProfile(botId: string, p: { name?: string; description?: string; look?: Partial<import('../../shared/bots/personal/look').BotLook> }): void
  /** `get_profile`: the bot's own profile, read where each part is kept. Absent: no profile here. */
  profile?(botId: string): import('./profile').BotProfileFacts
  /**
   * `use_model` (#673), one of the Runs on choices. `now`: this activation only, by a reload; `always`: on `rows`, saved
   * as a revision with no re-approval. The answer says whether anything changed.
   */
  setModel(botId: string, activationId: string, scope: 'now' | 'always', change: BotModelChange): { changed: boolean }
  /** The owner's own words in a chat activation: its owner messages, oldest first (`use_model` checks them). */
  ownerWords(botId: string, activationId: string): string
  /**
   * Whether a turn the owner's message did not start may still name a model for work (`work_start`): one that carries on
   * their request (a wake, a notice, work, a schedule), never outside input (`BotEngine.outsideRooted`). Absent: only the
   * owner's own words do.
   */
  mayPickWorkModel?(botId: string, activationId: string): boolean
  /**
   * `save_owner_name` (docs/plans/what-bots-call-you.md): saves what every bot calls the owner when one message the owner
   * typed in this chat activation names it; otherwise why not. Absent: not here.
   */
  saveOwnerName?(botId: string, activationId: string, name: string): { saved: true } | { refused: string }
  /** The bot's rows as they are now (`use_model` keeps a row on its entry when two entries offer the model). */
  rows(botId: string): BotModelSlots
  /**
   * The chat's work (docs/plans/bot-always-free.md): runs beside the chat that report back. `from` is the chat
   * activation that hands it off; `key` makes a repeated call start nothing new.
   * `model`: the model the owner asked for this work alone, one of the Runs on choices, kept with the work as its own
   * pick (`BotWorkModel`); the bot's rows stay as they are. `slot`: one of the owner's custom slots, which it runs on
   * instead of the Work row; one the bot doesn't have is refused and nothing starts.
   */
  work: {
    start(botId: string, from: string, input: { title: string; brief: string; key: string; model?: BotWorkModel; slot?: string; worker?: string }): Promise<BotWorkStarted>
    replay?(botId: string, workId: string): BotWorkStarted | undefined
    list(botId: string): BotWorkList
    stop(botId: string, workId: string, starter: Starter): Promise<'stopped' | 'ended' | 'not_found'>
    /** `from`: the chat activation that passes it on (its owner's message is the note's source). */
    /** `question`: the work waits for the owner's answer to its question and takes nothing else until then. */
    note(botId: string, workId: string, note: string, from?: string): BotWorkNoteOutcome
    /**
     * When a note reaches the work: `now` (at its next step, while it runs), `after_compaction` (its runtime is making
     * room in its context: once that ends, within minutes), `step_end` (when its current turn ends: its runtime takes no
     * notes while it runs), or `start` (when it starts or goes on).
     */
    reach?(botId: string, workId: string): 'now' | 'after_compaction' | 'step_end' | 'start'
    /**
     * Whether a note chat activation `from` passes on carries the owner's own message: false on a turn no owner message
     * started (a job notice, a wake), whose note is the bot's own update and is never credited to the owner.
     */
    fromOwner?(botId: string, from: string): boolean
  }
  /** `mcp_servers`: the owner's MCP servers the bot may ask for, and whether it holds their tools. Absent: none here. */
  mcpServers?(botId: string, lane: BotLane): Promise<BotMcpListing>
  /**
   * `question_ask` (issue #1123): a question to the owner with answers to tap, shown under a chat turn's reply, or at once
   * from work, which then waits for the answers. `asked` is false, with why, when it was not kept (a repeat, a permission
   * asked first, a turn never offered it). Absent: no questions here.
   */
  questions?: {
    /** `follow`: what happens if the owner doesn't answer (absent: nothing, as an earlier build kept it). */
    ask(botId: string, activationId: string, asks: readonly BotQuestionAsk[]): { asked: boolean; text: string; questionIds?: string[] }
    /**
     * `question_ask` with `threadRequest` (docs/plans/owner-answer-relay.md): a chat turn shows its owner the question a
     * thread it started waits on, in the thread's words and options. Absent: no thread questions here.
     */
    askThread?(botId: string, activationId: string, requestId: string): { asked: boolean; text: string; questionIds?: string[] }
    /**
     * `question_withdraw` (issue #1446): the activation takes back an open question it asked. `withdrawn: false` with the
     * question's status (and the owner's answer) when it was no longer open; `refused` when it is not this activation's.
     */
    withdraw?(botId: string, activationId: string, questionId: string): { withdrawn: true } | { withdrawn: false; status: BotQuestionStatus; answer?: string } | { refused: string }
    /**
     * `question_answer`: a chat turn the owner's own message started passes on to work the answer they gave in the chat
     * to the question it waits on; `title` is the work's.
     */
    relay(botId: string, activationId: string, questionId: string, answer: string, requestKey?: string): { ok: true; title: string; chat?: true; replayed?: true } | { ok: false; text: string }
    /** Whether `questionId` is a question this bot asked its owner itself (its work or its chat, not one it showed for a thread), in any state (`request_answer`'s kind). */
    asked?(botId: string, questionId: string): boolean
  }
  /** Why turn `activationId` may not save these changes of settings now, in words for the bot: they wait for the owner. */
  settingsHeld?(activationId: string, changes: unknown): string | undefined
  /** Whether a webhook request started the turn run `runId` is of (`BotEngine.webhookRooted`); undefined: no turn's run. */
  webhookRun?(runId: string): boolean | undefined
  /** Mousse's line about settings turn `activationId` changed, with what its Undo goes by (`putSettingsBack`). */
  settingsChanged?(activationId: string, changed: readonly import('../../shared/bots/personal/mousseSettings').SettingChanged[], undo: import('../../shared/bots/personal/cards').BotSettingsUndo): void
  /**
   * `show_card` (issue #1123): a small card, already checked for shape (`cardOf`), kept for the turn's next message. A
   * gallery's pictures are checked here to be pictures in the bot's files folder. `shown` is false, with why, when it was
   * not kept. Absent: no cards here.
   */
  cards?: {
    show(botId: string, activationId: string, card: BotCard): { shown: boolean; text: string }
  }
  /**
   * Messages to the owner's other bots (`bot_list`, `bot_send`). `from` is the turn that sends: a chat turn, or work the
   * owner asked for. `send` throws, with why in words for the bot, when the message can't go. Absent: none here.
   */
  bots?: {
    /**
     * `botId`: what an address (`bot:<name>`) records, so a retry reaches the same bot after a rename; never shown to a
     * bot. `starter`: whoever started the turn that asks; the bots of computers its work may not reach are left out. A bot of another computer (`computer`, with the Mousse version it runs as `computerVersion`) is named by its qualified id, and is `offline` while that computer is.
     */
    list(botId: string, starter: Starter): Array<{ botId: string; name: string; does: string; paused?: true; computer?: string; computerVersion?: string; offline?: true; replyOnly?: { left: number; until: string } }>
    /**
     * A bot `named` that turn `from` of bot `botId` may message though it is not listed: one whose message it may still
     * answer (`replyOnly` in `list`), or one its owner tagged by name (`@Name`) in the message that started the turn,
     * which a computer of theirs that has it picks up (`botOutbox.ts`). Absent, or undefined: none.
     */
    channel?(botId: string, from: string, named: string): { botId: string; name: string } | undefined
    /** The owner's other computers whose bots can't be messaged now, and why (`bot_list`). Absent: none are known. */
    elsewhere?(starter: Starter): Array<{ computer: string; status: OtherComputerBotsStatus; note: string }>
    /**
     * `held`: past its chain's limit, it waits for the owner's Continue or Stop (issue #1443). `to` is the bot's name or
     * id. `requestKey`: the call's key; a send under a key the sender used before returns what that one did
     * (`replayed`), whether it was delivered or held, and sends nothing.
     */
    send(botId: string, from: string, input: { to: string; message: string; requestKey?: string; handoff?: string }): Promise<{ to: string; held?: { holdId: string }; replayed?: true; joined?: true; queued?: { computer?: string } }>
    /**
     * `bot_offer` (issue #2490): the chat turn `from`, started by the owner's message from another computer, offers a
     * message for a bot there, kept in this bot's chat for the owner to send from that computer. `computer`: its name.
     * Throws, with why in words for the bot, when it can't be offered. Absent: no offers here.
     */
    offer?(botId: string, from: string, input: { message: string; to?: string; requestKey?: string }): { offerId: string; computer: string; replayed?: true }
  }
  /**
   * Group setups (`groupSetup.ts`): what a plan may name, and a plan put before the owner. A refusal's words are for the
   * bot. Absent: no Groups here.
   */
  groupSetups?: {
    read(botId: string, from?: GroupSetupPlace): Promise<unknown>
    propose(botId: string, plan: unknown, from?: GroupSetupPlace): Promise<{ setupId: string }>
  }
  /** The Group and the bot's ID there, in a turn that answers in a Group, and whose words began it (`BotEngine.groupTurn`). */
  groupTurn?(threadId: string): { groupId: string; by: string; begun?: GroupTurnBegun } | undefined
  /** One-off reminders: said at a time, or work started then. Wakes are listed and cancelled with them. */
  reminders: {
    /** The turn's next message shows it as a card (`card`). */
    add(botId: string, from: string, input: { dueAt: string; text: string; work?: { title: string; brief: string } }): { reminderId: string; dueAt: string; already?: true; card?: true }
    /**
     * `wake`: it is a wake, and what it waits for ("when acme/app#12 merges", "at its time"). `from`: the chat turn that
     * lists them; its next message shows each reminder (not a wake) as a card.
     */
    list(botId: string, from?: string): Array<{ reminderId: string; dueAt: string; text: string; ownerSet?: boolean | null; work?: string; wake?: string }>
    /** `from`: the chat turn that cancels it; its next message shows it as removed. */
    cancel(botId: string, reminderId: string, from?: string): boolean
  }
  /**
   * `wake`: the bot carries on by itself in its own chat, at a time (`dueAt`) or once `event` happens, giving up after
   * `hours`. `from` is the chat turn that sets it. Throws, with why in words for the bot, when it can't be set. Absent: no
   * wakes here.
   */
  wakes?: {
    wait?(botId: string, from: string, input: { brief: string; dueAt?: string; event?: BotWakeEvent; hours?: number }): Promise<{ wakeId: string; dueAt: string; label: string }>
    add(botId: string, from: string, input: { brief: string; dueAt?: string; event?: BotWakeEvent; hours?: number; ask?: string }): Promise<{ wakeId: string; dueAt: string; label: string }>
  }
  /**
   * The ledger (docs/plans/bot-context.md §16): a job the turn `from` handed to one of the owner's threads, by sending it
   * `sent` (a first message, or a message to a thread it already had). Kept in `bots.db` with who asked and what; the bot
   * is told in its chat when the thread finishes or waits for a person. A thread still working on an earlier job of the
   * bot keeps that job. Absent: no ledger here.
   */
  jobs?: {
    open(botId: string, from: string, input: { threadId: string; title: string; project?: string; sent: string; runId?: string }): { jobId: string }
    /**
     * The run that started job `jobId` never started its agent: its thread's worktree could not be set up. The job ends
     * as failed with why, once, unless it already moved or ended. Absent: the caller waits for setup instead.
     */
    setupFailed?(botId: string, jobId: string, failure: JobSetupFailure): void
    /**
     * The job the call that started `threadId` opened, ended or not, for a retry of that call (its first reply was lost):
     * the same job as the first answer named. Undefined when it opened none.
     */
    launched?(botId: string, threadId: string): { jobId: string } | undefined
    /**
     * A message thread `threadId`, which bot `botId` started, sends the bot while it works (`message_parent`): a notice
     * turn in the bot's chat, keyed by `requestKey` so a retry replays. `tagged`: the thread did not start the bot; the
     * person tagged the bot in that thread (`thread_send` to `bot:<id>`). Throws, with why
     * in words for the thread, when it can't be sent. Absent: threads here can't message their bot.
     */
    /** `starter`: the devices the message came from (with `tagged`, each must reach the bot here: `bots_off_there`, `bot_not_shared`); absent: those of the thread's turn now. `maxChars`: the longest a new message may be; a retry of one that went replays whatever its length. */
    message?(botId: string, threadId: string, input: { message: string; title: string; requestKey: string; tagged?: true; starter?: Starter; maxChars?: number }): Promise<{ bot: string; replayed: boolean }>
    /**
     * `message` with `tagged` to bot `botId` of another of the owner's computers (`node`), from thread `threadId` here
     * (`bots.threadMessage.send` there). Throws, with a typed code (`OtherComputerBotRefusal`), when it did not go:
     * offline, too old, bot access off, not shared, not confirmed, or the bot there refused it.
     */
    messageElsewhere?(node: string, botId: string, threadId: string, starter: Starter, input: { message: string; title: string; requestKey: string }): Promise<{ bot: string; replayed: boolean }>
    /**
     * Turn `from` of bot `botId` answers thread `threadId` of another computer that this computer can't reach (paired
     * one way), over the link that thread's message came in on (`BotEngine.replyToThreadElsewhere`): only a thread that
     * messaged the bot within 24 hours, a few answers per message, text only. Undefined: no such right. Throws, in words
     * for the bot, when it can't be kept.
     */
    replyElsewhere?(botId: string, from: string, threadId: string, input: { message: string; requestKey: string; computer?: string }): { queued: true; replayed: boolean; left: number; until: string } | undefined
  }
  /**
   * Background commands (`watch_start`, `watch_list`, `watch_stop`): a command that runs beside the bot and wakes it in its
   * chat when it exits, prints a line matching `match`, or reaches its time limit (`minutes`). `from` is the chat turn that
   * starts it. Throws, with why in words for the bot, when it can't start. `sandbox`: the bot's sandbox for Mousse's
   * runner as the turn read it (`BotCommandSandbox.runner('watcher')`); `local`: the bot's own sandbox network it joins
   * (`BotCommandSandbox.localNetwork`), absent for a network of its own. Absent: none here.
   */
  watchers?: {
    start(botId: string, from: string, input: { command: string; brief: string; title?: string; match?: string; minutes?: number; sandbox: BotSandboxPolicy; local?: { enter: readonly string[] }; requestKey?: string }): { watcherId: string; until: string; replayed?: true }
    list(botId: string): Array<{ id: string; title: string; command: string; match?: string; startedAt: string; until: string; lastLine?: string }>
    stop(botId: string, watcherId: string): boolean
    /** All of one command's kept output, while it runs and for a while after it ended (`watch_list` with its id). */
    output?(botId: string, watcherId: string): import('./watchers').WatcherOutput | undefined
  }
  /**
   * Chat turn `activationId` was given, over a tool, how a background command or a thread's run ended: it answers that, so
   * no turn of its own starts for the same end (`BotEngine.resultRead`). Returns whether the
   * bot's work that run did goes on, as its subagents still work: its end is then still to tell.
   * `goesOn`: another computer said so of its run in its thread `threadId`. Absent: nothing keeps track.
   */
  resultRead?(botId: string, activationId: string, result: { watcherId: string } | { runId: string; goesOn?: true; threadId?: string }): boolean
}

/**
 * `mcp_servers`' answer: each server by its name (and id), a line of Mousse's own about it, whether the bot holds its
 * tools, whether it is answering, and whether it is still starting (no tools listed yet). Nothing of the server's own
 * text but its tools' names.
 */
export interface BotMcpListing {
  servers: Array<{ server: string; id: string; about: string; yours: 'yes' | 'no' | 'no: switched off by your owner'; answering?: false; starting?: true }>
  note: string
}

/** What `use_model` changes: a pick among the Runs on choices, on this activation (`now`), or on `rows` with `always` (all by default). */
export interface BotModelChange { pick: BotModelPick & { instanceId: string }; rows?: BotModelRows }

/**
 * A model one piece of work was asked to run on: the pick (an entry, its model and a reasoning level, with the entry's
 * sign-in now) and its names for the work line.
 */
export interface BotWorkModel {
  pick: BotModelPick & { instanceId: string }
  name: BotWorkModelName
}

/** The chat turn that started work. `asked`: the owner's messages it had read, when they were several: the work is given them all. */
export interface BotWorkChat {
  turn: string
  asked?: string[]
}

/** `work_start`'s answer: the work's id, and whether it runs now or waits behind others (their titles). */
export interface BotWorkStarted {
  /** Actual binding of a requested worker, once chosen. */
  worker?: string
  /** This request found existing work; no new activation was started. */
  replayed?: true
  workId: string
  status: 'started' | 'queued' | 'ended'
  ahead: string[]
  /** The model the work line names: one the owner asked for this work alone, when it is not the bot's usual one. */
  model?: BotWorkModelName
}

/** `work_list`'s answer: what runs or waits now, and the last few that ended. */
export interface BotWorkList {
  /**
   * `waitsFor: 'answer'`: held while it waits for the owner's answer to `question` (`question_answer` passes on an answer
   * they gave in the chat). `standing`: how it stands in the words its bot reads (`standingWords`).
   */
  now: Array<{ workId: string; title: string; standing: WorkStanding; status: 'running' | 'queued' | 'waiting_for_internet' | 'paused'; startedAt: string; doing?: string; kind: 'work' | 'schedule'; wait?: { dueAt: string; event: BotWakeEvent | null }; waitsFor?: 'answer'; question?: { questionId: string; question: string } }>
  recent: Array<{ workId: string; title: string; status: 'done' | 'failed' | 'stopped'; endedAt: string; report?: string }>
}

/** Where a call happened, for the activity sink. */
export interface BotActivityContext {
  botId: string
  activationId: string
  dispatchId: string
}

/** Activity chips (§5.8). WP3 implements; WP2's engine wires it into the authority and drains it at settle. */
export interface BotActivitySink {
  /**
   * Every call the authority allowed: a live chip, emitted as `bots.activity` at most 4 a second. `own`: the provider's
   * own storage (`BotChipCall.own`), which shows no chip of its own.
   */
  onAllowed(ctx: BotActivityContext, call: { tool: string; input: unknown; own?: true }): void
  /** An app tool returned: its outcome chip, if it has one. */
  onAppResult(ctx: BotActivityContext, tool: string, result: unknown): void
  /** The dispatch settled: its rolled-up chips for the message row, and the list is cleared. */
  drain(dispatchId: string): BotChip[]
  /**
   * As `drain`, with the calls the chips were rolled up from. A turn that goes on in another (the turn cap, a question)
   * carries its calls rather than its chips, so the message that ends the work rolls them all up as one: "saved 30
   * files", not "saved 2 files" once for each turn.
   */
  drainCalls?(dispatchId: string): { chips: BotChip[]; calls?: BotActivityCalls }
}

/** One dispatch's calls as the chips read them, and where they happened (`rollUpChips`). */
export interface BotActivityCalls {
  calls: BotChipCall[]
  context: BotChipContext
}

/** How a dispatch ended, for capture. */
export type BotDispatchEnd = 'settled' | 'wall' | 'reload' | 'stopped' | 'failed'

/**
 * What a private chat turn's view of the work that goes on is built from, beside the bot's own work in its situation:
 * the jobs, and what the owner's messages in this turn point at, resolved from their records. Apart from the jobs, it only
 * decides what a view too long for its budget shows first: nothing here targets or permits an action.
 */
export interface BotChatWork {
  /** Idle private workers offered only in the owner’s private chat. */
  workers?: readonly { workId: string; title: string }[]
  /** The bot's jobs on threads that still work or wait for a person. */
  jobs: readonly BotJob[]
  /** The work and jobs whose own message the owner replies to, by id. */
  replyTo: readonly string[]
  /** The work and jobs of the same request as this turn or a message it replies to, by id. */
  related: readonly string[]
  /** What the owner wrote in this turn, joined messages included. */
  words: string
  /** When the bot's work last took a note, by its id. */
  touched: Readonly<Record<string, string>>
}

/**
 * The context packs (bot-context.md §5). WP6 implements; WP2's engine calls at each main dispatch.
 * The initial packs can be reused on retry. Work continuations and recovery read the current pack.
 */
export interface BotContextProvider {
  /** The chat pack, placed in `turnPreamble` right after `clearConversationContext(homeThreadId)`. */
  /** `compact`: a compact turn's (`BotPromptProfile`), with the short memory protocol (`BOT_LOCAL_MEMORY_PROTOCOL`). */
  chatPreamble(input: { botId: string; activationId: string; work?: BotChatWork; compact?: true }): Promise<string>
  /**
   * With chat epochs on (docs/plans/bot-context.md §14): the chat turn's pack, the base of a new epoch (`fresh`: the
   * engine clears the home context first) or the delta of the running one (the turn resumes the thread's conversation).
   */
  chatContext?(input: BotChatContextInput): Promise<BotChatContext>
  /**
   * The whole chat pack, built now and not frozen: what a turn on a running epoch is given again after its runtime
   * compacted the conversation (its own pack holds only what was new).
   */
  chatPackNow?(input: { botId: string; activationId: string; work?: BotChatWork; compact?: true }): string
  /**
   * The current work list for a message joining a live turn. Empty on Group turns.
   */
  chatWorkNow?(input: { botId: string; activationId: string; work: BotChatWork }): string
  /**
   * The runtime opened a new conversation in place of the one the turn was to go on in: the whole pack, now the turn's
   * own (a continuation sends it again), and the running epoch goes on from it.
   */
  chatReplaced?(input: Omit<BotChatContextInput, 'start' | 'keep'>): BotChatContext
  /**
   * Ends a side's chat epoch (`BotChatEpochSide`), or both when `side` is absent: that side's next turn starts from a
   * cleared context (`/clear`, a runtime compaction).
   */
  endChatEpoch?(botId: string, reason: BotChatEpochEnd, side?: BotChatEpochSide): void
  /** The list of Mousse tools the running chat epoch `epochId` holds: a later turn of it lists them only when they changed. */
  epochTools?(botId: string, epochId: string): BotEpochTools | undefined
  /** The run brief. `scheduleId` absent: a manual run, or work; `chat`: the chat turn that started it, for work. */
  runPreamble(input: { botId: string; activationId: string; scheduleId?: string; chat?: BotWorkChat; input: string; compact?: true }): Promise<string>
  /** Rebuild from current records after a compaction, continuation or session replacement. */
  runPackNow(input: { botId: string; activationId: string; scheduleId?: string; chat?: BotWorkChat; compact?: true }): string
  /**
   * After every dispatch, including one ended by a wall or a reload. It runs capture for the dispatch's
   * thread and moves the chat window and summary. If it throws `bot_journal_failed`, the engine fails
   * the activation and sets the stuck error "I can't save my work. Free some disk space."
   * `consult`: the dispatch was a consult of the turn, not the turn itself.
   * `memoryLane`: derived by the engine from the activation key; only chat rights allow the wish fallback.
   */
  afterDispatch(e: { botId: string; activationId: string; dispatchId: string; lane: BotLane; memoryLane?: BotLane; threadId: string; endedBy: BotDispatchEnd; consult?: true }): Promise<void>
  /**
   * After a chat turn's reply is posted, outside its transaction: what the reply says the bot will still do and no open
   * item names is listed (`trackReplyPromises`). `said`: the message it said before its last tools, when that is its reply.
   */
  afterReply?(e: { botId: string; activationId: string; said?: string }): void
}

/** One journal row to write. `kind` follows bot-context.md §3. */
export interface BotJournalInput {
  botId: string
  kind: BotJournalKind
  lane?: BotLane
  activationId?: string
  threadId?: string
  /** Idempotence key, unique per bot: `bm:<bot_messages.id>`, `<threadId>:<messageId>`, `act:<id>:start` … */
  sourceKey: string
  /**
   * A chat row (`bm:<id>`) that is a thread's message too: that message's capture key (`<threadId>:<messageId>`). The
   * row stands for it, so capture never journals the message apart (`BotMemoryStore.appendInTx`).
   */
  standsFor?: string
  who: BotJournalWho
  /** The content came from outside (a web page, tool output). */
  external?: boolean
  text: string
  json?: unknown
}

/** The dispatch a work thread last ran, once every row the thread holds is in the journal under the work that wrote it. */
export interface BotWorkerCapture {
  threadId: string
  activationId: string
  n: number
  runId: string
}

/** The bot journal. WP6 implements; WP2 calls. It is the only writer of `bot_journal`. */
export interface BotJournal {
  /** Writes a journal row inside the caller's `bots.db` transaction (for `bot_messages` rows and engine events). */
  appendInTx(tx: BotStoreTx, row: BotJournalInput): void
  /** Copies new assistant and tool rows of one bot thread (crash-safe through cursors; idempotent). */
  syncThread(input: { botId: string; threadId: string; lane: BotLane; activationId: string }): Promise<void>
  /**
   * At daemon start, for every bot thread, before `BotScheduler` starts or any activation is
   * admitted. `failedBots`: bots whose journal could not be written (the engine marks them stuck).
   */
  catchUp(): Promise<void | { failedBots: string[] }>
  /**
   * Whether `activationId` was the last to run in the work thread and all of the thread is copied, each row known to be of
   * the dispatch that wrote it. Synchronous, for the transaction that gives the thread to another work: undefined (a write,
   * a dispatch or a Forget since, a row nobody can place, or a thread that can't be read) means the thread is not reused.
   */
  workerCaptured?(input: { botId: string; threadId: string; activationId: string }): BotWorkerCapture | undefined
}

/** Owner-side memory operations. WP6 implements; the `bots.memory.*` handlers and the engine's purge call it. */
export interface BotMemoryAdmin {
  /** Quiet upkeep; calls canTidy only after finding duplicates, before any write. */
  tidyDuplicates?(botId: string, canTidy?: () => boolean): number
  list(botId: string, history?: boolean): BotMemoryListing
  /**
   * Puts dots for each password the bot's memory keeps in a text shown outside its chat (a notification, the bot list).
   * `short`: also for those under four characters, which a text may hold by chance.
   */
  hiding(botId: string, options?: { short?: boolean }): (text: string) => string
  /** What the password entry `id` keeps now is for, in the entry's own words, never the password. Undefined when it keeps none now. */
  passwordFor(botId: string, id: string): string | undefined
  forget(botId: string, id: string): BotMemoryForgetResult
  /** The owner's new words for an entry (`bots.memory.edit`): its next version. */
  edit(botId: string, id: string, text: string): BotMemoryEntry
  export(botId: string, dir: string): Promise<{ files: string[] }>
  reindex(botId?: string): Promise<void>
  /** Removes every memory row of the bot, and nothing of another bot (the 30-day purge). */
  purge(botId: string): Promise<void>
  /** Forgets every current entry of the bot, each as Forget does one (`bots.memory.wipe`); how many were forgotten. */
  forgetAll(botId: string): number
  /**
   * The bot's history goes (`bots.memory.wipe` with `keep: 'saved'`): its journal, chat summary, search rows and run
   * notes; the owner's entries and the bot's notes stay. How many run notes went.
   */
  wipeHistory(botId: string): number
  /**
   * Every memory row of the bot goes (`bots.reset`), but the capture cursors of its threads, which stay so their old
   * rows are never copied back in.
   */
  reset(botId: string): void
}
