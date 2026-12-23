/**
 * Which fields of a method or an event carry references to threads, projects, bots or jobs.
 *
 * Every routed row (`routed.ts`) and every event that crosses to another computer declares its reference fields here
 * or on its row, and the types require it: a row or an event without a declaration does not compile. The router
 * (`routedIds.ts`) and the bot router (`botIds.ts`) read only these declarations, so a field that is not declared
 * comes through as the sender wrote it.
 *
 * Two kinds of declaration:
 * - Paths: a place in a value (`thread.id`, `projects[].id`, `taskNames{}`), with the kind of reference found there.
 * - A key rule (`keys`): fields found by their name wherever they are in a value. `'routed'` is the rule of threads
 *   and projects (`ROUTED_KEY_RULE`), `'bot'` the rule of a bot's results and chat (`BOT_KEY_RULE`). A declaration
 *   that relies on a rule names it; `'none'` means the value carries no reference at all.
 */
import type { BOT_STREAM_DELTA_TYPES, BOT_STREAM_EVENT_TYPES, BRIDGE_ROUTED_EVENT_TYPES, BRIDGE_THREAD_EVENT_TYPES } from '../net/envelope'

/**
 * A place in a value: dot-separated keys, `[]` after a key for every item of an array, and `{}` after the last key
 * when the keys of that map are the ids. The value found there is a reference, not a field named like one.
 */
export type RefPath = string

/** The key rules a declaration can rely on (`ROUTED_KEY_RULE`, `BOT_KEY_RULE`). */
export type RefKeyRule = 'routed' | 'bot'

/** Where a value holds references, by kind. */
export interface RefPaths {
  /** Paths whose value is a thread id of the computer that sent it. */
  threads?: readonly RefPath[]
  /** Paths whose value is a project id of the computer that sent it. */
  projects?: readonly RefPath[]
  /** Paths whose value is a bot id. */
  bots?: readonly RefPath[]
  /** Paths whose value is a scheduled job (automation) id. */
  jobs?: readonly RefPath[]
  /** Paths whose value may name any computer, so it is never read as the sender's (`startedFrom`). */
  pointers?: readonly RefPath[]
  /**
   * Paths whose value names a further computer and perhaps a thread there, both by the sender's private name for that
   * computer (`Thread.runsOn`, a subagent row's `computer`): renamed by its public id (`computerHere`).
   */
  computers?: readonly RefPath[]
  /** Paths whose value is text with references and thread links in it. */
  text?: readonly RefPath[]
  /**
   * The value is, or holds, a thread's transcript: the thread links in the text of its messages, its queue and a steer
   * are references too (`ROUTED_KEY_RULE.transcript`).
   */
  transcript?: true
}

/** The reference fields of a method: the one that picks the computer, and those of its params and its result. */
export interface MethodRefFields {
  keys?: RefKeyRule
  /** The param that picks the computer the call runs on; a list when it is one of several (a thread or a project). */
  target?: RefPath | readonly RefPath[]
  params?: RefPaths
  result?: RefPaths
}
export type MethodRefs = 'none' | MethodRefFields

/** The reference fields of an event. */
export interface EventRefFields extends RefPaths {
  keys?: RefKeyRule
  /** Where the key rule starts: the value at this path. Absent: the whole event. */
  at?: RefPath
}
export type EventRefs = 'none' | EventRefFields

// ------------------------------------------------------------------------------------------------ key rules

/**
 * The rule of threads and projects (`keys: 'routed'`): the fields below, found by name at any depth.
 *
 * - `threads` / `projects`: a field with one of these names holds an id of one.
 * - `objects`: an object (or each object of an array) under one of these keys is a thread or a project; its `id` is.
 * - `reference`: an object under this key whose `id` is `thread:<id>` or `project:<id>`.
 * - `pointers`: `startedFrom` names a project of the computer it gives (`node`); an agent's `from` (`AgentOrigin`)
 *   names its computer's thread and run. Neither is read as the sender's.
 * - `text`: text whose `[Mousse references]` and `Thread ID:` lines are references; in a transcript a message's `text`
 *   is too, and its thread links and bot tags, except under `transcriptSkips` (what a tool read or wrote).
 * - `params`: in a call, a field whose name matches `idKey` holds an id or ids; one that matches `localKey` names a
 *   thread or project, so a plain id there is one of the caller's computer. `plain` fields are text and never read.
 */
