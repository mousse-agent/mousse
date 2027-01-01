/**
 * The methods another of the user's computers may call on the computer that runs a thread.
 *
 * This table is the security boundary of the routed API: a method that is not a row here is not
 * reachable. Each row is registered on the owner as its own Net method `routed.<method>` with a fixed
 * capability, and the owner accepts exactly the row's keys before the protocol handler sees the
 * request (many handlers do not reject unknown keys themselves).
 *
 * Changing a row's keys needs a version bump: `net.info` advertises each row's version, a caller
 * sends only the keys the owner's version knows, and `tests/net/bridge/routed/table.test.ts` fails
 * when the keys of a version change.
 */
import { GROUP_MESSAGE_METHODS } from '../groupMessages'
import { GROUP_PERMISSION_METHODS } from '../groupPermissions'
import type { NodeCapability } from '../net/capabilities'
import type { BotLook } from '../bots/personal/look'
import { ROUTED_FILES_KEY, ROUTED_FILES_SINCE, ROUTED_SENT_FILES_KEY, ROUTED_SENT_FILES_SINCE, ROUTED_VIDEO_FILES_SINCE } from './threadFiles'
import { REPLY_IMAGE_MARKUP_SINCE } from '../replyImages'
import { JOB_BY_ID, JOB_BY_ID_WITH_JOBS, JOB_BY_JOB_ID, KEYS, ROUTED_WITH_JOBS, THREAD_AND_PROJECT, THREAD_ROWS, TRANSCRIPT, AUTOMATION_INBOX, AUTOMATION_INDEX, routedTargetRef, type MethodRefs } from './refDeclarations'

/** What a row acts on. */
export type RoutedTarget =
  /** One thread of the owner's profile (`threadId`, or the id fields named by `threadIds`). */
  | 'thread'
  /** A thread (`threadId`) or a project (`projectId`), exactly one of them. */
  | 'folder'
  /** One project of the owner's profile (`projectId`). */
  | 'project'
  /** The owner computer itself: its lists, picker options and registered folders. */
  | 'computer'
  /**
   * A bot of the caller's (`botId`), by id alone: the owner keeps no copy of it, only its files folder
   * (`<profile>/bots/files/<botId>`), which the owner resolves itself. A bot's terminal opens there.
   */
  | 'bot'

/** Where the owner runs a row. */
export type RoutedVia =
  /** The local protocol handler, as a Mousse window on the owner would call it. */
  | 'protocol'
  /** A domain method (`ctx.mms.domains`); the owner adds the profile binding. */
  | 'domain'
  /** The Bridge backend, which already carries the checks written for devices (`MmsRemoteBackend`). */
  | 'backend'

/** What a secondary id has to be, in the thread the call names. */
export type RoutedOwnedId =
  /** A question or approval request that was asked in the thread. */
  | 'question'
  /** A run of the thread. */
  | 'run'
  /** A workflow run of the thread. */
  | 'workflowRun'
  /** A terminal of the thread, or on a `bot` row one of the bot's (`botTerminalOwner`). */
  | 'pty'
  /** Another thread of this profile. */
  | 'thread'

export interface RoutedRow {
  /** The Net capability the caller needs besides "Works on threads". */
  capability: Extract<NodeCapability, 'read' | 'chat' | 'write'>
  /**
   * Durable rows go through the request ledger (`idem`, replay, "may have happened"); the rest run
   * outside it and keep nothing on disk. Every row that changes something is durable.
   */
  durable: boolean
  /** Raised whenever `keys` or `since` change. */
  version: number
  target: RoutedTarget
  /** Every key the owner accepts at `version`. */
  keys: readonly string[]
  /** Keys that must be present. The target's id keys are always checked as well. */
  required?: readonly string[]
  /** The version that added a key; a key not listed here has been there since version 1. */
  since?: Readonly<Record<string, number>>
  /** The params that name the thread the call acts on; the first is the thread. Default `threadId`. */
  threadIds?: readonly string[]
  /** Params that name something that must belong to that thread. */
  owned?: Readonly<Record<string, RoutedOwnedId>>
  /** Params the owner removes before it runs the handler (they only route the call). */
  routeOnly?: readonly string[]
  via: RoutedVia
  /** The device's terminal switch on the owner must be on. */
  terminal?: true
  /**
   * A change that is numbered instead of recorded in the ledger (terminal input and resizes). The call carries
   * `seq`, the owner applies each `(caller, terminal, seq)` once, and nothing is kept on disk for it. The row is
   * not durable, so a lost reply is answered by sending the same number again, never by a fresh request.
   */
  sequenced?: true
  /**
   * A change kept nowhere and safe to send again as it is, so it stays out of the ledger like a read: a thread browser's
   * hold (renewed every few seconds and answered with where it is) and its input (each carries its own number, which the
   * browser applies once), as a bot's browser's are, and getting a thread's agent ready (`thread.prepare`), where each
   * call starts the same time again; a Google sign-in's start, which starts over.
   */
  live?: true
  /** Only a call that names an absolute `path` of the owner (`projects.open`, a clone's folder, browsing folders) may. */
  absolutePath?: true
  /**
   * Keys whose value may be sent ahead through `routed.stage.open` and `routed.stage.part` instead of inline (a large message, an
   * image, a file's content) and named in `stagedValues`. The owner puts the value back before it checks
   * the call, so a staged call is held to the row's keys exactly like an inline one.
   */
  stageable?: readonly string[]
  /**
   * The fields of the call and its result that carry references to threads, projects, bots or jobs
   * (`refDeclarations.ts`). The router reads only these; the param that picks the computer (`target`) is filled in
   * from `target` and `threadIds`.
   */
  refs: MethodRefs
}

/**
 * A message a thread there keeps for the thread on the calling computer that started it (`message_parent`): its words
 * while it waits, else null; and what became of it (`taken`, `gone` or `stopped`), which takes it off the caller's lists. Only the
 * computer it is for is answered (`run/ParentMessages.ts`).
 */
export const ROUTED_PARENT_MESSAGE_METHOD = 'threads.parentMessage'
export const ROUTED_SETTLE_PARENT_MESSAGE_METHOD = 'threads.settleParentMessage'

const FOLDER = ['threadId', 'projectId'] as const
/** One extension's connections. */
const EXTENSION_CONNECTIONS: MethodRefs = { keys: 'routed', result: { threads: ['mutedThreadIds[]'], projects: ['projectOverrides[].projectId'], bots: ['bots[].botId'] } }
const GEN = 'expectedJournalGeneration'
const GIT_READ = ['workspaceGeneration', 'attempt'] as const
const gitReadV2 = { version: 2, since: { workspaceGeneration: 2, attempt: 2 } }
/** The key of a call that names its staged values: `{ stagedValues: { content: 'stg_…' } }`. */
export const ROUTED_STAGED_KEY = 'stagedValues'

/** A row whose large values may be staged: the key is new at version 2, so an older owner never sees it. */
const staging = (values: readonly string[]): Partial<RoutedRow> => ({
  version: 2,
  since: { [ROUTED_STAGED_KEY]: 2 },
  stageable: values
})

function row(
  capability: RoutedRow['capability'],
  target: RoutedTarget,
  keys: readonly string[],
  refs: MethodRefs,
  extra: Partial<Omit<RoutedRow, 'capability' | 'target' | 'keys' | 'refs'>> = {}
): RoutedRow {
  const picks = routedTargetRef(target, extra.threadIds)
  return {
    capability,
    durable: capability !== 'read',
    version: 1,
    target,
    keys,
    via: 'protocol',
    ...extra,
    refs: refs === 'none' || !picks ? refs : Object.freeze({ ...refs, target: picks })
  }
}
type RowExtra = Partial<Omit<RoutedRow, 'refs'>>
const read = (target: RoutedTarget, keys: readonly string[], refs: MethodRefs, extra?: RowExtra) =>
  row('read', target, keys, refs, extra)
const chat = (target: RoutedTarget, keys: readonly string[], refs: MethodRefs, extra?: RowExtra) =>
  row('chat', target, keys, refs, extra)
const write = (target: RoutedTarget, keys: readonly string[], refs: MethodRefs, extra?: RowExtra) =>
  row('write', target, keys, refs, extra)

/**
 * On a routed send, set by the calling computer's router (never by a window): a window sent it, and whether that window
 * binds a chat's first message (`'binds'`) or is older (`'older'`). The owner holds such a send to the rule for its own
 * windows (`Thread.firstSendPending`).
 */
export const ROUTED_SEND_WINDOW_KEY = 'window'

/**
 * On the six rows below (and on `threads.archive` from `ROUTED_AGENT_ARCHIVE_SINCE`), set only by the calling computer's
 * daemon for an agent's call:
 * `{ thread, run, title, hops, mode, webhookRooted }`, the sending thread and run by their ids there, its title, the count
 * of agent messages in a row this one is, the mode the sender runs in, and whether a webhook request started its work.
 * The owner handles a marked call as an agent's, never as a person's: run source `mcp`, the narrowest mode, its own limits,
 * an envelope it builds, and an audit row with actor `agent` (`bridge/routed/remoteAgent.ts`). A window never sets it
 * (`ThreadRouter` refuses it), nor does a phone.
 *
 * It is never droppable: a caller whose owner's row predates it is refused (`RoutedClient.unsupportedKey`), so an
 * agent's message is never delivered as a person's. The field names avoid `…Id`, so the id rewriting leaves them alone.
 *
 * Any change to the key's shape or meaning raises the version of every row that takes it.
 */
export const ROUTED_AGENT_KEY = 'agent'

/**
 * The schedule tools of an agent on another computer, on that computer's jobs (`schedule_*`): the rows that take `agent`
 * and the version of each that takes it as it is now. That computer runs its own schedule tools for the agent, with the rules they
 * have for an agent there. `scheduled.list` is an agent's only (a window lists automations with `automations.list`).
 * Apart from `ROUTED_AGENT_METHODS`, as `ROUTED_AGENT_ARCHIVE_SINCE` is.
 */
export const ROUTED_AGENT_SCHEDULE_METHODS: Readonly<Record<string, number>> = Object.freeze({
  'scheduled.list': 2,
  'scheduled.create': 3,
  'scheduled.update': 3,
  'scheduled.run': 3,
  'scheduled.pause': 3,
  'scheduled.delete': 3
})

/**
 * The rows of a remote subagent's calls that take `agent`, and the version of each that takes it as it is now
 * (`webhookRooted` came last): a computer that has them all takes a subagent's calls marked (`takesAgentMark`).
 * `threads.archive` takes it too, apart (`ROUTED_AGENT_ARCHIVE_SINCE`).
 */
export const ROUTED_AGENT_METHODS: Readonly<Record<string, number>> = Object.freeze({
  'threads.create': 10,
  'threads.setModel': 5,
  'orchestrator.send': 15,
  'orchestrator.steer': 5,
  'queue.enqueue': 8,
  'orchestrator.abort': 3
})

/**
 * On an agent's `orchestrator.send` (with `agent`), set only by the calling computer's daemon: the minutes of running
 * time the run it starts may use (a remote subagent's `maxMinutes`, issue #685), a whole number of at least 1. The owner
 * counts the time the run works, not the time it waits on a person, stops the run when it is used up, and answers with
 * the same key when it took the limit.
 */
export const ROUTED_DEADLINE_KEY = 'deadlineMinutes'
/** The version of `orchestrator.send` that added Steer and voice metadata. */
export const ROUTED_SEND_STEER_SINCE = 13

/** The version of `queue.enqueue` that added `spoken`. */
export const ROUTED_QUEUE_SPOKEN_SINCE = 6

/** The version of `orchestrator.steer` that added `spoken`. */
export const ROUTED_STEER_SPOKEN_SINCE = 4

/** Keys of a routed send that only a person's (a window's) message carries: an agent's marked send never does. */
export const ROUTED_SEND_PERSON_KEYS: readonly string[] = ['steer', 'steerRunId', 'spoken']

/** The version of `orchestrator.send` that added `deadlineMinutes`. */
export const ROUTED_DEADLINE_SINCE = 8

/**
 * The version of `threads.archive` that takes `agent`. It is not one of `ROUTED_AGENT_METHODS`: those decide whether a
 * remote subagent's calls are marked at all (`takesAgentMark`), and a computer from before this one still takes every
 * other marked call. A caller checks this version before an agent's archive and never sends one to an older owner.
 */
export const ROUTED_AGENT_ARCHIVE_SINCE = 4

/**
 * The version of `thread.fork` that takes `agent`: `thread_fork` of a thread there by an agent on another computer, which
 * that computer records as started by that agent and holds to its "agents may work here" setting. Apart from
 * `ROUTED_AGENT_METHODS`, as `ROUTED_AGENT_ARCHIVE_SINCE` is; a caller never sends an agent's fork to an older owner.
 */
export const ROUTED_AGENT_FORK_SINCE = 6

/** A row whose newest version, `version`, is the one that takes `agent` as it is now. */
const takingMark = (version: number): RowExtra => ({ version, since: { [ROUTED_AGENT_KEY]: version } })

/** What the `agent` key carries. */
export interface RoutedAgentMark {
  /** The sending thread, by its id on the calling computer. */
  thread: string
  /** The sending run, by its id on the calling computer. */
  run: string
  /** The sending thread's title; the owner cleans and cuts it (`ROUTED_AGENT_TITLE_MAX`). */
  title: string
  /** How many agent messages in a row this call is (the sender's own count plus one). The owner takes the larger of it and its own. */
  hops: number
  /** The mode the sender runs in: a thread it makes there has it, and it gives no work to a thread in a looser one. */
  mode: string
  /** Whether a webhook request started the sender's work (`rootedInWebhook`), so whether it started what this call starts. */
  webhookRooted: boolean
}

/**
 * On an agent's `orchestrator.send` (with `agent`), set only by the calling computer's daemon when the sender is one of
 * the user's personal bots: its id, name and look, so that computer shows the message with the bot's name and face. It
 * is display only: that computer has no record of the bot, and the key grants nothing.
 */
export const ROUTED_AGENT_BOT_KEY = 'agentBot'
/** The version of `orchestrator.send` that added `agentBot`. */
export const ROUTED_AGENT_BOT_SINCE = 9

/**
 * On an agent's `orchestrator.send` (with `agent`), set only by the calling computer's daemon: the message joins the reply
 * running there at its next safe point when that computer lets it (its own checks decide, as for an agent of its own),
 * and goes first in the thread's queue otherwise. `false`: first in the queue, never into the reply. Without it, and on a
 * computer from before it, the message waits at the back as it always did.
 */
export const ROUTED_AGENT_JOIN_KEY = 'agentJoin'
/** The version of `orchestrator.send` that added `agentJoin`. */
export const ROUTED_AGENT_JOIN_SINCE = 16

/**
 * The keys of a routed write that change no request (a bot's name and face, display only; whether a message may join the
 * running reply): left out of what the owner's ledger matches a retry on, so a retry under the same request id after they
 * changed (the bot renamed, or the owner updated to a version that takes them since the first attempt) finds the first
 * result instead of being refused as a key used for other arguments (#2010).
 */
export const ROUTED_DISPLAY_ONLY_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'orchestrator.send': [ROUTED_AGENT_BOT_KEY, ROUTED_AGENT_JOIN_KEY]
})

/**
 * The keys of a routed write that hold secret values (`/secform`'s `values`): left out of what the owner's ledger matches
 * a retry on, so no hash of a value is kept there. The values cross only on the encrypted link, once, to the computer
 * that keeps them; the ledger keeps the reply, which names the secrets only.
 */
export const ROUTED_SECRET_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'secrets.share': ['values'],
  'secrets.requests.answer': ['value'],
  'extensions.setSecret': ['value'],
  'extensions.keyPool.add': ['secret'],
  'extensions.keyPool.replace': ['secret'],
  'extensions.accounts.connectAppPassword': ['appPassword'],
  'extensions.accounts.answerGoogleSignIn': ['code'],
  'providers.setSpeechKey': ['apiKey']
})

/**
 * On an agent's `orchestrator.send` (with `agent`), set only by the calling computer's daemon: the sender's chain of agent
 * messages there (issue #2045). It says the sender takes a held answer: past the limit that computer keeps the message for
 * a person to Continue or Stop there (`status: 'held'`), as one computer does, instead of refusing it. That computer counts
 * it under its own name for the chain, `remote:<calling computer>:<hash of the thread and this id>`, so it never names a
 * chain of its own, and a budget a person renewed on one thread is never spent on another.
 */
export const ROUTED_AGENT_CHAIN_KEY = 'agentChain'
/** The version of `orchestrator.send` that added `agentChain`. */
export const ROUTED_AGENT_CHAIN_SINCE = 10

/**
 * An agent's read of what became of its own message it sent there with `clientRequestId` and that computer held at its
 * chain's limit (issue #2045): still held, sent (with its run), stopped or failed, or unknown. Only with `agent`: that
 * computer looks the message up under the calling computer's own name, so a computer reads only its own agents'
 * messages. A read, so a retry or a follow never acts there. A computer without it answers `computer_outdated`.
 */
export const ROUTED_HELD_SEND_METHOD = 'orchestrator.heldSend'

/** What `agentBot` carries: a few short strings (a face is a look, never an image), so it stays small. */
export interface RoutedAgentBot {
  /** The bot's id on the calling computer. */
  id: string
  name: string
  look?: BotLook
}

/**
 * `runs.wait`: the longest one call waits on the owner, and the deadline the caller gives the call. The deadline is above
 * the wait (the owner answers at its end) and below the minute an MCP client waits on a tool call.
 */
export const ROUTED_RUN_WAIT_MAX_MS = 40_000
export const ROUTED_RUN_WAIT_DEADLINE_MS = 50_000

/**
 * What an agent's read of a thread on another computer asks for (`thread.messages` with `index`): the most characters of
 * one message, and the bytes of rows the owner sends for one page. The caller's tool cuts its own response to the same.
 */
export const ROUTED_AGENT_READ = Object.freeze({ textMax: 16_384, pageBytes: 64 * 1024 })

/** The longest sender title an envelope carries. */
export const ROUTED_AGENT_TITLE_MAX = 80
/** The longest message an agent on another computer may send (an agent on the same computer may send 100,000). */
export const ROUTED_AGENT_BODY_MAX = 64_000

/**
 * Keys no routed call may ever carry, whatever a row says: they would name a folder, a command or
 * an identity of the caller instead of a thread of the owner.
 */
export const ROUTED_FORBIDDEN_KEYS = [
  'cwd',
  'env',
  'command',
  'shellArgs',
  'source',
  'projectPath',
  'profileId',
  'expectedProfileId',
  // The folder the Files panel of a window on the computer itself browses (any folder of that computer).
  'root'
] as const

/** Whether `row` may never carry `key`: a forbidden key, unless it is the folder a terminal starts in (`pty.create`). */
export function routedKeyForbidden(row: Pick<RoutedRow, 'terminal' | 'keys'>, key: string): boolean {
  if (!(ROUTED_FORBIDDEN_KEYS as readonly string[]).includes(key)) return false
  return !(row.terminal && key === 'cwd' && row.keys.includes(key))
}