export const ROUTED_KEY_RULE = Object.freeze({
  threads: Object.freeze([
    'threadId',
    'parentThreadId',
    'rootThreadId',
    'childThreadId',
    'originThreadId',
    'sourceThreadId',
    'forkThreadId',
    'forkedFromThreadId',
    'ownerThreadId',
    'workspaceThreadId',
    'createdByThreadId',
    'liveThreadId',
    'mousseThreadId',
    // A lifecycle record calls the thread that owns a resource its owner task.
    'ownerTaskId'
  ]) as readonly string[],
  projects: Object.freeze(['projectId', 'createdByProjectId']) as readonly string[],
  objects: Object.freeze({ thread: 'thread', threads: 'thread', project: 'project', projects: 'project' }) as Readonly<
    Record<string, 'thread' | 'project'>
  >,
  reference: 'reference',
  pointers: Object.freeze({ startedFrom: 'startedFrom', agentFrom: 'from' }),
  text: 'content',
  transcriptText: 'text',
  transcriptSkips: Object.freeze(['toolCall', 'activity']) as readonly string[],
  params: Object.freeze({
    threads: Object.freeze(['threadId', 'originThreadId', 'sourceThreadId', 'forkThreadId']) as readonly string[],
    projects: Object.freeze(['projectId']) as readonly string[],
    idKey: /Ids?$/,
    localKey: /(Thread|Project)Ids?$|^(threadIds?|projectIds?)$/,
    plain: Object.freeze([
      'content',
      'text',
      'message',
      'title',
      'name',
      'query',
      'summary',
      'reason',
      'comment',
      'description',
      'body',
      'data',
      'answers',
      'state',
      'draftInput',
      'feedback'
    ]) as readonly string[]
  })
})

/**
 * The rule of a bot's results and chat records (`keys: 'bot'`), found by name at any depth.
 *
 * - `bots`: a field that holds the bot's id; `objects`: an object under one of these keys is a bot, its `id` is.
 * - `threads`: a field that holds a thread of the bot's computer.
 * - `pointer`: a thread beside this key (`BotLaunchedThread.computerKey`) runs on a further computer, named by it.
 * - `text`: a message the bot wrote has its thread links in this field (`plainFrom` marks where its plain text starts).
 * - `plain`: text, never read for ids.
 */
export const BOT_KEY_RULE = Object.freeze({
  bots: Object.freeze(['botId']) as readonly string[],
  objects: Object.freeze(['bot', 'summary']) as readonly string[],
  threads: Object.freeze(['threadId', 'homeThreadId']) as readonly string[],
  pointer: 'computerKey',
  text: 'text',
  plain: Object.freeze(['text', 'name', 'description', 'stateText', 'title', 'prompt', 'label']) as readonly string[]
})

// ------------------------------------------------------------------------------------------------ declarations

/** The rule of a bot's results alone (`BOT_KEY_RULE`): every bot method's result. */
export const BOT_KEYS: MethodRefFields = Object.freeze<MethodRefFields>({ keys: 'bot' })

/**
 * The events a window hears of a bot of another computer while it shows its chat (`attachedBots.ts`), and the same events
 * of this computer's bots. In a chat a window shows, `bots` paths name that bot, so they are its id as this computer
 * names it; `text` holds the bot's words, whose thread links
 * name its computer's threads; the bot rule reads what is at `at`.
 */