export const ROUTED_METHODS: Readonly<Record<string, RoutedRow>> = Object.freeze({
  // ---------------------------------------------------------------- thread reads
  'threads.get': read('thread', ['threadId'], THREAD_AND_PROJECT),
  // A window of the caller opened the thread: its Done clears on the owner, and so in every window. Anyone who may
  // read the thread may see it.
  'threads.markSeen': read('thread', ['threadId'], KEYS),
  // `transcript: false` leaves out what a computer that reads the thread's stream already has (the
  // messages and the queue), so a snapshot of a long thread is not sent a second time.
  'thread.snapshot': read('thread', ['threadId', 'transcript'], { keys: 'routed', result: { threads: ['thread.id'], transcript: true } }, {
    version: 2,
    since: { transcript: 2 }
  }),
  // Older messages of a long thread, a page at a time, newest first from `before` (a message id).
  // Version 3: `index`, `textOffset` and `textMax`, the page an agent's `thread_read` reads on another computer: from
  // the message at `index`, each message's text cut to `textMax` characters (the first one from `textOffset`), so only
  // what the tool returns crosses (`ROUTED_AGENT_READ`).
  'thread.messages': read('thread', ['threadId', 'before', 'after', 'limit', 'index', 'textOffset', 'textMax'], TRANSCRIPT, {
    version: 3,
    since: { after: 2, index: 3, textOffset: 3, textMax: 3 }
  }),
  // The image of one message or queued message, by its place in it (the stream carries only the newest images' data).
  'thread.messageImage': read('thread', ['threadId', 'messageId', 'queueItemId', 'index'], KEYS, {
    required: ['index']
  }),
  // A picture file a reply shows by its path (`![…](C:\…\shot.png)`, and from `REPLY_IMAGE_MARKUP_SINCE` an HTML or
  // reference-style picture too), in pieces: only one the named reply's own text shows, of a picture type, and only
  // bytes that read as that picture (`handlers.ts`, `thread.replyImage`).
  'thread.replyImage': read('thread', ['threadId', 'messageId', 'src', 'offset', 'length'], KEYS, {
    required: ['messageId', 'src'],
    version: REPLY_IMAGE_MARKUP_SINCE
  }),
  // A file in the thread's attachment folder (pasted here, or sent with a message from another device), in pages:
  // only a file directly in that folder, never through a link, never SVG (`bridge/routed/threadFiles.ts`).
  'thread.attachedFile': read('thread', ['threadId', 'path', 'offset'], KEYS, { required: ['path'], absolutePath: true }),
  // A file a reply hands the person (`files_attach`), in pieces: found only by the stored reply and the file's id, never
  // by a path, and read only while its path still leads to that file (`handedFiles/read.ts`).
  'thread.handedFile': read('thread', ['threadId', 'messageId', 'fileId', 'offset', 'length'], KEYS, {
    required: ['messageId', 'fileId']
  }),
  // Whether each file a reply hands is as handed, changed since, or no longer there, for its chips.
  'thread.handedFileStates': read('thread', ['threadId', 'messageId'], KEYS, { required: ['messageId'] }),
  // Voice chat opened on the thread, or its last reply was just played (`thread.prepare` of the phone API): its agent is
  // made ready. It needs what a send needs, and keeps nothing: each call counts, and a repeated one does no harm.
  'thread.prepare': chat('thread', ['threadId'], KEYS, { via: 'backend', durable: false, live: true }),
  'orchestrator.isTurnActive': read('thread', ['threadId'], KEYS),
  'orchestrator.contextUsage': read('thread', ['threadId', 'draftInput', 'mode'], KEYS),
  'orchestrator.pendingQuestions': read('thread', ['threadId'], KEYS),
  // Whether the owner accepted a send or steer with this request id: a window asks after a steer whose answer was lost.
  'orchestrator.sendAccepted': read('thread', ['threadId', 'clientRequestId'], KEYS, {
    required: ['clientRequestId']
  }),
  'queue.list': read('thread', ['threadId'], TRANSCRIPT),
  'runs.list': read('thread', ['threadId', 'limit'], KEYS),
  'runs.get': read('thread', ['threadId', 'runId'], KEYS, {
    required: ['runId'],
    owned: { runId: 'run' }
  }),
  'runs.events': read('thread', ['threadId', 'afterSeq', 'limit'], { keys: 'routed', result: { text: ['events[].payload.text', 'events[].payload.result.text'] } }),
  // Waits up to `timeoutMs` (at most `ROUTED_RUN_WAIT_MAX_MS`) for a run of the thread to end or to wait on a person,
  // answered from the owner's run events: `thread_wait` on a thread of another computer (issue #1160). Without `runId`,
  // the run that is active or paused now; a thread with a run that is preparing or a message waiting in its queue is
  // never answered idle.
  'runs.wait': read('thread', ['threadId', 'runId', 'timeoutMs'], { keys: 'routed', result: { text: ['resultText'] } }, { owned: { runId: 'run' } }),
  [ROUTED_PARENT_MESSAGE_METHOD]: read('thread', ['threadId', 'messageId'], { keys: 'routed', result: { text: ['text'] } }, { required: ['messageId'] }),
  'activity.get': read('thread', ['threadId'], KEYS),
  'subagents.list': read('thread', ['threadId'], { keys: 'routed', result: { threads: ['subagents[].threadId'], computers: ['subagents[].computer', 'removed[].computer'] } }),
  'threads.backgroundWork': read('thread', ['threadId'], KEYS),
  'agents.list': read('thread', ['threadId'], KEYS),
  'tasks.list': read('thread', ['threadId'], KEYS),
  'workspace.getStatus': read('thread', ['threadId', GEN], KEYS),
  // The folder an editor on the calling computer opens for the thread: its ready worktree, else its project's
  // folder, resolved here from the thread. The call carries no path, and the reply names this computer's system
  // so the caller can build a Remote-SSH address (`editorFolder.ts`).
  'editor.folder': read('thread', ['threadId'], KEYS),
  'threads.approvalRules': read('thread', ['threadId'], KEYS),
  // Who sent its messages, by name (`src/mms/access/senders.ts`).
  'threads.senders': read('thread', ['threadId'], KEYS),
  // The thread's saved approval requests and their answers, which its transcript shows where they were asked.
  'threads.approvalRequests': read('thread', ['threadId'], KEYS),
  // Version 2: `view: 'prompts'` answers only what the thread's prompts show (`PromptHistory`), not every action and receipt.
  'actions.list': read('thread', ['threadId', GEN, 'view'], KEYS, { version: 2, since: { view: 2 } }),
  'actions.getAffectedFiles': read('thread', ['threadId', 'actionId', GEN], KEYS, {
    required: ['actionId']
  }),
  'operations.get': read('thread', ['threadId', 'operationId', GEN], KEYS, { required: ['operationId'] }),
  'publish.status': read('thread', ['threadId', GEN], KEYS),
  'review.files': read('folder', [...FOLDER, 'scope'], KEYS, { required: ['scope'] }),
  'review.file': read('folder', [...FOLDER, 'scope', 'path', 'oldPath'], KEYS, {
    required: ['scope', 'path']
  }),
  // A file the thread's agent wrote, wherever it is on the owner (the changed-files summary under a turn opens it), so
  // `path` may be absolute: only a path the thread's own Edit and Write calls name, never one on a network share, in a
  // folder of sign-ins and keys, or in Mousse's data folders outside the thread's own folder (`handlers.ts`). `read`
  // asks for less (`kind`: no diff) or a plain file's content (`file`) (`TurnFileRead`).
  'review.turnFile': read('thread', ['threadId', 'path', 'read'], KEYS, { required: ['path'], absolutePath: true, version: 2, since: { read: 2 } }),
  'git.status': read('folder', [...FOLDER, ...GIT_READ], KEYS, gitReadV2),
  // How far the branch and its upstream are apart on the remote now, read on the computer that has the folder.
  'git.checkUpstream': read('folder', [...FOLDER], KEYS),
  // HEAD → working tree as hunks, with what the next commit takes. A large answer is paged.
  'git.changes': read('folder', [...FOLDER, 'paths'], KEYS),
  // The reverts of the folder its copies still let the person restore.
  'git.revertedList': read('folder', [...FOLDER], KEYS),
  'git.diff': read('folder', [...FOLDER, 'path', 'staged', ...GIT_READ], KEYS, { ...gitReadV2, required: ['path'] }),
  'git.log': read('folder', [...FOLDER, 'limit', ...GIT_READ], KEYS, gitReadV2),
  'git.branches': read('folder', [...FOLDER, ...GIT_READ], KEYS, gitReadV2),
  'git.diffStats': read('folder', [...FOLDER, ...GIT_READ], KEYS, gitReadV2),
  'git.lastCommitMessage': read('folder', [...FOLDER], KEYS),
  'files.list': read('folder', [...FOLDER, 'path'], KEYS),
  // `folder`: the one an open file was read in; the read is refused once the thread works in another. `revision`: what
  // the caller has of it already; the text is left out while the file still holds that. `maxBytes`: the largest text it takes.
  'files.read': read('folder', [...FOLDER, 'path', 'folder', 'revision', 'maxBytes'], KEYS, { required: ['path'], version: 3, since: { folder: 2, revision: 3, maxBytes: 3 } }),
  'files.readAsset': read('folder', [...FOLDER, 'path', 'offset', 'length'], KEYS, {
    required: ['path']
  }),
  'files.search': read('folder', [...FOLDER, 'query', 'limit', 'kinds'], KEYS),
  'files.grep': read(
    'folder',
    [...FOLDER, 'query', 'regex', 'caseSensitive', 'wholeWord', 'limit', 'timeoutMs'], KEYS,
    {
      required: ['query']
    }
  ),
  'pullRequests.get': read('folder', [...FOLDER, 'branch', 'force'], KEYS),
  'pullRequests.detail': read('folder', [...FOLDER, 'number', 'force'], KEYS, { required: ['number'] }),
  // A GitHub pull request the thread is linked to or a message of it links (a chat link), read with this computer's GitHub login, so a
  // private one the person's own login there can read opens on another computer too. Only one the thread or its own
  // messages link: a window of another computer reads no other pull request through this login (`handlers.ts`).
  'pullRequests.view': read('thread', ['threadId', 'host', 'nameWithOwner', 'number', 'force'], KEYS, {
    required: ['host', 'nameWithOwner', 'number']
  }),
  // The same for an issue the thread's messages link; one that turns out to be a pull request is answered as one.
  'issues.view': read('thread', ['threadId', 'host', 'nameWithOwner', 'number', 'force'], KEYS, {
    required: ['host', 'nameWithOwner', 'number']
  }),
  // The labels or people a pull request or issue there can get, for the pickers of its page.
  'pullRequests.choices': read('folder', [...FOLDER, 'host', 'nameWithOwner', 'number', 'what'], KEYS, {
    required: ['host', 'nameWithOwner', 'number', 'what']
  }),
  // The end of a failed check's log, for one job of that repository.
  'pullRequests.checkLog': read('folder', [...FOLDER, 'host', 'nameWithOwner', 'number', 'job'], KEYS, {
    required: ['host', 'nameWithOwner', 'number', 'job']
  }),
  // What a pull request there changes: its files or one commit's (`commit`), both sides of one file of that list, and its
  // commits. Only a pull request the thread names or the folder's repository has, and only files and commits of it.
  'pullRequests.files': read('folder', [...FOLDER, 'host', 'nameWithOwner', 'number', 'commit', 'force'], KEYS, {
    required: ['host', 'nameWithOwner', 'number']
  }),
  'pullRequests.file': read('folder', [...FOLDER, 'host', 'nameWithOwner', 'number', 'commit', 'headSha', 'file'], KEYS, {
    required: ['host', 'nameWithOwner', 'number', 'headSha', 'file']
  }),
  'pullRequests.commits': read('folder', [...FOLDER, 'host', 'nameWithOwner', 'number', 'before', 'force'], KEYS, {
    required: ['host', 'nameWithOwner', 'number']
  }),
  'pullRequests.baseBranches': read('folder', [...FOLDER], KEYS),
  'pullRequests.mergeMethod': read('folder', [...FOLDER], KEYS),
  'pullRequests.watchStatus': read('thread', ['threadId'], KEYS),
  'applets.get': read('thread', ['threadId', 'appletId', 'revisionId'], KEYS, {
    required: ['appletId', 'revisionId']
  }),
  'applets.state.get': read('thread', ['threadId', 'appletId', 'revisionId'], KEYS, {
    required: ['appletId', 'revisionId']
  }),
  'applets.export': read('thread', ['threadId', 'appletId', 'revisionId', 'format', 'appearance'], KEYS, {
    required: ['appletId', 'revisionId', 'format']
  }),
  // A picture from the web an applet of the thread shows, in pieces: only an address that applet's own source writes out
  // as a picture (`appletWebPictures`), fetched and kept by the thread's computer as a reply's is.
  'applets.picture': read('thread', ['threadId', 'appletId', 'revisionId', 'src', 'offset', 'length'], KEYS, {
    required: ['appletId', 'revisionId', 'src']
  }),
  // `/secform` on a thread this computer runs, filled in at a window of another of the user's computers: the values go
  // to this computer's secret store and stay here; the reply and the chips name the secrets only.
  'secrets.share': write('thread', ['threadId', 'fields', 'values', 'expiry', 'singleUse'], KEYS, { via: 'domain', required: ['fields', 'values', 'expiry'] }),
  'secrets.shares.list': read('thread', ['threadId'], KEYS, { via: 'domain' }),
  'secrets.shares.revoke': write('thread', ['threadId', 'shareId'], KEYS, { via: 'domain', required: ['shareId'] }),
  // A card an agent opened with `secret_request` on a thread this computer runs, answered at a window of another of the
  // user's computers: the value goes once, over the encrypted link, to this computer's secret store and stays here. The
  // service finds a request only in the thread the call names; replies name the secret only.
  'secrets.requests.list': read('thread', ['threadId'], KEYS, { via: 'domain' }),
  'secrets.requests.answer': chat('thread', ['threadId', 'requestId', 'value', 'keep'], KEYS, { via: 'domain', required: ['requestId', 'value'] }),
  'secrets.requests.useSaved': chat('thread', ['threadId', 'requestId'], KEYS, { via: 'domain', required: ['requestId'] }),
  'secrets.requests.decline': chat('thread', ['threadId', 'requestId'], KEYS, { via: 'domain', required: ['requestId'] }),
  'workflowRuns.list': read('thread', ['threadId', 'definitionId', 'before', 'limit'], KEYS, {
    via: 'domain'
  }),
  'workflowRuns.get': read('thread', ['threadId', 'runId'], KEYS, {
    via: 'domain',
    required: ['runId'],
    owned: { runId: 'workflowRun' },
    routeOnly: ['threadId']
  }),
  'workflowRuns.trace': read('thread', ['threadId', 'runId', 'afterSequence', 'limit'], KEYS, {
    via: 'domain',
    required: ['runId'],
    owned: { runId: 'workflowRun' },
    routeOnly: ['threadId']
  }),
  // A thread's browser: its state as view `viewId` sees it. Its pictures are not here: they travel on a view stream of
  // their own (`THREAD_VIEW_STREAM_METHOD`), held to this row.
  'browser.view.get': read('thread', ['threadId', 'viewId'], KEYS, { via: 'domain' }),
  // Terminals: all of them are also behind the device's terminal switch on the owner. Output is not here: it travels
  // on the terminal's own live view (`docs/plans/live-views.md`).
  'pty.list': read('thread', ['threadId'], KEYS, { terminal: true }),
  'pty.lookup': read('thread', ['threadId', 'ptyId'], KEYS, {
    terminal: true,
    required: ['ptyId'],
    owned: { ptyId: 'pty' }
  }),
  'pty.isAlive': read('thread', ['threadId', 'ptyId'], KEYS, {
    terminal: true,
    required: ['ptyId'],
    owned: { ptyId: 'pty' }
  }),
  'pty.outputSince': read('thread', ['threadId', 'ptyId', 'afterSequence'], KEYS, {
    terminal: true,
    required: ['ptyId'],
    owned: { ptyId: 'pty' }
  }),
  // An agent's `terminal_read` of a thread there: the owner lists the thread's terminals and cuts one's page as its own
  // tool does, with its own secrets hidden, so only that page crosses. Behind the terminal switch, as every output read.
  'pty.agentRead': read('thread', ['threadId', 'terminalId', 'lines', 'before'], KEYS, { terminal: true }),
  'pty.bot.isAlive': read('bot', ['botId', 'ptyId'], KEYS, { terminal: true, required: ['botId', 'ptyId'], owned: { ptyId: 'pty' } }),
  'pty.bot.outputSince': read('bot', ['botId', 'ptyId', 'afterSequence'], KEYS, {
    terminal: true,
    required: ['botId', 'ptyId'],
    owned: { ptyId: 'pty' }
  }),

  // ---------------------------------------------------------------- chat
  // The owner always answers a send once the turn is admitted (`await: 'ack'`); a send never carries
  // `source` (it is `gui`) or a workflow receipt (the owner makes those).
  'orchestrator.send': chat(
    'thread',
    [
      'threadId',
      'content',
      'forceQueue',
      'mode',
      'images',
      'requestId',
      'clientRequestId',
      'continuationOfRunId',
      'acknowledgeUncertain',
      ROUTED_STAGED_KEY,
      'refuseWhilePaused',
      'conversationBranchId',
      'expect',
      ROUTED_SEND_WINDOW_KEY,
      ROUTED_AGENT_KEY,
      ROUTED_DEADLINE_KEY,
      ROUTED_AGENT_BOT_KEY,
      ROUTED_AGENT_CHAIN_KEY,
      ROUTED_AGENT_JOIN_KEY,
      ROUTED_FILES_KEY,
      'steer',
      'steerRunId',
      'spoken',
      ROUTED_SENT_FILES_KEY
    ], KEYS,
    // Version 3: `refuseWhilePaused`, a parent's follow-up to a subagent, which a thread paused by a usage limit refuses.
    // Version 4: `conversationBranchId`, the branch an edited prompt must land on.
    // Version 5: `expect`, the model, mode and settings revision the sender saw; the owner runs nothing on other ones.
    // Version 6: `window`, set by the calling computer: a window sent this (`ROUTED_SEND_WINDOW_KEY`).
    // Version 7: `agent`, an agent's message (`ROUTED_AGENT_KEY`).
    // Version 8: `deadlineMinutes`, the running time an agent's task may use there (`ROUTED_DEADLINE_KEY`).
    // Version 9: `agentBot`, the personal bot that sent an agent's message (`ROUTED_AGENT_BOT_KEY`).
    // Version 10: `agentChain`, the sender's chain: past the limit the message is held there (`ROUTED_AGENT_CHAIN_KEY`).
    // Version 11: `files`, documents and other files sent with the message, which may be staged (`bridge/threadFiles.ts`).
    // Version 12: `files` may hold short videos (MP4, M4V, MOV, WebM, OGV), with the same limits; same keys.
    // Version 13: a person's Steer goes with the message (`steer`, `steerRunId`: it joins the running turn, or the one being
    // set up, as a window's send there does), and `spoken`, a voice chat's message whose reply is read aloud. A window's
    // keys only: never with `agent` (`ROUTED_SEND_PERSON_KEYS`).
    // Version 14: `sentFiles`, files sent raw with the message, each a value of its send (`ROUTED_SENT_FILES_KEY`).
    // Version 15: `agent` says whether a webhook request started the sender's work (`RoutedAgentMark.webhookRooted`).
    // Version 16: `agentJoin`, an agent's message that joins the reply running there or goes first in the queue there (`ROUTED_AGENT_JOIN_KEY`).
    { required: ['content'], owned: { steerRunId: 'run' }, ...staging(['content', 'images', ROUTED_FILES_KEY]), version: ROUTED_AGENT_JOIN_SINCE, since: { [ROUTED_AGENT_JOIN_KEY]: ROUTED_AGENT_JOIN_SINCE, [ROUTED_SENT_FILES_KEY]: ROUTED_SENT_FILES_SINCE['orchestrator.send'], [ROUTED_STAGED_KEY]: 2, refuseWhilePaused: 3, conversationBranchId: 4, expect: 5, [ROUTED_SEND_WINDOW_KEY]: 6, [ROUTED_AGENT_KEY]: ROUTED_AGENT_METHODS['orchestrator.send'], [ROUTED_DEADLINE_KEY]: ROUTED_DEADLINE_SINCE, [ROUTED_AGENT_BOT_KEY]: ROUTED_AGENT_BOT_SINCE, [ROUTED_AGENT_CHAIN_KEY]: ROUTED_AGENT_CHAIN_SINCE, [ROUTED_FILES_KEY]: ROUTED_FILES_SINCE['orchestrator.send'], steer: ROUTED_SEND_STEER_SINCE, steerRunId: ROUTED_SEND_STEER_SINCE, spoken: ROUTED_SEND_STEER_SINCE } }
  ),
  // Version 3 (both): `agent`, an agent's steer or Stop (`ROUTED_AGENT_KEY`).
  // Version 4 (steer): `spoken`, a voice chat's steer whose reply is read aloud (person only, never with `agent`).
  // Version 5 (steer), 3 (Stop): `agent` as `orchestrator.send` version 15.
  'orchestrator.steer': chat(
    'thread',
    ['threadId', 'text', 'runId', 'clientRequestId', ROUTED_STAGED_KEY, ROUTED_AGENT_KEY, 'spoken'], KEYS,
    {
      required: ['text'],
      owned: { runId: 'run' },
      ...staging(['text']),
      version: ROUTED_AGENT_METHODS['orchestrator.steer'],
      since: { [ROUTED_STAGED_KEY]: 2, [ROUTED_AGENT_KEY]: ROUTED_AGENT_METHODS['orchestrator.steer'], spoken: ROUTED_STEER_SPOKEN_SINCE }
    }
  ),
  // Version 2: `agent` as `orchestrator.send` version 15.
  [ROUTED_HELD_SEND_METHOD]: read('thread', ['threadId', 'clientRequestId', ROUTED_AGENT_KEY], KEYS, { required: ['clientRequestId', ROUTED_AGENT_KEY], ...takingMark(2) }),
  'orchestrator.abort': chat('thread', ['threadId', 'clearQueue', 'runId', 'clientRequestId', ROUTED_AGENT_KEY], KEYS, {
    owned: { runId: 'run' },
    version: ROUTED_AGENT_METHODS['orchestrator.abort'],
    since: { [ROUTED_AGENT_KEY]: ROUTED_AGENT_METHODS['orchestrator.abort'] }
  }),
  // Send now on a live turn's waiting steers: the run and the wait the click was shown for.
  'queue.interrupt': chat('thread', ['threadId', 'runId', 'waitRev'], KEYS, {
    required: ['runId', 'waitRev'],
    owned: { runId: 'run' }
  }),
  'orchestrator.retry': chat('thread', ['threadId'], KEYS),
  // Retry on a thread whose worktree could not be set up: sends the message it kept again.
  'orchestrator.retrySetup': chat('thread', ['threadId'], KEYS),
  // Trust this folder: adds the folder Git refused to the person's global Git config there, as much as a terminal, so the
  // owner also needs terminal access for the caller (`OwnerRoutes`).
  'orchestrator.trustSetupFolder': write('thread', ['threadId', 'at'], KEYS),
  'threads.clearContext': chat('thread', ['threadId'], KEYS),
  'threads.compact': chat('thread', ['threadId', 'focus'], KEYS),
  'threads.stopCompaction': chat('thread', ['threadId'], KEYS),
  // What was not heard of the thread's replies in voice chat (`HeardPart`), for its agent's next turn. An owner that
  // lacks it is sent the words without it.
  'threads.noteHeard': chat('thread', ['threadId', 'parts'], KEYS, { required: ['parts'] }),
  // The answer of the device a voice chat runs on to its agent's voice tools (`voice.ask`), as the owner asked it.
  'threads.voiceAnswer': chat('thread', ['threadId', 'askId', 'values'], KEYS, { required: ['askId', 'values'] }),
  // The thread's goal (`/goal`): show, set, adopt, clear, continue or stop it.
  'threads.goal': chat('thread', ['threadId', 'action', 'text'], KEYS, { required: ['action'] }),
  // Version 2: `attachments`, images sent with the answers by question id, which may be staged.
  'orchestrator.answerQuestions': chat('thread', ['threadId', 'requestId', 'answers', 'attachments', ROUTED_STAGED_KEY], KEYS, {
    required: ['requestId', 'answers'],
    owned: { requestId: 'question' },
    ...staging(['attachments']),
    since: { attachments: 2, [ROUTED_STAGED_KEY]: 2 }
  }),
  'orchestrator.dismissQuestions': chat('thread', ['threadId', 'requestId'], KEYS, {
    required: ['requestId'],
    owned: { requestId: 'question' }
  }),
  // Version 3: `agent`, a message an agent queues (`ROUTED_AGENT_KEY`).
  // Version 4: `files`, as `orchestrator.send` version 11.
  // Version 5: `files` may hold short videos, as `orchestrator.send` version 12; same keys.
  // Version 6: `spoken`, a voice chat's queued message whose reply is read aloud (person only, never with `agent`).
  // Version 7: `sentFiles`, as `orchestrator.send` version 14.
  // Version 8: `agent` as `orchestrator.send` version 15.
  'queue.enqueue': chat(
    'thread',
    ['threadId', 'content', 'mode', 'images', 'requestId', ROUTED_STAGED_KEY, ROUTED_AGENT_KEY, ROUTED_FILES_KEY, 'spoken', ROUTED_SENT_FILES_KEY], TRANSCRIPT,
    { required: ['content'], ...staging(['content', 'images', ROUTED_FILES_KEY]), version: ROUTED_AGENT_METHODS['queue.enqueue'], since: { [ROUTED_SENT_FILES_KEY]: ROUTED_SENT_FILES_SINCE['queue.enqueue'], [ROUTED_STAGED_KEY]: 2, [ROUTED_AGENT_KEY]: ROUTED_AGENT_METHODS['queue.enqueue'], [ROUTED_FILES_KEY]: ROUTED_FILES_SINCE['queue.enqueue'], spoken: ROUTED_QUEUE_SPOKEN_SINCE } }
  ),
  // Version 3: the owner hides quote notes from queue readers and reconciles them on edit.
  'queue.edit': chat(
    'thread',
    ['threadId', 'itemId', 'content', 'mode', 'expectedRevision', ROUTED_STAGED_KEY], TRANSCRIPT,
    { required: ['itemId'], ...staging(['content']), version: 3 }
  ),
  'queue.reorder': chat('thread', ['threadId', 'orderedIds', 'expectedRevision'], TRANSCRIPT, {
    required: ['orderedIds']
  }),
  'queue.remove': chat('thread', ['threadId', 'itemId', 'expectedRevision'], TRANSCRIPT, {
    required: ['itemId']
  }),
  'queue.promoteToSteer': chat(
    'thread',
    ['threadId', 'itemId', 'expectedRevision', 'expectedRunId'], TRANSCRIPT,
    {
      required: ['itemId']
    }
  ),
  // A person's answer to a queued message whose delivery is uncertain: send it again, or dismiss it.
  'queue.resolveUncertain': chat('thread', ['threadId', 'itemId', 'action', 'clientRequestId'], TRANSCRIPT, {
    required: ['itemId', 'action', 'clientRequestId']
  }),
  // `ifRevision` (version 2): applied only while the thread's settings revision is that one. An owner from before it is
  // never sent the call without it: the caller refuses it as outdated (`RoutedClient.unsupportedKey`).
  // Version 3: `agent` (`ROUTED_AGENT_KEY`). Version 4 keeps the profile default on a marked call.
  // Version 5: `agent` as `orchestrator.send` version 15.
  'threads.setModel': chat('thread', ['threadId', 'model', 'ifRevision', ROUTED_AGENT_KEY], THREAD_AND_PROJECT, { version: ROUTED_AGENT_METHODS['threads.setModel'], since: { ifRevision: 2, [ROUTED_AGENT_KEY]: ROUTED_AGENT_METHODS['threads.setModel'] } }),
  'threads.clearApprovalRules': chat('thread', ['threadId', 'ruleId'], KEYS),
  // Continue or Stop on a held chain of agent messages (issue #1443), on the computer whose thread it started in.
  // `window` is set by the calling computer's router, never by a window: a person at a window answers (`'person'`).
  'threads.chainHold': chat('thread', ['threadId', 'chainId', 'holdId', 'answer', ROUTED_SEND_WINDOW_KEY], KEYS, { required: ['chainId', 'holdId', 'answer'] }),
  'runs.resumeNow': chat('thread', ['threadId', 'runId'], KEYS, {
    required: ['runId'],
    owned: { runId: 'run' }
  }),
  'runs.cancelPause': chat('thread', ['threadId', 'runId'], KEYS, {
    required: ['runId'],
    owned: { runId: 'run' }
  }),
  'subagents.stopAll': chat('thread', ['threadId'], KEYS),
  'threads.stopBackground': chat('thread', ['threadId', 'id'], KEYS, { required: ['id'] }),
  'agents.stop': chat('thread', ['threadId', 'agentId', 'merge'], KEYS, { required: ['agentId'] }),
  'tasks.create': chat('thread', ['threadId', 'description', 'agentId', 'status'], KEYS, {
    required: ['description']
  }),
  'tasks.update': chat(
    'thread',
    ['threadId', 'id', 'status', 'progress', 'description', 'message', 'summary', 'agentId'], KEYS,
    { required: ['id'] }
  ),
  'applets.state.save': chat('thread', ['threadId', 'appletId', 'revisionId', 'state'], KEYS, {
    required: ['appletId', 'revisionId', 'state']
  }),
  'workflowRuns.pause': chat('thread', ['threadId', 'runId'], KEYS, {
    via: 'domain',
    required: ['runId'],
    owned: { runId: 'workflowRun' },
    routeOnly: ['threadId']
  }),
  'workflowRuns.resume': chat('thread', ['threadId', 'runId'], KEYS, {
    via: 'domain',
    required: ['runId'],
    owned: { runId: 'workflowRun' },
    routeOnly: ['threadId']
  }),
  'workflowRuns.cancel': chat('thread', ['threadId', 'runId', 'reason'], KEYS, {
    via: 'domain',
    required: ['runId'],
    owned: { runId: 'workflowRun' },
    routeOnly: ['threadId']
  }),
  'workflowRuns.approve': chat(
    'thread',
    ['threadId', 'runId', 'approvalId', 'nodeId', 'instanceKey', 'attempt', 'approved'], KEYS,
    {
      via: 'domain',
      required: ['runId', 'approvalId', 'nodeId', 'instanceKey', 'attempt', 'approved'],
      owned: { runId: 'workflowRun' },
      routeOnly: ['threadId']
    }
  ),
  'workflowRuns.answer': chat('thread', ['threadId', 'runId', 'nodeId', 'instanceKey', 'data'], KEYS, {
    via: 'domain',
    required: ['runId', 'nodeId', 'instanceKey', 'data'],
    owned: { runId: 'workflowRun' },
    routeOnly: ['threadId']
  }),
  // Starting a thread from a pull request can send a first message, so it is chat, not only write.
  // Version 2: `allowWorktreeConfig`. A version 1 caller never sends it, so a repository with the setting off is refused.
  'pullRequests.startThread': chat(
    'project',
    ['projectId', 'number', 'reference', 'send', 'message', 'allowClosed', 'allowDuplicate', 'allowWorktreeConfig'], { keys: 'routed', result: { threads: ['thread.id', 'threadId', 'existing[].id'] } },
    { version: 2, since: { allowWorktreeConfig: 2 } }
  ),

  // ---------------------------------------------------------------- thread writes
  'threads.rename': write('thread', ['threadId', 'name'], THREAD_AND_PROJECT, { required: ['name'] }),
  'threads.pin': write('thread', ['threadId', 'pinned'], THREAD_AND_PROJECT),
  // Version 2: `agent`, an agent's archive (`ROUTED_AGENT_ARCHIVE_SINCE`): a remote subagent's thread when its stand-in is
  // archived, and `thread_archive` of a thread there. An owner from before it is never sent one (the caller checks).
  // Version 3: `force` opts into stopping work as part of archiving. A busy thread otherwise refuses Archive.
  // Version 4: `agent` as `orchestrator.send` version 15.
  'threads.archive': write('thread', ['threadId', 'archived', ROUTED_AGENT_KEY, 'force'], THREAD_AND_PROJECT, { version: ROUTED_AGENT_ARCHIVE_SINCE, since: { [ROUTED_AGENT_KEY]: ROUTED_AGENT_ARCHIVE_SINCE, force: 3 } }),
  [ROUTED_SETTLE_PARENT_MESSAGE_METHOD]: chat('thread', ['threadId', 'messageId', 'outcome'], KEYS, { required: ['messageId', 'outcome'] }),
  // The person dismissed the notice of an archive the thread's agent asked for that was kept (`Thread.archiveKept`).
  'threads.dismissArchiveKept': write('thread', ['threadId'], THREAD_AND_PROJECT),
  // Version 3: no `discard` any more. Every delete keeps the thread's worktrees as saved work (the worktree list), so
  // there is nothing left for a window to confirm discarding; an owner from before it is never sent it either.
  'threads.delete': write('thread', ['threadId', 'operationId', 'expectedGeneration'], { keys: 'routed', result: { threads: ['taskId', 'thread.id', 'lifecycle.taskId', 'lifecycle.ownerTaskId'] } }, { version: 3 }),
  'threads.regenerateTitle': write('thread', ['threadId'], THREAD_AND_PROJECT),
  // Show in sidebar, and hiding again, of a thread an agent or a bot started there (`Thread.hidden`). The owner refuses to
  // hide a thread a person started, from anywhere.
  'threads.setHidden': write('thread', ['threadId', 'hidden'], THREAD_AND_PROJECT),
  'threads.setMute': write('thread', ['threadId', 'muted'], THREAD_AND_PROJECT),
  'threads.setHide': write('thread', ['threadId', 'hide'], THREAD_AND_PROJECT),
  'threads.setWorktreeEnabled': write('thread', ['threadId', 'enabled'], THREAD_AND_PROJECT),
  // When the thread archives itself, or null for never; the owner's daemon archives it.
  'threads.setExpiry': write('thread', ['threadId', 'expiresAt', 'stopsRun'], THREAD_AND_PROJECT),
  // Version 2: `sideChat`, a side chat of the thread. An owner from before it would fork a plain thread, so a side chat
  // is refused there as needing an update (`RoutedClient.unsupportedKey`), never sent without the key.
  // Version 3: `agent`, an agent's fork (`ROUTED_AGENT_FORK_SINCE`): the fork is that agent's there. Never a side chat.
  // Version 4: `seedFrom` removed; forks pick their checkpoint or head automatically.
  // Version 5: `agent` as `orchestrator.send` version 15.
  // Version 6: `permissionMode` and `model`, a person's, which the fork has instead of its source's. A mode the model's agent
  // doesn't have is refused (`permission_mode_unenforceable`) and no fork is made. Neither key is ever dropped.
  // Version 7: `forkId`, the id a window gave a side chat it already shows. Without it that window would look for the chat
  // under an id nothing has.
  'thread.fork': write(
    'thread',
    ['sourceThreadId', 'atRunOrdinal', 'title', 'clientRequestId', 'sideChat', 'forkId', 'permissionMode', 'model', ROUTED_AGENT_KEY], { keys: 'routed', result: { threads: ['thread.id', 'fork.id'] } },
    { threadIds: ['sourceThreadId'], version: 7, since: { sideChat: 2, forkId: 7, permissionMode: 6, model: 6, [ROUTED_AGENT_KEY]: ROUTED_AGENT_FORK_SINCE } }
  ),
  'thread.mergeBack': write('thread', ['forkThreadId', 'clientRequestId'], { keys: 'routed', result: { threads: ['thread.id'] } }, {
    threadIds: ['forkThreadId']
  }),
  'actions.undoLatest': write('thread', ['threadId', 'expectedTurnId', 'reviewedDiffSha', GEN], KEYS),
  'actions.redo': write('thread', ['threadId', 'conversationBranchId', GEN], KEYS),
  'actions.revertCode': write('thread', ['threadId', 'actionId', 'reviewedDiffSha', GEN], KEYS, {
    required: ['actionId']
  }),
  'actions.activateBranch': write('thread', ['threadId', 'conversationBranchId', GEN], KEYS, {
    required: ['conversationBranchId']
  }),
  'actions.fork': write(
    'thread',
    ['threadId', 'conversationBranchId', 'actionId', 'name', 'codeMode', 'at', 'activate', GEN], KEYS,
    {
      required: ['actionId'],
      version: 2,
      since: { at: 2, activate: 2 }
    }
  ),
  'actions.pin': write('thread', ['threadId', 'actionId', 'pinned', 'reason', GEN], KEYS, {
    required: ['actionId', 'pinned']
  }),
  'actions.configureRetention': write('thread', ['threadId', 'policy', 'acknowledgeClock', GEN], KEYS),
  'actions.sweepRetention': write('thread', ['threadId', GEN], KEYS),
  'workspace.restore': write('thread', ['threadId', 'conversationBranchId', GEN], KEYS),
  // Discard on a conflict in the thread worktree; it keeps a copy and needs `confirmed`.
  'workspace.discardPendingChanges': write('thread', ['threadId', 'confirmed'], KEYS, {
    required: ['confirmed']
  }),
  'operations.abort': write('thread', ['threadId', 'operationId', GEN], KEYS, {
    required: ['operationId']
  }),
  'operations.recover': write('thread', ['threadId', GEN], KEYS),
  // The save of an opened file: the file as typed, with the folder and revision `files.read` answered, which the owner
  // checks. It records no action and waits for no turn.
  'files.save': write('thread', ['threadId', 'path', 'content', 'folder', 'revision', ROUTED_STAGED_KEY], KEYS, {
    required: ['path', 'content', 'folder', 'revision'],
    ...staging(['content']),
    version: 3,
    since: { [ROUTED_STAGED_KEY]: 2, folder: 3, revision: 3 }
  }),
  'publish.start': write(
    'thread',
    ['threadId', 'targetBranch', 'expectedSourceSha', 'expectedTargetSha', GEN, 'operationId'], KEYS,
    { required: ['targetBranch'] }
  ),
  'git.checkout': write('folder', [...FOLDER, 'operationId', 'dirty', 'branch'], KEYS, {
    required: ['branch']
  }),
  // `selection` (version 2): an owner from before it refuses the key (`computerOutdated`), so a chosen commit never
  // becomes a commit of everything there.
  'git.commit': write('folder', [...FOLDER, 'operationId', 'message', 'amend', 'expectedBranch', 'selection'], KEYS, {
    required: ['message'],
    version: 2,
    since: { selection: 2 }
  }),
  'git.push': write('folder', [...FOLDER, 'originThreadId', 'operationId', 'expectedBranch'], KEYS, { owned: { originThreadId: 'thread' }, version: 2, since: { originThreadId: 2 } }),
  'git.suggestCommitMessage': write('folder', [...FOLDER, 'expectedBranch', 'selection'], KEYS, { version: 2, since: { selection: 2 } }),
  'git.include': write('folder', [...FOLDER, 'path', 'version', 'include', 'hunks', 'lines', 'all'], KEYS, { required: ['include'] }),
  'git.undoLastCommit': write('folder', [...FOLDER, 'expectedHead'], KEYS, { required: ['expectedHead'] }),
  // Small answers: the tab reads the file again with `git.changes`; a restore that finds changes names blob ids, never contents.
  'git.revert': write('folder', [...FOLDER, 'path', 'version', 'hunks', 'lines'], KEYS, { required: ['path', 'version'] }),
  'git.restoreReverted': write('folder', [...FOLDER, 'revertId'], KEYS, { required: ['revertId'] }),
  'git.stage': write('folder', [...FOLDER, 'all', 'paths'], KEYS),
  'git.unstage': write('folder', [...FOLDER, 'all', 'paths'], KEYS),
  'git.discard': write('folder', [...FOLDER, 'paths'], KEYS, { required: ['paths'] }),
  'git.fetch': write('folder', [...FOLDER, 'operationId'], KEYS),
  'git.pull': write('folder', [...FOLDER, 'operationId', 'strategy'], KEYS),
  'git.abortInProgress': write('folder', [...FOLDER, 'kind'], KEYS, { required: ['kind'] }),
  'git.continueInProgress': write('folder', [...FOLDER, 'kind', 'operationId'], KEYS, { required: ['kind'] }),
  'git.createBranch': write('folder', [...FOLDER, 'name', 'from', 'checkout'], KEYS, {
    required: ['name']
  }),
  'git.renameBranch': write('folder', [...FOLDER, 'name', 'newName'], KEYS, {
    required: ['name', 'newName']
  }),
  'git.deleteBranch': write('folder', [...FOLDER, 'name', 'force'], KEYS, { required: ['name'] }),
  // Stops a Git action the same connection started; another connection is told it is not running.
  // A Git action on a project's folder is stopped by naming the project; one on a thread's, by the thread.
  'git.cancelOperation': write('folder', [...FOLDER, 'operationId'], KEYS, {
    required: ['operationId'],
    version: 2,
    since: { projectId: 2 }
  }),
  'git.init': write('project', ['projectId'], KEYS),
  'pullRequests.create': write(
    'folder',
    [...FOLDER, 'originThreadId', 'expectedBranch', 'title', 'body', 'base', 'draft'], KEYS,
    { owned: { originThreadId: 'thread' } }
  ),
  'pullRequests.draft': write('folder', [...FOLDER, 'originThreadId', 'expectedBranch', 'base'], KEYS, {
    owned: { originThreadId: 'thread' }
  }),
  // `method` is the one the person confirmed; an owner from before version 2 picks its own.
  'pullRequests.merge': write('folder', [...FOLDER, 'number', 'headSha', 'method'], KEYS, { required: ['number'], version: 2, since: { method: 2 } }),
  'pullRequests.close': write('folder', [...FOLDER, 'number'], KEYS, { required: ['number'] }),
  // Labels, people, text, draft and state of one pull request or issue: of the folder's own repository, as a merge or close
  // is, or one the thread links (`handlers.ts`).
  'pullRequests.change': write('folder', [...FOLDER, 'host', 'nameWithOwner', 'number', 'kind', 'change'], KEYS, {
    required: ['host', 'nameWithOwner', 'number', 'change']
  }),
  'pullRequests.link': write('thread', ['threadId', 'number'], KEYS, { required: ['number'] }),
  'pullRequests.unlink': write('thread', ['threadId'], KEYS),
  'pullRequests.pushTarget': write('thread', ['threadId'], KEYS),
  'pullRequests.watch': write('thread', ['threadId', 'watch', 'number'], KEYS),

  // ---------------------------------------------------------------- terminals
  // A terminal starts in the thread's own folder (or the thread's terminal workspace when it has none), in the owner's
  // own shell and environment, unless the caller names a folder of the thread's (`cwd`), as a window on the owner may.
  // Version 3: `cwd`. Version 4: `cols` and `rows`, the size of the view that shows it.
  'pty.create': write('thread', ['threadId', 'agentId', 'cwd', 'cols', 'rows'], KEYS, {
    terminal: true,
    required: ['agentId'],
    version: 4,
    since: { cwd: 3, cols: 4, rows: 4 }
  }),
  'pty.kill': write('thread', ['threadId', 'ptyId'], KEYS, {
    terminal: true,
    required: ['ptyId'],
    owned: { ptyId: 'pty' }
  }),
  // Input and resizes are numbered and kept out of the ledger: a resend of the same number is not applied twice.
  // Version 2 of a resize: `use`, a person uses the terminal on the caller's screen, so it has that screen's size.
  'pty.write': write('thread', ['threadId', 'ptyId', 'seq', 'data'], KEYS, {
    terminal: true,
    sequenced: true,
    durable: false,
    required: ['ptyId', 'seq', 'data'],
    owned: { ptyId: 'pty' }
  }),
  'pty.resize': write('thread', ['threadId', 'ptyId', 'seq', 'cols', 'rows', 'use'], KEYS, {
    terminal: true,
    sequenced: true,
    durable: false,
    required: ['ptyId', 'seq'],
    owned: { ptyId: 'pty' },
    version: 2,
    since: { use: 2 }
  }),
  // A thread's browser: the device's hold of it, and the numbered input of that hold. Neither is kept in the ledger: a
  // hold is renewed every few seconds and answered with where it is, and each input carries its own number, which the
  // browser applies once. A device's tab operation (show a tab) is live and never kept, as a hold is.
  'browser.view.hold': write('thread', ['threadId', 'viewId', 'request'], KEYS, { via: 'domain', durable: false, live: true, required: ['viewId', 'request'] }),
  'browser.view.resume': write('thread', ['threadId', 'viewId', 'holdId', 'requestId'], KEYS, { via: 'domain', durable: false, live: true, required: ['viewId', 'holdId', 'requestId'] }),
  'browser.view.tab': write('thread', ['threadId', 'viewId', 'request'], KEYS, { via: 'domain', durable: false, live: true, required: ['viewId', 'request'] }),
  // Version 2: an input in `inputs` may carry `focus` (typing for one focus generation, refused as `focus-changed` once
  // it moved on), and each ack carries `focus` (the kind of field that has the keyboard). A caller sends `focus` only
  // to an owner at version 2 or later.
  'browser.view.send': write('thread', ['threadId', 'viewId', 'holdId', 'inputs'], KEYS, { via: 'domain', durable: false, live: true, required: ['viewId', 'holdId', 'inputs'], version: 2 }),
  // A bot's terminal (`shared/bots/personal/terminal.ts`): a shell in the bot's files folder here, which the owner
  // resolves and makes itself. The caller names the bot and nothing else about where or how it runs: no folder,
  // command, shell arguments or variables. The rest is a thread's terminal's, held to the bot's terminals instead of a
  // thread's (`owned` checks the terminal is that bot's), behind the same terminal switch.
  // Version 2: `cols` and `rows`, as `pty.create`.
  'pty.bot.create': write('bot', ['botId', 'agentId', 'cols', 'rows'], KEYS, { terminal: true, required: ['botId', 'agentId'], version: 2, since: { cols: 2, rows: 2 } }),
  'pty.bot.kill': write('bot', ['botId', 'ptyId'], KEYS, { terminal: true, required: ['botId', 'ptyId'], owned: { ptyId: 'pty' } }),
  'pty.bot.write': write('bot', ['botId', 'ptyId', 'seq', 'data'], KEYS, {
    terminal: true,
    sequenced: true,
    durable: false,
    required: ['botId', 'ptyId', 'seq', 'data'],
    owned: { ptyId: 'pty' }
  }),
  'pty.bot.resize': write('bot', ['botId', 'ptyId', 'seq', 'cols', 'rows', 'use'], KEYS, {
    terminal: true,
    sequenced: true,
    durable: false,
    required: ['botId', 'ptyId', 'seq'],
    owned: { ptyId: 'pty' },
    version: 2,
    since: { use: 2 }
  }),

  // ---------------------------------------------------------------- projects and the computer
  // A new thread records the computer that asked (`startedFrom`), as for a phone.
  // Version 2: `agent` (`ROUTED_AGENT_KEY`), accepted from another computer's daemon only, never from a phone.
  // Version 3: `hidden`, read only with `agent`: a thread an agent starts is out of the sidebar unless it is false.
  // Version 4: `subagent`, read only with `agent`: the thread is the sender's subagent (`ThreadStartedFrom.agent.subagent`).
  // Version 6: `baseBranch`, a window's: the branch of the project a new worktree starts from (`threads.create` checks it
  // there). Never droppable: a caller whose owner predates it is refused, so the branch is never silently left out.
  // Version 7: `readOnly`, read only with `agent` and `subagent`: the subagent is held read-only there, in the project's
  // own folder with the read-only tools (`MmsRemoteBackend.createThread`). Never droppable: a caller checks the owner's
  // version first and refuses the task (`update_needed`) rather than start it without being held read-only.
  // Version 8: `prepare`, a window's: the chat is made while its person types the first message, and its worktree is
  // made at once (`MmsRemoteBackend.createThread`). Never droppable: an owner from before it makes nothing early, and the
  // chat is made at Send as before.
  // Version 9: `agent` as `orchestrator.send` version 15.
  // Version 10: `model` and `permissionMode`, so a thread is made with both in one step. A mode the model's agent doesn't have
  // is refused (`permission_mode_unenforceable`) and no thread is made. An agent's create takes a mode up to the agent's
  // own, and the thread gets the nearest stricter one its model has. Neither key is ever dropped. A chat made early
  // (`prepare`) may leave both out: its mode is a choice until its first turn starts (`permissionModeSettled`), and the
  // first message's `expect.permissionMode` is that choice.
  // Version 11: `requestId`, a window's: the chat's id follows from it (`threadIdOfRequest`), so asking again after a lost
  // answer finds the same chat. Never droppable: without it a second one would be made.
  'threads.create': write(
    'computer',
    ['name', 'projectId', 'worktreeEnabled', 'startedFromProjectId', ROUTED_AGENT_KEY, 'hidden', 'subagent', 'baseBranch', 'readOnly', 'prepare', 'model', 'permissionMode', 'requestId'],
    // A window here may also say which bot answers (`answeredAs`); another computer may not (it is not a key here).
    { ...THREAD_AND_PROJECT, params: { bots: ['answeredAs.botId'] } },
    {
      via: 'backend',
      required: ['name'],
      version: 11,
      since: { [ROUTED_AGENT_KEY]: ROUTED_AGENT_METHODS['threads.create'], hidden: 3, subagent: 4, baseBranch: 6, readOnly: 7, prepare: 8, model: 10, permissionMode: 10, requestId: 11 }
    }
  ),
  'projects.rename': write('project', ['projectId', 'name'], THREAD_AND_PROJECT, { required: ['name'] }),
  'projects.setSettings': write('project', ['projectId', 'model', 'worktreeEnabled', 'repositories', 'permissionMode', 'quickAction'], THREAD_AND_PROJECT, { version: 2, since: { permissionMode: 2, quickAction: 2 } }),
  'projects.quickActions': read('project', ['projectId'], THREAD_AND_PROJECT),
  // The actions a thread's side card shows: the profile's actions for every project (the built-in ones among them) and
  // its project group's. A thread with no project has those for every project alone, so this is a thread row.
  'quickActions.list': read('thread', ['threadId'], KEYS),
  'projects.pin': write('project', ['projectId', 'pinned'], THREAD_AND_PROJECT),
  'projects.remove': write('project', ['projectId'], { keys: 'routed', result: { projects: ['projects[].id'] } }),
  // Trust this repository's Git settings: its own filters (git-crypt, a local Git LFS) as they are now are the person's, and
  // Mousse runs them. That is as much as a terminal there, so the owner also needs terminal access for the caller (`OwnerRoutes`).
  'projects.trustGitSettings': write('project', ['projectId'], KEYS),
  // The project's icon as the owner reads it (a checked image), and the icon choice: the folder's own or none. A file of
  // the owner is picked as the icon only there, so `custom` and its path are not taken.
  'projects.icon': read('project', ['projectId'], KEYS),
  'projects.setIcon': write('project', ['projectId', 'mode'], KEYS, { required: ['mode'] }),
  // The project's folder, picked by browsing the owner's folders (`folders.browse`); the backend refuses what
  // `projects.open` refuses.
  'projects.setPath': write('project', ['projectId', 'path'], KEYS, { via: 'backend', required: ['path'], absolutePath: true }),
  // A call that names a path of the owner; the backend refuses what a device may not open.
  'projects.open': write('computer', ['path', 'checkoutLink'], THREAD_AND_PROJECT, {
    via: 'backend',
    required: ['path'],
    absolutePath: true,
    version: 2,
    since: { checkoutLink: 2 }
  }),
  'projects.match': read('computer', ['roots', 'remotes'], { keys: 'routed', result: { projects: ['projectId'] } }, { via: 'backend', required: ['roots'] }),
  // Version 2: `projectId`, the project a new chat there is drafted in, whose skills it then offers too. An owner from
  // before it can only answer for a personal draft.
  'composer.options': read('computer', ['threadId', 'projectId'], KEYS, { via: 'backend', version: 2, since: { projectId: 2 } }),
  // `provider` filters the agent logs (`agent` on the Hub/phone API) so it does not collide with `ROUTED_AGENT_KEY`.
  'usage.history': read('computer', ['range', 'timeZone', 'provider'], KEYS, { via: 'backend', required: ['range'] }),
  // The Usage page's current limits of another computer, by account, as `usage.limits` answers a phone.
  'usage.limits': read('computer', [], KEYS, { via: 'backend' }),
  // What a link in a message shows, for a phone: this computer asks the site (`LinkPreviews`).
  'links.preview': read('computer', ['url'], KEYS, { via: 'backend', required: ['url'] }),
  // The Usage page's Limit trends of another computer: the 5-hour and weekly readings it kept, as its own page draws them.
  'providers.limitTrends': read('computer', ['range'], KEYS, { required: ['range'] }),
  'projects.list': read('computer', [], { keys: 'routed', result: { projects: ['projects[].id'] } }),
  'threads.list': read('computer', ['projectId'], THREAD_ROWS),
  // Version 2: `perThread`, one message hit per thread (the sidebar's filter on another computer). Version 3:
  // `titlesOnly`, thread titles only, archived ones too (the composer's `#` list); an owner from before it answers with
  // every hit, of which the caller keeps the title matches.
  'threads.search': read('computer', ['query', 'limit', 'perThread', 'titlesOnly'], KEYS, { required: ['query'], version: 3, since: { perThread: 2, titlesOnly: 3 } }),
  'activity.snapshot': read('computer', [], { keys: 'routed', result: { threads: ['activity{}'] } }),
  'chatReferences.resolve': read('computer', ['reference'], KEYS, { required: ['reference'] }),
  'providers.snapshots': read('computer', ['scope'], KEYS),

  // ---------------------------------------------------------------- providers of the computer
  // Settings → Providers of another computer: its entries, switches, models, installs and sign-ins, kept and run
  // there. A key or a pasted sign-in answer travels in this call only and is saved on the owner; the caller keeps
  // nothing of it. The caller's page reads with `providers.events` what happened to the operations it started
  // (progress, sign-in prompts) and whether the entries changed: answered from memory, never written to disk on either
  // computer. Editing a provider's own settings file and moving an entry stay with a window of the computer itself. Checking an
  // entry again keeps nothing in the ledger but starts its agent, so it needs Full.
  // `ack` (version 2): what the window that started an operation has applied of it, so its events go for every window.
  'providers.events': read('computer', ['after', 'ack'], KEYS, { version: 2, since: { ack: 2 } }),
  'providers.catalog.addOptions': read('computer', [], KEYS),
  'providers.registry.search': read('computer', ['query'], KEYS),
  'providers.instances.recheck': read('computer', ['instanceId'], KEYS, { required: ['instanceId'] }),
  'providers.instances.add': write('computer', ['driver', 'config', 'slug', 'signIn'], KEYS, { required: ['driver'] }),
  'providers.instances.setSecret': write('computer', ['instanceId', 'value'], KEYS, { required: ['instanceId', 'value'] }),
  'providers.instances.remove': write('computer', ['instanceId'], KEYS, { required: ['instanceId'] }),
  'providers.instances.configure': write('computer', ['instanceId', 'patch'], KEYS, { required: ['instanceId', 'patch'] }),
  'providers.instances.setEnabled': write('computer', ['instanceId', 'enabled'], KEYS, { required: ['instanceId', 'enabled'] }),
  'providers.instances.install': write('computer', ['instanceId'], KEYS, { required: ['instanceId'] }),
  'providers.instances.removeInstall': write('computer', ['instanceId', 'force'], KEYS, { required: ['instanceId'] }),
  'providers.instances.cancelInstall': write('computer', ['operationId'], KEYS, { required: ['operationId'] }),
  // `version` (2): go back to that earlier version instead of updating.
  'providers.instances.update': write('computer', ['instanceId', 'version'], KEYS, { required: ['instanceId'], version: 2, since: { version: 2 } }),
  'providers.instances.signIn': write('computer', ['instanceId', 'method'], KEYS, { required: ['instanceId'] }),
  'providers.instances.respondSignIn': write('computer', ['operationId', 'response'], KEYS, { required: ['operationId', 'response'] }),
  'providers.instances.signOut': write('computer', ['instanceId'], KEYS, { required: ['instanceId'] }),
  'providers.instances.refreshModels': write('computer', ['instanceId'], KEYS, { required: ['instanceId'] }),
  'providers.instances.refreshAllModels': write('computer', [], KEYS),
  'providers.instances.setModelPrefs': write('computer', ['instanceId', 'patch'], KEYS, { required: ['instanceId', 'patch'] }),
  // A Codex entry's model provider, read from that computer's own config.toml: the owner answers a summary (the table,
  // its name and host) and never the key, not even masked. Agreeing names the offer exactly as that computer read it
  // (its table and base URL), or `null` for ChatGPT; the key stays in that computer's file.
  'providers.instances.modelRoute': read('computer', ['instanceId'], KEYS, { required: ['instanceId'] }),
  'providers.instances.setModelRoute': write('computer', ['instanceId', 'route'], KEYS, { required: ['instanceId'] }),
  // The settings file a new entry would read there, before Add: the Codex setup choice names it.
  'providers.instances.addPreview': read('computer', ['driver', 'config'], KEYS, { required: ['driver'] }),
  // Whether that computer's own copy of an agent is installed and signed in, for Add provider there. Version 2 names the agent.
  'providers.instances.computerSignIns': read('computer', ['driver'], KEYS, { required: ['driver'], version: 2, since: { driver: 2 } }),
  // The speech providers of that computer (Settings, Speech): which are connected, never a key. A key travels in
  // `setSpeechKey` only and is saved there; `apiKey: null` disconnects.
  'providers.speechConnections': read('computer', [], KEYS),
  'providers.setSpeechKey': write('computer', ['providerId', 'apiKey', 'replace'], KEYS, { required: ['providerId', 'apiKey'] }),
  'providers.refreshSpeechModels': write('computer', ['providerId'], KEYS, { required: ['providerId'] }),
  // Local model servers of that computer, found on its own loopback; a server's key travels in `connect` only.
  'providers.local.detect': read('computer', [], KEYS),
  // `hosted` (2): a hosted OpenAI-compatible API (Add provider → OpenAI-compatible API), not a server that loads models.
  'providers.local.connect': write('computer', ['address', 'apiKey', 'allowCleartext', 'hosted'], KEYS, { required: ['address'], version: 2, since: { hosted: 2 } }),
  'providers.local.setModel': write('computer', ['providerId', 'modelId', 'window'], KEYS, { required: ['providerId', 'modelId', 'window'] }),
  'providers.local.checkTools': write('computer', ['providerId', 'modelId'], KEYS, { required: ['providerId', 'modelId'] }),

  // ---------------------------------------------------------------- extensions of the computer
  // The Extensions page of another computer: what is installed there, its marketplace, and each extension's accounts, bots
  // and settings, kept and run there. Every one needs Full (`AccessGate`), the reads too. A key, an app password or a
  // Google sign-in travels in its call only and is saved on the owner; answers never hold one. A package file is
  // installed only at a window of the computer itself: a routed install names a marketplace listing.
  // `extensions.changes` moves on whenever something of it changed there, so an open page knows to read again.
  'extensions.changes': read('computer', [], 'none', { via: 'domain' }),
  'extensions.list': read('computer', [], { keys: 'routed', result: { bots: ['extensions[].connectedBotIds[]'] } }, { via: 'domain' }),
  'extensions.catalog': read('computer', ['registryId', 'query', 'cursor'], KEYS, { via: 'domain' }),
  'extensions.media': read('computer', ['extensionId', 'registryId'], KEYS, { via: 'domain', required: ['extensionId'] }),
  // Fetches the catalogs there again: it changes no setting and may be sent twice, so nothing of it is kept.
  'extensions.syncCatalog': read('computer', ['registryId', 'due'], KEYS, { via: 'domain' }),
  'extensions.install': write('computer', ['registryId', 'extensionId', 'version', 'approvedAuthority'], KEYS, { via: 'domain', required: ['registryId', 'extensionId', 'approvedAuthority'] }),
  'extensions.update': write('computer', ['extensionId', 'expectedGeneration', 'approvedAuthority', 'expectedSha256'], KEYS, { via: 'domain', required: ['extensionId', 'expectedGeneration'] }),
  'extensions.setEnabled': write('computer', ['extensionId', 'expectedGeneration', 'enabled'], KEYS, { via: 'domain', required: ['extensionId', 'expectedGeneration', 'enabled'] }),
  'extensions.rollback': write('computer', ['extensionId', 'expectedGeneration'], KEYS, { via: 'domain', required: ['extensionId', 'expectedGeneration'] }),
  'extensions.uninstall': write('computer', ['extensionId', 'expectedGeneration', 'removeData'], KEYS, { via: 'domain', required: ['extensionId', 'expectedGeneration', 'removeData'] }),
  'extensions.addRegistry': write('computer', ['name', 'catalogUrl', 'signatureUrl', 'publicKeys'], KEYS, { via: 'domain', required: ['name', 'catalogUrl', 'publicKeys'] }),
  'extensions.removeRegistry': write('computer', ['registryId'], KEYS, { via: 'domain', required: ['registryId'] }),
  // One extension's connections: the projects it is turned on or off in, the threads it is muted in, the bots it serves.
  'extensions.connections': read('computer', ['extensionId'], EXTENSION_CONNECTIONS, { via: 'domain', required: ['extensionId'] }),
  'extensions.setConnection': write(
    'computer',
    ['extensionId', 'kind', 'threadPolicy', 'projectId', 'enabled', 'threadId', 'muted', 'botId', 'connected', 'accounts'],
    { ...EXTENSION_CONNECTIONS, params: { threads: ['threadId'], projects: ['projectId'], bots: ['botId'] } },
    { via: 'domain', required: ['extensionId', 'kind'] }
  ),
  // An extension names its own settings: one called `projectId` is its text, never a project of Mousse, so no key rule.
  'extensions.settings': read('computer', ['extensionId'], 'none', { via: 'domain', required: ['extensionId'] }),
  'extensions.updateSettings': write('computer', ['extensionId', 'values'], 'none', { via: 'domain', required: ['extensionId', 'values'] }),
  'extensions.setSecret': write('computer', ['extensionId', 'slot', 'value'], KEYS, { via: 'domain', required: ['extensionId', 'slot', 'value'] }),
  'extensions.deleteSecret': write('computer', ['extensionId', 'slot'], KEYS, { via: 'domain', required: ['extensionId', 'slot'] }),
  'extensions.accounts.list': read('computer', ['extensionId', 'key'], 'none', { via: 'domain', required: ['extensionId', 'key'] }),
  'extensions.accounts.checkStatus': read('computer', ['extensionId', 'key'], 'none', { via: 'domain', required: ['extensionId', 'key'] }),
  // Sign in with Google for an account there, in the browser here: this computer listens for the browser (`callback`, its
  // port and state) and the owner makes the consent address and keeps the PKCE verifier. The start is kept nowhere, since
  // it carries the person's key: one sent twice only starts over. `answerGoogleSignIn` brings the browser's code, which
  // the owner trades and saves the account.
  'extensions.accounts.startGoogleSignIn': write('computer', ['extensionId', 'key', 'attemptId', 'keyJson', 'clientId', 'clientSecret', 'email', 'callback'], 'none', { via: 'domain', durable: false, live: true, required: ['extensionId', 'key', 'attemptId', 'callback'] }),
  'extensions.accounts.answerGoogleSignIn': write('computer', ['extensionId', 'key', 'attemptId', 'code'], 'none', { via: 'domain', required: ['extensionId', 'key', 'attemptId', 'code'] }),
  'extensions.accounts.connectAppPassword': write('computer', ['extensionId', 'key', 'attemptId', 'email', 'appPassword'], 'none', { via: 'domain', required: ['extensionId', 'key', 'attemptId', 'email', 'appPassword'] }),
  'extensions.accounts.cancelConnect': write('computer', ['extensionId', 'attemptId'], 'none', { via: 'domain', required: ['extensionId', 'attemptId'] }),
  'extensions.accounts.setDefault': write('computer', ['extensionId', 'key', 'email'], 'none', { via: 'domain', required: ['extensionId', 'key', 'email'] }),
  'extensions.accounts.remove': write('computer', ['extensionId', 'key', 'email'], 'none', { via: 'domain', required: ['extensionId', 'key', 'email'] }),
  'extensions.keyPool.list': read('computer', ['extensionId', 'key'], 'none', { via: 'domain', required: ['extensionId', 'key'] }),
  'extensions.keyPool.add': write('computer', ['extensionId', 'key', 'label', 'secret'], 'none', { via: 'domain', required: ['extensionId', 'key', 'label', 'secret'] }),
  'extensions.keyPool.replace': write('computer', ['extensionId', 'key', 'keyId', 'secret', 'label'], 'none', { via: 'domain', required: ['extensionId', 'key', 'keyId', 'secret'] }),
  'extensions.keyPool.update': write('computer', ['extensionId', 'key', 'keyId', 'label', 'disabled'], 'none', { via: 'domain', required: ['extensionId', 'key', 'keyId'] }),
  'extensions.keyPool.reorder': write('computer', ['extensionId', 'key', 'orderedIds'], 'none', { via: 'domain', required: ['extensionId', 'key', 'orderedIds'] }),
  'extensions.keyPool.remove': write('computer', ['extensionId', 'key', 'keyId'], 'none', { via: 'domain', required: ['extensionId', 'key', 'keyId'] }),
  'extensions.keyPool.checkAgain': write('computer', ['extensionId', 'key', 'keyId'], 'none', { via: 'domain', required: ['extensionId', 'key', 'keyId'] }),
  'extensions.search.status': read('computer', [], 'none', { via: 'domain' }),
  'extensions.search.select': write('computer', ['mode', 'extensionId', 'providerId', 'fallbackToFree'], 'none', { via: 'domain', required: ['mode'] }),
  'extensions.search.migrateLegacyKey': write('computer', ['service', 'extensionId', 'label'], 'none', { via: 'domain', required: ['service', 'extensionId'] }),
  'skills.list': read('computer', [], KEYS),
  'skills.read': read('computer', ['skillId'], KEYS, { required: ['skillId'] }),
  'github.status': read('computer', [], KEYS),
  // Settings → Source control of the owner, and New project's Clone on it: its GitHub account, the account's
  // repositories, Connect (install GitHub CLI when it is missing and sign it in; the owner also needs terminal access
  // for the caller, `OwnerRoutes`) with the one-time code relayed by `sourceControl.status`, and a clone into a folder
  // there that becomes a project there. The owner checks the folder as it checks `projects.open`.
  'sourceControl.status': read('computer', ['refresh'], KEYS, { via: 'domain' }),
  'sourceControl.repositories': read('computer', ['provider', 'refresh'], KEYS, { via: 'domain', required: ['provider'] }),
  'sourceControl.connect': write('computer', ['provider'], KEYS, { via: 'domain', required: ['provider'] }),
  'sourceControl.cancel': write('computer', ['provider'], KEYS, { via: 'domain', required: ['provider'] }),
  'sourceControl.clone': write('computer', ['provider', 'repository', 'path', 'branch', 'checkoutLink', 'operationId'], THREAD_AND_PROJECT, {
    via: 'domain',
    required: ['provider', 'repository', 'path'],
    absolutePath: true,
    // `operationId` (3): the clone reports where it is, and `sourceControl.cancelClone` stops it.
    version: 3,
    since: { checkoutLink: 2, operationId: 3 }
  }),
  'sourceControl.cancelClone': write('computer', ['operationId'], KEYS, { via: 'domain', required: ['operationId'] }),
  // The folders of the owner by name, to pick where a clone goes by browsing: never files, hidden folders, the Mousse
  // data folder or folders that hold credentials (`folderBrowse.ts`).
  'folders.browse': read('computer', ['path'], KEYS, { via: 'domain', absolutePath: true }),
  // A project's GitHub repository and the branch checked out, so Add to machine on any computer can clone it elsewhere
  // (on the caller too): read on the computer that has the project.
  'sourceControl.projectSource': read('project', ['projectId'], KEYS, { via: 'domain' }),
  'pullRequests.list': read('project', ['projectId', 'limit', 'force'], KEYS),
  'pullRequests.resolve': read('project', ['projectId', 'reference'], KEYS, { required: ['reference'] }),

  // ---------------------------------------------------------------- Settings → Devices of the owner
  // Its devices and what each may do there, without keys, addresses, routes, SSH records or invitations
  // (`shared/access.ts`). All of it needs Full there. Never an agent's (not in `ROUTED_AGENT_METHODS`).
  'deviceAccess.list': read('computer', [], KEYS),
  'deviceAccess.ends': read('computer', ['device', 'level', 'projects', 'remove'], KEYS, { required: ['device'] }),
  'deviceAccess.set': write('computer', ['device', 'level', 'projects', 'confirmed', 'clientRequestId'], KEYS, { required: ['device'] }),
  'deviceAccess.setBots': write('computer', ['device', 'botIds', 'scope', 'clientRequestId'], KEYS, { required: ['device', 'botIds', 'scope'] }),
  'deviceAccess.setBot': write('computer', ['botId', 'choice', 'clientRequestId'], KEYS, { required: ['botId', 'choice'] }),
  'deviceAccess.remove': write('computer', ['device', 'confirmed', 'clientRequestId'], KEYS, { required: ['device'] }),
  // What was done there from a device, less anything of a private thread (`deviceActivityOf`).
  'deviceAccess.activity': read('computer', ['device'], KEYS, { required: ['device'] }),
  'deviceAccess.clearRules': write('computer', ['device', 'threadId', 'ruleId', 'clientRequestId'], KEYS, { required: ['device'] }),
  // How that computer is connected to each of its devices, as its own Devices page draws it, without keys, addresses or
  // SSH records (`shared/bridge/remoteDevices.ts`). Full reads it. Never an agent's either.
  'devices.read': read('computer', [], KEYS, { version: 6 }),
  // One of those ways used first, tried again, off or on: by its kind alone, no address either way (`DevicesHost.change`).
  'devices.way': write('computer', ['device', 'do', 'way', 'clientRequestId'], KEYS, { required: ['device', 'do'] }),
  // One request that waits there answered by its id, for that computer alone (`DevicesHost.answer`).
  'devices.answer': write('computer', ['request', 'access', 'clientRequestId'], KEYS, { required: ['request'] }),
  // That computer asks one of its devices for more there, or takes it back: the device itself decides.
  'devices.ask': write('computer', ['device', 'level', 'clientRequestId'], KEYS, { required: ['device'] }),
  // A step of updating one of its devices, which never names a version (`DevicesHost.update`), and how far that is.
  'devices.update': write('computer', ['device', 'do', 'job', 'runningTurns', 'clientRequestId'], KEYS, { required: ['device', 'do'] }),
  'devices.updateStatus': read('computer', ['device', 'job'], KEYS, { required: ['device'] }),

  // ---------------------------------------------------------------- automations
  // An automation is stored and run by the one computer that owns it; another computer lists, adds and edits it
  // there, never in its own store. The list answers only automations another computer may see: no bot's, and none
  // bound to (or added by) a private thread. Adding or editing one starts turns on the owner, so it is chat, like a
  // send.
  'automations.list': read('computer', [], AUTOMATION_INDEX, { via: 'domain' }),
  // Version 2 of create, update, run, pause and delete: `agent`, an agent's schedule tool (`ROUTED_AGENT_SCHEDULE_METHODS`).
  // A marked create takes the tool's arguments as `input`, and a marked update as `patch`. An owner from before it is
  // never sent one (`RoutedClient.unsupportedKey`): an agent's change is never made as a person's.
  // Version 3 of those, and 2 of the list: `agent` as `orchestrator.send` version 15.
  'scheduled.list': read('computer', [ROUTED_AGENT_KEY], ROUTED_WITH_JOBS, { required: [ROUTED_AGENT_KEY], ...takingMark(ROUTED_AGENT_SCHEDULE_METHODS['scheduled.list']) }),
  'scheduled.create': chat('computer', ['input', ROUTED_AGENT_KEY], ROUTED_WITH_JOBS, { required: ['input'], ...takingMark(ROUTED_AGENT_SCHEDULE_METHODS['scheduled.create']) }),
  'scheduled.update': chat('computer', ['id', 'patch', ROUTED_AGENT_KEY], JOB_BY_ID_WITH_JOBS, { required: ['id', 'patch'], ...takingMark(ROUTED_AGENT_SCHEDULE_METHODS['scheduled.update']) }),
  'scheduled.run': chat('computer', ['id', ROUTED_AGENT_KEY], JOB_BY_ID_WITH_JOBS, { required: ['id'], ...takingMark(ROUTED_AGENT_SCHEDULE_METHODS['scheduled.run']) }),
  'scheduled.pause': write('computer', ['id', 'reason', 'until', ROUTED_AGENT_KEY], JOB_BY_ID_WITH_JOBS, { required: ['id'], ...takingMark(ROUTED_AGENT_SCHEDULE_METHODS['scheduled.pause']) }),
  'scheduled.resume': write('computer', ['id'], JOB_BY_ID_WITH_JOBS, { required: ['id'] }),
  'scheduled.delete': write('computer', ['id', ROUTED_AGENT_KEY], JOB_BY_ID_WITH_JOBS, { required: ['id'], ...takingMark(ROUTED_AGENT_SCHEDULE_METHODS['scheduled.delete']) }),
  // Keep and Resend are answered by the owner: Keep removes the end there, and Resend replays a request whose stored
  // body never leaves it (the caller names the delivery only). Resend starts a run, so it is chat, like Run now.
  'automations.keep': write('computer', ['jobId'], { ...JOB_BY_JOB_ID, result: { jobs: ['job.id'] } }, { via: 'domain', required: ['jobId'] }),
  'automations.request.resend': chat('computer', ['jobId', 'occurrenceId'], JOB_BY_JOB_ID, { via: 'domain', required: ['jobId', 'occurrenceId'] }),
  // The inbox stays with the computer that ran the runs: another computer reads its runs, Needs you and Tuning notes
  // (only those of automations it may see, `automationInboxForComputer`), a run's own answer, and opens, resolves and
  // calibrates there, by the run's or note's qualified id.
  'automations.inbox.list': read('computer', [], { keys: 'routed', result: AUTOMATION_INBOX }, { via: 'domain' }),
  'automations.inbox.counts': read('computer', [], KEYS, { via: 'domain' }),
  'automations.inbox.answer': read('computer', ['runId'], KEYS, { via: 'domain', required: ['runId'] }),
  'automations.inbox.seen': write('computer', ['runId'], KEYS, { via: 'domain', required: ['runId'] }),
  'automations.inbox.resolve': write('computer', ['runId'], KEYS, { via: 'domain', required: ['runId'] }),
  'automations.inbox.calibrate': write('computer', ['runId', 'kind'], { keys: 'routed', result: { jobs: ['note.jobId'] } }, { via: 'domain', required: ['runId', 'kind'] }),
  'automations.tuning.remove': write('computer', ['noteId'], KEYS, { via: 'domain', required: ['noteId'] })
} as Record<string, RoutedRow>)

/**
 * The routed rows that name one automation (a scheduled job) of the owner, and the key that holds its id. The owner
 * answers each only for an automation it lets another computer see (`OwnerRoutes.assertAutomation`). Read from the
 * rows' declarations (`refs.params.jobs`).
 */
export const ROUTED_JOB_ID_KEYS: Readonly<Record<string, 'id' | 'jobId'>> = Object.freeze(
  Object.fromEntries(
    Object.entries(ROUTED_METHODS).flatMap(([method, { refs }]) => {
      const key = refs === 'none' ? undefined : refs.params?.jobs?.[0]
      return key === 'id' || key === 'jobId' ? [[method, key] as const] : []
    })
  )
)

/**
 * Those that name it by `id`. A `jobId` is an id key the router unqualifies with every other (`unqualifyRoutedParams`);
 * a bare `id` is not, so the router reads these itself.
 */
export const ROUTED_JOB_METHODS: readonly string[] = Object.keys(ROUTED_JOB_ID_KEYS).filter((method) => ROUTED_JOB_ID_KEYS[method] === 'id')

/**
 * The routed inbox rows that name a run or a Tuning note of the owner, and the key that holds its id. The owner answers
 * each only for a run (or a note) of an automation it lets another computer see (`OwnerRoutes.assertInboxEntry`).
 */