export const BOT_EVENT_REFS = Object.freeze({
  'bots.message': { bots: ['botId'], keys: 'bot', at: 'message' },
  // The bot's row, or (`reread`) only that its chat should be read again; or that the chat grant of a bot of another
  // computer opened or ended (`grant`, that bot's qualified id).
  'bots.changed': { bots: ['botId', 'bot.id', 'grant'], keys: 'bot', at: 'bot' },
  'bots.activity': { bots: ['botId'] },
  'bots.reply': { bots: ['botId'], text: ['text'] },
  'bots.usage': { bots: ['botId'] }
} satisfies Record<string, EventRefs>)
export type BotEventType = keyof typeof BOT_EVENT_REFS

/** The rule of threads and projects alone. */
export const KEYS: MethodRefFields & EventRefFields = Object.freeze<MethodRefFields & EventRefFields>({ keys: 'routed' })

/** A call that names one scheduled job, by `id` or by `jobId`. */
export const JOB_BY_ID: MethodRefFields = Object.freeze<MethodRefFields>({ keys: 'routed', params: { jobs: ['id'] } })
export const JOB_BY_JOB_ID: MethodRefFields = Object.freeze<MethodRefFields>({ keys: 'routed', params: { jobs: ['jobId'] } })

/**
 * What a scheduled job (`ScheduledJob`) at each of `at` names besides the threads and projects the key rule finds: its id
 * and its draft's, its bot (`bot`, `heldTo`, a draft's `botId` and `who`), and the hidden thread of a draft's manager.
 */
export function jobPaths(...at: string[]): Pick<RefPaths, 'jobs' | 'bots' | 'threads' | 'pointers'> {
  return {
    jobs: at.flatMap((job) => [`${job}.id`, `${job}.draft.draftId`]),
    bots: at.flatMap((job) => [`${job}.bot.botId`, `${job}.heldTo.botId`, `${job}.draft.botId`, `${job}.draft.who.botId`]),
    threads: at.map((job) => `${job}.draft.managerThreadId`),
    // The thread that made it (`createdBy`, with its computer), and as an agent's schedule tools name it (`createdByThread`).
    pointers: at.flatMap((job) => [`${job}.createdBy`, `${job}.createdByThread`])
  }
}
/** A result with the job a call acted on (`job`) and every job (`jobs`). */
export const JOB_RESULTS: RefPaths = Object.freeze(jobPaths('job', 'jobs[]'))
/**
 * The same, as a routed row declares it today: without a draft's manager thread, which the router would qualify from
 * this declaration (it reads a result's `threads` paths). Declaring it on the rows is left to the slice that changes what
 * the router reads.
 */
const ROUTED_JOB_RESULTS: RefPaths = Object.freeze({ jobs: JOB_RESULTS.jobs, bots: JOB_RESULTS.bots, pointers: JOB_RESULTS.pointers })
/** A call that names one scheduled job by `id`, and answers with it and every job. */
export const JOB_BY_ID_WITH_JOBS: MethodRefFields = Object.freeze<MethodRefFields>({ ...JOB_BY_ID, result: JOB_RESULTS })
/** A routed row that names one scheduled job by `id`, and answers with it and every job (`ROUTED_JOB_RESULTS`). */
export const ROUTED_JOB_BY_ID_WITH_JOBS: MethodRefFields = Object.freeze<MethodRefFields>({ ...JOB_BY_ID, result: ROUTED_JOB_RESULTS })
/** A routed row that answers with jobs (`job`, `jobs`) and names none by id (`ROUTED_JOB_RESULTS`). */
export const ROUTED_WITH_JOBS: MethodRefFields = Object.freeze<MethodRefFields>({ keys: 'routed', result: ROUTED_JOB_RESULTS })
/** The scheduler's status: the jobs running now (`ScheduledJobService.getStatus`). */
export const SCHEDULER_STATUS: RefPaths = Object.freeze({ jobs: ['status.activeJobId', 'status.activeJobIds[]'] })

/**
 * What a thread row (`Thread`) at `at` names besides its id: the scheduled job whose run it is, the bot that started it,
 * and the computer (`runsOn`) and bot (`startedByBot`) of another computer it may name.
 */