export const ROUTED_INBOX_ID_KEYS: Readonly<Record<string, 'runId' | 'noteId'>> = {
  'automations.inbox.answer': 'runId',
  'automations.inbox.seen': 'runId',
  'automations.inbox.resolve': 'runId',
  'automations.inbox.calibrate': 'runId',
  'automations.tuning.remove': 'noteId'
}

/** A refusal of the owner, with the code and details the owner's own window would show. */
export interface RoutedRefusal {
  code: string
  message: string
  details?: unknown
}

/**
 * What every routed row answers. A refusal (`thread_not_found`, `queue_conflict`,
 * `ceiling_exceeded`...) is a completed `{ ok: false }`, never `outcome_uncertain`: the
 * caller rethrows it as the same error a local call would have raised. Only a crash after the
 * handler started leaves the outcome unknown.
 */
export type RoutedReply = { ok: true; result: unknown } | { ok: false; error: RoutedRefusal }

export const isRoutedReply = (value: unknown): value is RoutedReply => {
  if (!value || typeof value !== 'object') return false
  const reply = value as { ok?: unknown; error?: unknown }
  if (reply.ok === true) return true
  const error = reply.error as { code?: unknown; message?: unknown } | undefined
  return reply.ok === false && typeof error?.code === 'string' && typeof error.message === 'string'
}

/** An ephemeral read larger than this does not fit one RPC reply: it is held for the caller and fetched in pages. */
export const ROUTED_REPLY_MAX_BYTES = 63 * 1024
/**
 * Raw bytes in one page. A page travels as base64 inside one RPC reply (63 KiB at most), so 48 KiB of
 * raw bytes would not fit; 45 KiB becomes 60 KiB of text.
 */
export const ROUTED_PAGE_BYTES = 45 * 1024
/** How long a paged result waits for the caller to fetch it. */
export const ROUTED_PAGES_TTL_MS = 60_000
/**
 * Results held for one caller at once, and their bytes. A newer one pushes out the oldest. Eight, so a caller that reads
 * several pictures ahead (a thread's replies, a chat's attachments) still finds the first when it comes to fetch it.
 */
export const ROUTED_PAGES_PER_CALLER = 8
export const ROUTED_PAGES_CALLER_BYTES = 32 * 1024 * 1024

/**
 * Staged values: one at most 25 MiB (the blob store's bound), per caller and in total, and how long each is kept. A
 * value of a send is written to disk as it arrives, never held in memory, so what a caller and all callers may hold is
 * room on disk: per caller as much as a message's files to a bot may be (`REMOTE_BOT_SENT_BYTES` is this), and room
 * for two such in all. A send is also refused when holding it would leave less than `ROUTED_STAGE_DISK_RESERVE_BYTES`
 * free on that disk.
 */