function threadRow(at: string): Pick<RefPaths, 'jobs' | 'bots' | 'pointers' | 'computers'> {
  return {
    jobs: [`${at}.scheduledJobId`],
    bots: [`${at}.startedByBot.botId`, `${at}.answeredAs.botId`],
    pointers: [`${at}.startedByBot`, `${at}.startedFrom.agent.thread`],
    computers: [`${at}.runsOn`]
  }
}
/** A list of thread rows (`threads[]`): each row's job, bots and pointers (`threadRow`). */
export const THREAD_ROWS: MethodRefFields = Object.freeze<MethodRefFields>({ keys: 'routed', result: threadRow('threads[]') })

/** A result that is (or carries) a thread and its project. */
export const THREAD_AND_PROJECT: MethodRefFields = Object.freeze<MethodRefFields>({
  keys: 'routed',
  result: { threads: ['thread.id'], projects: ['project.id', 'projects[].id'], ...threadRow('thread') }
})

/** A result that is (or holds) a thread's transcript. */
export const TRANSCRIPT: MethodRefFields = Object.freeze<MethodRefFields>({ keys: 'routed', result: { transcript: true } })

/**
 * Results that are not a routed row's: the snapshot of the private lists stream, and the details of a refusal. A
 * routed row's result is declared on its row (`RoutedRow.refs`).
 */
export const ROUTED_OTHER_RESULT_REFS = Object.freeze({
  // Another computer's projects, threads, statuses and marks.
  'lists.snapshot': { keys: 'routed', result: { threads: ['threads[].id', 'status{}', 'marks{}'], projects: ['projects[].id'], computers: ['threads[].runsOn'] } },
  error: KEYS
} satisfies Record<string, MethodRefs>)

/**
 * The events a thread's stream, a computer's private stream or a bot's stream carries, and those a window here is
 * given for them (`attachedThreads.ts`, `mergedLists.ts`).
 */
const STREAM_EVENTS = [
  'questions.updated',
  'questions.pending',
  'questions.cleared',
  'secrets.requests.changed',
  'subagents.updated',
  'agents.updated',
  'tasks.updated',
  'pullRequests.updated',
  'actions.updated',
  'workspace.updated',
  'files.changed',
  'thread.title-generation-failed',
  'thread.backgroundWork',
  'threads.updated',
  'threads.row',
  'projects.updated'
] as const
export type RoutedEventType =
  | (typeof BRIDGE_THREAD_EVENT_TYPES)[number]
  | (typeof BRIDGE_ROUTED_EVENT_TYPES)[number]
  | (typeof BOT_STREAM_EVENT_TYPES)[number]
  | (typeof BOT_STREAM_DELTA_TYPES)[number]
  | (typeof STREAM_EVENTS)[number]

/**
 * Events whose references are not rewritten by the router (`qualifyRoutedEvent`): a Git action's progress and a
 * terminal's output and end name only their own ids, a bot's stream records are read by the bot rule (`botIds.ts`),
 * and a thread's secret cards are given to a window with an id the router named already. Their declarations say what
 * they carry; `qualifyRoutedEvent` does not take them, so none is ever qualified by a rule it was not declared with.
 */
export const EVENTS_READ_ELSEWHERE = [
  'git.operation',
  'pty.data',
  'pty.exit',
  'bots.message',
  'bots.changed',
  'bots.activity',
  'bots.reply',
  'secrets.requests.changed'
] as const satisfies readonly RoutedEventType[]
/** The events the router qualifies: each is read by the thread-and-project key rule (`keys: 'routed'`). */
export type QualifiedEventType = Exclude<RoutedEventType, (typeof EVENTS_READ_ELSEWHERE)[number]>