export const ROUTED_STAGE_ITEM_BYTES = 25 * 1024 * 1024
export const ROUTED_STAGE_CALLER_BYTES = 4 * 1024 * 1024 * 1024
export const ROUTED_STAGE_TOTAL_BYTES = 8 * 1024 * 1024 * 1024
/** Free disk a send never takes: holding it must leave at least this much free where staged values are kept. */
export const ROUTED_STAGE_DISK_RESERVE_BYTES = 1024 * 1024 * 1024
export const ROUTED_STAGE_TTL_MS = 60 * 60 * 1000
/**
 * One part of `routed.stage.part`: 32 KiB, under 44 KiB as base64, so a part and its keys fit one request. A value goes
 * up a part at a time, each part an ordinary call that a lost link retries, as a bot's files do (`bots.stage`).
 */
export const ROUTED_STAGE_PART_BYTES = 32 * 1024
/**
 * Parts of one value a caller keeps in flight at once (`routed.stage.open`): it does not wait for one answer per part,
 * and the owner takes a part this far ahead of what it holds in order.
 */
export const ROUTED_STAGE_WINDOW_PARTS = 8
/**
 * Parts of one value a caller keeps in flight at once. Every part goes on the link's control lane, which holds at most
 * 256 KiB waiting to be sent (`MUX_WINDOWS` in `mms/net/link/mux.ts`) and refuses more as busy. At about 44 KiB a part,
 * four leave room for the link's other calls. The owner still takes a part `ROUTED_STAGE_WINDOW_PARTS` ahead.
 */
export const ROUTED_STAGE_PARTS_IN_FLIGHT = 4
/** Values one call may stage. */
export const ROUTED_STAGED_MAX_PER_CALL = 4
export const isStageId = (value: unknown): value is string =>
  typeof value === 'string' && /^stg_[0-9a-f]{32}$/.test(value)
/**
 * The id of one send (`routed.send.open`): a message and the large values it carries. The caller derives it from the
 * call's method and request id, so every attempt of the same request has the same one.
 */
export const isSendId = (value: unknown): value is string => typeof value === 'string' && /^snd_[0-9a-f]{32}$/.test(value)
/**
 * How long a send the owner accepted is still answered as accepted, so a retry sends no bytes again: as long as the
 * owner's request ledger keeps the result that retry is answered with (`LEDGER_RETENTION_MS`, 7 days).
 */
export const ROUTED_SEND_ACCEPTED_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Reads whose result can be megabytes, and so are built in several copies before they are paged. A
 * computer may have this many of them under way at once; the next is refused `rate_limited`.
 */
export const ROUTED_LARGE_READS: readonly string[] = [
  'thread.snapshot',
  'thread.messages',
  'thread.messageImage',
  'thread.replyImage',
  'applets.picture',
  'thread.handedFile',
  'files.read',
  'files.readAsset',
  'git.diff',
  'git.changes',
  'review.file',
  'review.turnFile',
  'runs.events'
]
export const ROUTED_LARGE_READS_PER_CALLER = 2
/**
 * Whether a call is one of them. A thread's snapshot without its transcript is small: it is what a window reads beside
 * the thread's view when it opens one, which never waits behind pictures, files and diffs.
 */
export const isRoutedLargeRead = (method: string, params: unknown): boolean =>
  ROUTED_LARGE_READS.includes(method) &&
  !(method === 'thread.snapshot' && (params as { transcript?: unknown } | null)?.transcript === false)

/** The most one numbered input call carries; the caller cuts a longer paste into calls of this size, in order. */
export const ROUTED_PTY_INPUT_MAX_CHARS = 16 * 1024
/**
 * The most one paste into a terminal may carry, in bytes: what a device's input budget holds at once. A longer one is
 * refused whole, before any of it is sent, instead of being cut where the budget runs out.
 */
export const ROUTED_PTY_PASTE_MAX_BYTES = 512 * 1024
/** The terminal sizes a call may ask for (the same bounds a window's `pty.resize` has). */
export const ROUTED_PTY_MAX_COLS = 512
export const ROUTED_PTY_MAX_ROWS = 256

/** Newest part of a transcript a snapshot carries, and the most a page of older messages carries. */
export const ROUTED_SNAPSHOT_MESSAGE_BYTES = 16 * 1024 * 1024
/**
 * Most messages another computer's snapshot of a thread carries (within `ROUTED_SNAPSHOT_MESSAGE_BYTES`). The owner
 * reads only these, never the older ones; the viewer loads those with `thread.messages` as it scrolls back.
 */
export const ROUTED_SNAPSHOT_MESSAGES_MAX = 200
export const ROUTED_MESSAGES_PAGE_BYTES = 8 * 1024 * 1024
/**
 * Newest part of a transcript a phone's snapshot carries: small, so a thread opens fast even over a hosted relay.
 * `earlier` counts the older messages left on the computer; the phone loads them with `thread.messages` as it
 * scrolls back.
 */
export const PHONE_SNAPSHOT_MESSAGE_BYTES = 256 * 1024
/** Most messages a phone's snapshot of a thread carries (within `PHONE_SNAPSHOT_MESSAGE_BYTES`). */
export const PHONE_SNAPSHOT_MESSAGES_MAX = 40
/**
 * Most a phone's page of older messages (`thread.messages`) carries, images included; the newest message before the
 * cursor always comes, whatever its size. A page larger than one RPC reply comes as a paged reply (`reply.page`).
 */
export const PHONE_MESSAGES_PAGE_BYTES = 512 * 1024

/**
 * A reply too large for one RPC reply. The owner keeps the whole `RoutedReply` for a minute; the
 * caller fetches `pages` pieces with `routed.page` and checks the hash.
 */
export interface RoutedPaged {
  id: string
  /** Bytes of the whole reply, as JSON. */
  bytes: number
  pages: number
  /** Hex SHA-256 of the whole reply. */
  sha256: string
}
export type RoutedPagedReply = { ok: true; paged: RoutedPaged }
/** Whether an answer says where its pages are: the phone API's, which has no `ok`, or a routed one. */
export const isPagedAnswer = (value: unknown): value is { paged: RoutedPaged } => {
  const paged = (value as { paged?: Partial<RoutedPaged> } | null | undefined)?.paged
  return (
    typeof paged?.id === 'string' &&
    Number.isSafeInteger(paged.bytes) &&
    Number.isSafeInteger(paged.pages) &&
    typeof paged.sha256 === 'string'
  )
}
export const isRoutedPagedReply = (value: unknown): value is RoutedPagedReply =>
  isPagedAnswer(value) && (value as { ok?: unknown }).ok === true

/**
 * A paged reply read whole on the bulk lane: `mousse.blob` with `{ t: 'reply', id }` (the paged reply's `id`) answers
 * `{ t: 'blob', bytes }`, the reply's bytes in `bytes` messages, then `{ t: 'done' }`, as a blob read does. One stream
 * instead of one `routed.page` call per 45 KiB; the caller checks the length and hash as it does for pages. A computer
 * that serves it says `replyBlob: ROUTED_REPLY_BLOB_VERSION` in `net.info`; an older one is read in pages.
 */
export const ROUTED_REPLY_BLOB_VERSION = 1
/**
 * Whole reads of held replies one caller has under way at once. A read keeps its bytes until it ends, even once they
 * are let go; one more is refused busy and read in pages. As many as the large reads, so none of those is.
 */
export const ROUTED_REPLY_READS_PER_CALLER = ROUTED_LARGE_READS_PER_CALLER

/** What `routed.page` answers: one page of a paged reply. */
export interface RoutedPage {
  index: number
  /** The page's bytes, base64. */
  data: string
}

/** A durable routed result larger than this is kept in the ledger as its hash only (a retry is "may have happened"). */
export const ROUTED_LEDGER_RESULT_MAX_BYTES = 16 * 1024

/**
 * The lists a local handler returns beside the thing it changed (`threads`, `all`, `projects`) are
 * the owner's own complete lists. A routed write drops them: the caller merges the owner's rows into
 * its lists itself, and the ledger keeps small results.
 */
export const ROUTED_LOCAL_LIST_FIELDS = ['threads', 'all', 'projects', 'jobs'] as const
/**
 * A queue write returns the whole queue beside the item it changed (with any image data). The caller
 * gets the queue from `queue.updated` or `queue.list`, so a routed `queue.*` write drops it too.
 */
export const ROUTED_QUEUE_LIST_FIELD = 'items'

/** The Net method a routed row is registered as. */
export const routedNetMethod = (method: string): string => `routed.${method}`
export const isRoutedNetMethod = (name: string): boolean => name.startsWith('routed.')
export const routedMethodOf = (name: string): string | undefined =>
  isRoutedNetMethod(name) ? name.slice('routed.'.length) : undefined

/** The keys a row has at `version`; a caller sends no key its owner's version does not know. */
export function routedKeysAt(rowOf: RoutedRow, version: number): string[] {
  return rowOf.keys.filter((key) => (rowOf.since?.[key] ?? 1) <= version)
}

/**
 * The Net methods that carry the routed API itself rather than one protocol method: they
 * fetch a page of a large reply, and stage a large value. Each is registered as
 * `routed.<name>` with the same checks as a row, and advertised in `net.info` beside the rows.
 */
export interface RoutedTransportRow {
  capability: Extract<NodeCapability, 'read' | 'chat' | 'write'>
  version: number
  keys: readonly string[]
  required: readonly string[]
  /** The fields of the call and its result that carry references (`refDeclarations.ts`). */
  refs: MethodRefs
}
/**
 * A page of a reply, and a value sent ahead of a call: the bytes of a reply or a call whose own row declares its
 * references, read with that row's declaration once whole.
 */
const CARRIES_A_ROW: MethodRefs = 'none'
export const ROUTED_TRANSPORT_METHODS: Readonly<Record<string, RoutedTransportRow>> = Object.freeze(
  {
    page: { capability: 'read', version: 1, keys: ['id', 'index'], required: ['id', 'index'], refs: CARRIES_A_ROW },
    /**
     * Starts or resumes a value sent a part at a time: names its size and digest (`blob`) and is answered with the id
     * the value has and how many of its bytes the owner already holds in order (`received`). The owner keeps what it
     * received across a restart, so the same value sent again, by this run of the caller or a later one, goes on from
     * there.
     */
    'stage.open': { capability: 'chat', version: 1, keys: ['size', 'blob'], required: ['size', 'blob'], refs: CARRIES_A_ROW },
    /**
     * Takes a part of a value. A part opened with `stage.open` names the id (`stage`); parts may arrive out of order up
     * to `ROUTED_STAGE_WINDOW_PARTS` ahead, and each answer says how many bytes the owner holds in order.
     * The value can be named in `stagedValues` once its last byte is in.
     */
    'stage.part': {
      capability: 'chat',
      version: 2,
      keys: ['offset', 'dataB64', 'stage'],
      required: ['offset', 'dataB64', 'stage'],
      refs: CARRIES_A_ROW
    },
    /**
     * Starts or resumes a send: a message's large values, named by one id (`send`, `snd_…`) the caller keeps for every
     * attempt of the same request, the method of the call that will name them, and each value's size and digest in
     * order (`items`). The owner checks the whole send against its limits and holds room for it, and answers its state
     * (`receiving`, `complete`, or `accepted` once that call went through) and, for each value, the id the call names in
     * `stagedValues` and how many bytes it holds (`received`). The bytes go on the bulk lane (`stage.put` on
     * `mousse.put`) from what it holds. The same id with other content is refused (`send_changed`).
     */
    'send.open': { capability: 'chat', version: 1, keys: ['send', 'method', 'items'], required: ['send', 'method', 'items'], refs: CARRIES_A_ROW }
  }
)

/**
 * The declaration of a method registered beside the routed rows (a domain method): its routed row's when it is one, so
 * the two never disagree, else `refs`.
 */
export function routedRefsOr(method: string, refs: MethodRefs): MethodRefs {
  return Object.hasOwn(ROUTED_METHODS, method) ? ROUTED_METHODS[method].refs : refs
}

/** `{ [method]: version }`, as `net.info` advertises it. */
export function routedVersions(): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [method, definition] of Object.entries(ROUTED_METHODS))
    out[method] = definition.version
  for (const [method, definition] of Object.entries(ROUTED_TRANSPORT_METHODS))
    out[method] = definition.version
  return out
}

export interface RoutedLocalRule {
  /** Exact method names. */
  methods?: readonly string[]
  /** Every method that starts with one of these. */
  prefixes?: readonly string[]
  /** Why the method stays on the computer it is called on. */
  reason: string
}

/**
 * Protocol and domain methods that never route. Each one says why, so a new method has to be
 * classified deliberately: either a row above, or a rule here.
 */
export const ROUTED_LOCAL_METHODS: readonly RoutedLocalRule[] = [
  {
    methods: ['git.heads'],
    reason: 'The sidebar batches IDs owned by its local profile. Remote workspaces are looked up individually on their owners.'
  },
  {
    methods: [
      'health',
      'capabilities',
      'events.subscribe',
      'daemon.shutdown',
      'gui.devtoolsPoll',
      'gui.devtoolsRespond'
    ],
    reason: 'They describe or control the daemon a window is connected to, not a thread.'
  },
  {
    methods: ['files.follow'],
    reason: 'A window tells its own daemon which local folders it shows. A thread of another computer brings its changes on its stream.'
  },
  {
    methods: ['thread.keepFile'],
    reason: 'A window names a file on its own computer by its path. A message to a thread of another computer carries its files\' bytes instead, and no other device may name a path here.'
  },
  {
    methods: ['threads.focus'],
    reason:
      'A window asks its own daemon to keep a thread of another computer in view; the router answers it.'
  },
  {
    methods: ['computers.threadFiles'],
    reason:
      'A window asks its own computer what a message to a thread of another computer may carry as files; the router answers it from that computer\'s versions.'
  },
  {
    methods: ['pty.detach'],
    reason:
      'A window stops this computer reading a terminal it found on another computer; the router closes the stream and the terminal keeps running there.'
  },
  {
    methods: ['threads.reorder', 'projects.reorder'],
    reason: 'Sidebar order is an overlay each computer keeps for itself.'
  },
  {
    methods: ['projects.identity'],
    reason: 'Repository identity is about a local folder; other computers match projects through projects.match.'
  },
  {
    methods: ['appearance.wallpaperImport', 'appearance.wallpaperImportBytes', 'appearance.wallpaperRead', 'appearance.wallpaperSaveCopy'],
    reason: 'A theme wallpaper is an image kept in the profile of the computer itself; a window of another computer shows the theme without it.'
  },
  {
    methods: ['files.root'],
    reason:
      'It is the Files panel of a window on the computer itself: a routed call names the thread and gets the daemon search, listing and save held inside the thread’s folder instead.'
  },
  {
    methods: ['files.drives'],
    reason: 'The drives of a computer are browsed from a window on that computer only; another computer sees the thread’s folder.'
  },
  {
    methods: [
      'runs.effects',
      'runs.credentials',
      'runs.transfers',
      'stats.recordManualEdits'
    ],
    reason: 'Diagnostics that no window calls for a thread.'
  },
  {
    methods: ['pullRequests.guide', 'pullRequests.cancelGuide'],
    reason: 'A guide is written with the model of the computer whose window asked, and kept in that window.'
  },
  {
    methods: ['repository.list'],
    reason: 'A window of another computer shows the pull requests its threads link, and says which computer has the whole lists (#4376).'
  },
  {
    methods: ['github.createRepository', 'github.cloneRepository'],
    reason:
      'They use the computer’s own GitHub sign-in or take a raw folder path; they are not thread features.'
  },
  {
    methods: ['sourceControl.signOut'],
    reason: 'Signing a computer out of GitHub is done from Settings → Source control on that computer.'
  },
  {
    methods: ['skills.refresh', 'skills.openFolderIntent'],
    reason: 'They rescan or open folders on the computer they run on.'
  },
  {
    methods: ['workflowRuns.start', 'workflowRuns.reconcile'],
    reason:
      'A workflow starts from a /workflow command in a routed send, and reconciling an uncertain effect is decided on the computer that ran it.'
  },
  {
    prefixes: ['settings.', 'stats.', 'storage.', 'scheduled.', 'mcp.', 'webTools.'],
    reason: 'Settings and services of the computer, not thread features.'
  },
  {
    methods: ['refs.threadLink', 'refs.openThread'],
    reason: 'A reference is turned into a link, or into the id a window opens, by the computer the window runs on.'
  },
  {
    methods: ['ownerAddress.set', 'ownerAddress.shown'],
    reason: 'What bots call the owner is set at a window of the computer that holds the profile (Settings, Set up Mousse, New bot), never from another computer.'
  },
  {
    prefixes: ['extensions.'],
    reason: 'A package file and an extension’s side panels belong to a window of the computer itself; the rest of the Extensions page is routed.'
  },
  {
    prefixes: ['voiceLearning.'],
    reason: 'What Voice Learning reads and learned stays on the computer that did it; a phone changes its switch and model with speech.setLearning.'
  },
  {
    prefixes: ['computerUse.'],
    reason: 'Cua Driver is found and installed on the computer itself; only a person at a window of that computer installs software.'
  },
  {
    methods: ['secrets.list', 'secrets.delete', 'secrets.keepPasted'],
    reason: 'Saved secrets are listed and removed on the computer that keeps them; other computers only send one there (secrets.share, secrets.requests.answer).'
  },
  {
    methods: ['bugReports.draft','bugReports.file', 'bugReports.list', 'bugReports.revoke', 'bugReports.pending', 'bugReports.answer'],
    reason: 'A bug report is drafted, filed and kept on the computer whose window shows it, with that computer’s logs and GitHub login.'
  },
  {
    methods: ['automations.keys.list', 'automations.keys.set'],
    reason: 'The saved keys stay on the computer that runs the automation, and are typed into a window there.'
  },
  {
    methods: ['automations.drafts.turnOn', 'automations.drafts.discard', 'automations.drafts.answered', 'automations.drafts.setWho'],
    reason: 'Drafts belong to the computer whose agent or bot wrote them; Turn on happens there.'
  },
  {
    methods: ['providers.instances.vendorSettings', 'providers.instances.setVendorSetting', 'providers.instances.move'],
    reason:
      "A provider's own settings file is read and changed from a window of its computer only, and so is moving an entry, which can copy a saved key."
  },
  {
    prefixes: ['providers.'],
    reason:
      'Usage, limits and speech belong to the computer that holds the sign-ins; Settings → Providers of another computer uses the providers.instances rows.'
  },
  {
    prefixes: ['updates.rollout.'],
    reason: 'Update everywhere is started and followed on the computer whose window shows it; that computer updates the others itself.'
  },
  {
    prefixes: ['net.', 'netEngine.', 'bridge.', 'profiles.', 'speech.host.', 'speech.remote.'],
    reason: 'Networking, devices, profiles and speech relay are managed on each computer itself.'
  },
  {
    prefixes: ['meetings.'],
    reason: 'A meeting record and its transcript belong to the window on the computer that recorded them.'
  },
  {
    prefixes: ['browser.', 'integrations.'],
    reason: 'They need the window of the computer that hosts them.'
  },
  {
    prefixes: ['bots.'],
    reason: 'Bots are their own Net feature with their own routing.'
  },
  {
    methods: ['groups.list', 'groups.info', 'groups.channels.info', 'groups.send', ...GROUP_MESSAGE_METHODS],
    reason:
      'Group channels are read, written and changed through the profile’s own Groups client on the computer itself; only a local window may call them.'
  },
  {
    methods: ['groups.hosted.state', 'groups.hosted.prepare', 'groups.hosted.create', 'groups.hosted.status', 'groups.hosted.cancel', 'groups.hosted.sync'],
    reason:
      'A Group hosted by Mousse Plus is created with the profile’s own Plus sign-in on the computer itself; only a local window may call them.'
  },
  {
    methods: [
      'groups.invite',
      'groups.pending.list',
      'groups.pending.decide',
      'groups.commands.status',
      'groups.channels.create',
      'groups.channels.update',
      'groups.permissions',
      'groups.join.preview',
      'groups.join',
      'groups.join.status',
      'groups.join.cancel'
    ],
    reason:
      'Group invites, join requests, channel and permission edits, and joins go through the profile’s own Groups client on the computer itself; only a local connection may call them.'
  },
  {
    methods: ['groups.capabilities', ...GROUP_PERMISSION_METHODS],
    reason: 'A local window asks what the profile’s own Groups client on its computer offers; only a local connection may call it.'
  },
  {
    methods: ['groups.cached'],
    reason: 'Kept Group messages stay on the computer that read them; only a local window may read them.'
  },
  {
    methods: ['groups.unsent.save', 'groups.unsent.list', 'groups.unsent.send', 'groups.unsent.mark', 'groups.unsent.remove'],
    reason: 'A Group message that is not sent yet waits on the computer it was written on, for its owner; only a local window may save, read, send or remove it.'
  },
  {
    methods: ['groups.changes.make', 'groups.changes.list', 'groups.changes.drop'],
    reason: 'An edit or a removal of a Group message waits on the computer it was made on, for its owner; only a local window may make, read or drop it.'
  },
  {
    methods: ['groups.files.offered', 'groups.files.stage', 'groups.files.write', 'groups.files.unstage', 'groups.files.upload', 'groups.files.read'],
    reason: 'Files of a Group message are sealed on the computer it is written on and read with that computer’s own access; only a local window may add, send or read them.'
  },
  {
    methods: ['groups.pictures.read', 'groups.pictures.main', 'groups.pictures.choose'],
    reason: 'Pictures of the people in a Group stay on the computer that read them, and its own person changes theirs; only a local window may do either.'
  },
  {
    methods: ['groups.away'],
    reason: 'A local window says whether anyone can see it, which is about its own connection only.'
  },
  {
    methods: ['groups.watch', 'groups.unwatch'],
    reason: 'Live Group updates are sent on the connection of a local window only; a window of another computer is never subscribed.'
  },
  {
    methods: [
      'groups.responders.list',
      'groups.responders.save',
      'groups.responders.pause',
      'groups.responders.computers',
      'groups.responders.choices',
      'groups.responders.find',
      'groups.bots.remove',
      'groups.bots.pending'
    ],
    reason:
      'Group bots are set up and removed through the profile’s own Groups client on the computer itself; only a local connection may call them.'
  },
  {
    methods: ['groups.access.list', 'groups.access.revoke'],
    reason: 'What a bot reads in other channels is read by the computer that runs it, as its owner approved there; only a local window may see or end it.'
  },
  {
    methods: ['groups.rollups.create', 'groups.rollups.schedules', 'groups.rollups.schedule'],
    reason: 'A summary of a Group channel is made, and posted on a schedule, by the computer that reads the channel for its own person; only a local window may ask for it.'
  },
  {
    methods: ['groups.creator.read', 'groups.creator.end'],
    reason: 'Which bot made a Group for its owner is kept on the computer that runs the bot; only a local window may see or end it.'
  },
  {
    methods: ['groups.setup.list', 'groups.setup.approve', 'groups.setup.end'],
    reason: 'A Group setup that a bot proposed is agreed to on the computer that runs the bot and makes the changes as its person; only a local window may see or answer it.'
  },
  {
    methods: ['groups.schedules.list', 'groups.schedules.save', 'groups.schedules.pause', 'groups.schedules.remove'],
    reason: 'A schedule posts in a Group channel as the person at this computer, through its own Groups client; only a local window may see or change it.'
  },
  {
    methods: ['groups.handoffs.read', 'groups.handoffs.answer', 'groups.handoffs.remove'],
    reason: 'Work that bots of this computer give to other channels is kept on it, and a yes to it is its owner\'s; only a local window may see it, answer it or take it away.'
  },
  {
    methods: ['groups.channelTools.list', 'groups.channelTools.save'],
    reason: "The owner's own MCP tools that a bot may use in a Group are chosen in a local window of the computer that runs the bot."
  },
  {
    methods: ['quickActions.get', 'quickActions.change'],
    reason: "A window reads and changes its own computer's quick actions; another computer reads them with quickActions.list."
  },
  {
    prefixes: ['agentDefinitions.', 'workflows.'],
    methods: [
      'skills.archive',
      'skills.create',
      'skills.editor',
      'skills.enable',
      'skills.exportPackage',
      'skills.importPackage',
      'skills.update'
    ],
    reason: 'Definitions and skills are edited on the computer that holds them.'
  }
]

export type RoutedClassification =
  { kind: 'routed'; row: RoutedRow } | { kind: 'local'; reason: string }

/**
 * Every method is either a row (a row wins over a prefix rule) or matches a local rule; anything
 * else is a gap that the table test reports.
 */
export function classifyRoutedMethod(method: string): RoutedClassification | undefined {
  const found = ROUTED_METHODS[method]
  if (found) return { kind: 'routed', row: found }
  for (const rule of ROUTED_LOCAL_METHODS)
    if (
      rule.methods?.includes(method) ||
      rule.prefixes?.some((prefix) => method.startsWith(prefix))
    )
      return { kind: 'local', reason: rule.reason }
  return undefined
}

/**
 * The method a view stream of a thread's browser is opened under (a `mousse.rpc` stream whose first message is a
 * `browser.watch`): it names the stream's class (bulk, behind the thread's chat, calls and terminals), never a call.
 */
export const THREAD_VIEW_STREAM_METHOD = 'routed.browser.view.stream'