/** The reference fields of every event that crosses computers. */
export const ROUTED_EVENT_REFS = Object.freeze({
  'thread.message': { keys: 'routed', transcript: true },
  'thread.message-updated': { keys: 'routed', transcript: true },
  'thread.messages': { keys: 'routed', transcript: true },
  'queue.updated': { keys: 'routed', transcript: true },
  'turn.steered': { keys: 'routed', transcript: true },
  'turn.started': KEYS,
  'turn.completed': KEYS,
  'turn.interrupted': KEYS,
  'turn.aborted': KEYS,
  'turn.state': KEYS,
  'connection.failed': KEYS,
  'thread.metadata': { keys: 'routed', threads: ['thread.id'], ...threadRow('thread') },
  // A Git action's progress, and a terminal's output and end: by the action's or the terminal's own id.
  'git.operation': 'none',
  'pty.data': 'none',
  'pty.exit': 'none',
  'bots.message': BOT_EVENT_REFS['bots.message'],
  'bots.changed': BOT_EVENT_REFS['bots.changed'],
  'bots.activity': BOT_EVENT_REFS['bots.activity'],
  'bots.reply': BOT_EVENT_REFS['bots.reply'],
  // Read from the stream as `questions.pending` and `questions.cleared`.
  'questions.updated': KEYS,
  'questions.pending': KEYS,
  'questions.cleared': KEYS,
  // Given to a window with the thread's qualified id; nothing else travels.
  'secrets.requests.changed': { threads: ['threadId'] },
  'subagents.updated': KEYS,
  'agents.updated': KEYS,
  'tasks.updated': KEYS,
  'pullRequests.updated': KEYS,
  'actions.updated': KEYS,
  'workspace.updated': KEYS,
  'files.changed': KEYS,
  'thread.title-generation-failed': KEYS,
  'thread.backgroundWork': KEYS,
  'threads.updated': { keys: 'routed', threads: ['threads[].id'], ...threadRow('threads[]') },
  'threads.row': { keys: 'routed', threads: ['thread.id', 'removed'], ...threadRow('thread') },
  'projects.updated': { keys: 'routed', projects: ['projects[].id'] }
} satisfies Record<RoutedEventType, EventRefs>)

/** The params that pick the computer of a routed row's call, by what the row acts on. */
export function routedTargetRef(
  target: 'thread' | 'folder' | 'project' | 'computer' | 'bot',
  threadIds: readonly string[] | undefined
): MethodRefFields['target'] {
  switch (target) {
    case 'thread':
      return threadIds?.[0] ?? 'threadId'
    case 'folder':
      return ['threadId', 'projectId']
    case 'project':
      return 'projectId'
    case 'bot':
      return 'botId'
    case 'computer':
      return undefined
  }
}

// ------------------------------------------------------------------------------------------------ automations

/** A routed row's job paths at `at`, without a draft's manager thread (`ROUTED_JOB_RESULTS`). */
function routedJobPaths(...at: string[]): RefPaths {
  const { jobs, bots, pointers } = jobPaths(...at)
  return { jobs, bots, pointers }
}

/**
 * The Automations list (`AutomationIndex`): each item's link (a job and its bot), the bot an open ask is answered by, and
 * the full jobs, this computer's (`jobs`) and the other computers' (`remoteJobs`). An item's own `id` is its job's or
 * its watched thread's, by `kind`, so it is read through `link`.
 */
export const AUTOMATION_INDEX: MethodRefFields = Object.freeze<MethodRefFields>({
  keys: 'routed',
  result: (() => {
    const jobs = routedJobPaths('jobs[]', 'remoteJobs[]')
    return {
      ...jobs,
      jobs: ['items[].link.jobId', ...(jobs.jobs ?? [])],
      bots: ['items[].link.botId', 'items[].attention.answer.botId', ...(jobs.bots ?? [])]
    }
  })()
})
/**
 * The automations inbox (`AutomationInbox`): each run's job and bot, a Needs you item's bot, the Tuning notes' and
 * the automations' jobs, and the month's use by job. Its counts by project (`byProject{}`) are declared on
 * `automations.inbox.counts`' row only once the router may read them (slice 10).
 */
export const AUTOMATION_INBOX: RefPaths = Object.freeze({
  jobs: ['runs[].jobId', 'tuning[].jobId', 'meta[].jobId', 'month.byJob{}'],
  bots: ['runs[].botId', 'runs[].items[].assignee.botId']
})

