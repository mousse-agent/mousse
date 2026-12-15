import {
  BOT_EVENT_REFS,
  KEYS,
  ROUTED_EVENT_REFS,
  type EventRefFields,
  type EventRefs
} from '../../shared/bridge/refDeclarations'
import type { ProtocolConnectionEventType, ProtocolEventType } from './types'

/** Read by the bot rule (`BOT_KEY_RULE`): records that name bots and their threads. */
const BOT_RULE: EventRefFields = Object.freeze<EventRefFields>({ keys: 'bot' })
/** The bots a scheduled job (`ScheduledJob`) names, in a list of jobs. */
const SCHEDULED_JOB_BOTS = ['jobs[].bot.botId', 'jobs[].heldTo.botId', 'jobs[].draft.botId', 'jobs[].draft.who.botId']

/**
 * The reference fields of every event a daemon raises to its clients (`EventRing.push`) and of every event it sends one
 * connection (`emitConnectionEvent`), checked when the project builds: an event missing here, or one that no longer
 * exists, is a type error. An event another computer is given as well shares its declaration with `ROUTED_EVENT_REFS`
 * where the record is the same.
 *
 * `'none'` only where the record is known to name no thread, project, bot or job; anything else names the key rule of
 * threads and projects (`KEYS`), which finds nothing in a record without those fields.
 */
export const PROTOCOL_EVENT_REFS = Object.freeze({
  // ---------------------------------------------------------------- a thread's transcript and turn, as routed
  'thread.message': ROUTED_EVENT_REFS['thread.message'],
  'thread.message-updated': ROUTED_EVENT_REFS['thread.message-updated'],
  'thread.messages': ROUTED_EVENT_REFS['thread.messages'],
  'queue.updated': ROUTED_EVENT_REFS['queue.updated'],
  'turn.steered': ROUTED_EVENT_REFS['turn.steered'],
  'turn.started': ROUTED_EVENT_REFS['turn.started'],
  'turn.completed': ROUTED_EVENT_REFS['turn.completed'],
  'turn.interrupted': ROUTED_EVENT_REFS['turn.interrupted'],
  'turn.aborted': ROUTED_EVENT_REFS['turn.aborted'],
  'turn.state': ROUTED_EVENT_REFS['turn.state'],
  'turn.paused': KEYS,
  // A growing reply's added words (`messageAppend.ts`): the rest of its message, and the text added to it or to its thinking.
  'thread.message-appended': { keys: 'routed', transcript: true, text: ['thinking'] },
  'connection.failed': ROUTED_EVENT_REFS['connection.failed'],
  'questions.pending': ROUTED_EVENT_REFS['questions.pending'],
  'questions.cleared': ROUTED_EVENT_REFS['questions.cleared'],
  'subagents.updated': ROUTED_EVENT_REFS['subagents.updated'],
  'agents.updated': ROUTED_EVENT_REFS['agents.updated'],
  'tasks.updated': ROUTED_EVENT_REFS['tasks.updated'],
  'pullRequests.updated': ROUTED_EVENT_REFS['pullRequests.updated'],
  'actions.updated': ROUTED_EVENT_REFS['actions.updated'],
  'workspace.updated': ROUTED_EVENT_REFS['workspace.updated'],
  'git.selectionChanged': ROUTED_EVENT_REFS['git.selectionChanged'],
  'thread.title-generation-failed': ROUTED_EVENT_REFS['thread.title-generation-failed'],
  'steer.now': ROUTED_EVENT_REFS['steer.now'],
  'thread.backgroundWork': ROUTED_EVENT_REFS['thread.backgroundWork'],
  'secrets.requests.changed': ROUTED_EVENT_REFS['secrets.requests.changed'],
  // ---------------------------------------------------------------- lists
  'threads.updated': ROUTED_EVENT_REFS['threads.updated'],
  'threads.row': ROUTED_EVENT_REFS['threads.row'],
  'projects.updated': ROUTED_EVENT_REFS['projects.updated'],
  'threads.touched': { keys: 'routed', threads: ['touches[].id'] },
  'threads.deleteReturned': KEYS,
  'thread.freshness': KEYS,
  'git.headsChanged': { keys: 'routed', threads: ['threadIds[]'] },
  // The status of every thread that is not idle, by thread id.
  'activity.snapshot': { keys: 'routed', threads: ['activity{}'] },
  // One thread's state, and (`activity`) every busy thread's, by thread id.
  activity: { keys: 'routed', threads: ['activity{}'] },
  // ---------------------------------------------------------------- runs, agents, terminals
  // A run's event; a reply's text and a subagent task's result hold thread links, as in `runs.events`.
  'run.event': { keys: 'routed', text: ['payload.text', 'payload.result.text'] },
  'run.stop-requested': KEYS,
  'run.steer-accepted': KEYS,
  'run.interrupted-on-boot': KEYS,
  'agent.spawned': KEYS,
  'terminal.activated': KEYS,
  // Here a terminal's records name its thread too (another computer is sent only its output, `ROUTED_EVENT_REFS`).
  'pty.data': KEYS,
  'pty.exit': KEYS,
  'pty.created': KEYS,
  'secrets.shares.changed': KEYS,
  'computerUse.setupRequest.changed': KEYS,
  // ---------------------------------------------------------------- bots
  'bots.message': BOT_EVENT_REFS['bots.message'],
  'bots.changed': BOT_EVENT_REFS['bots.changed'],
  'bots.activity': BOT_EVENT_REFS['bots.activity'],
  'bots.reply': BOT_EVENT_REFS['bots.reply'],
  'bots.usage': BOT_EVENT_REFS['bots.usage'],
  // A banner of bots' messages: `rows[].botId`.
  'bots.tell': BOT_RULE,
  // ---------------------------------------------------------------- automations
  // Every job: its bot (`bot`, `heldTo`), and a draft's id, its bot and the manager's thread.
  'scheduled.updated': { keys: 'routed', jobs: ['jobs[].id', 'jobs[].draft.draftId'], bots: SCHEDULED_JOB_BOTS, threads: ['jobs[].draft.managerThreadId'] },
  'scheduled.status': { keys: 'routed', jobs: ['status.activeJobId', 'status.activeJobIds[]'] },
  'scheduled.runEnded': { keys: 'routed', jobs: ['jobId'] },
  // ---------------------------------------------------------------- the computer and the app
  'net.updated': KEYS,
  'settings.changed': KEYS,
  'stats.lineEdits.updated': KEYS,
  'meetings.activeChanged': KEYS,
  'providers.install-event': KEYS,
  'providers.snapshots': KEYS,
  'providers.operation': KEYS,
  'providers.usage': KEYS,
  'quickActions.updated': KEYS,
  'ui.quick-action-created': KEYS,
  'ui.open-path': KEYS,
  'ui.notify': KEYS,
  'diagnostics.memory.collect': KEYS,
  // Nothing at all, or only a count, a reason or ids of their own.
  'chats.changed': 'none',
  'secrets.changed': 'none',
  'mcp.changed': 'none',
  'ui.focus-intent': 'none',
  'server.shutdown': 'none',
  'updates.remote.changed': 'none',
  'power.activeRuns': 'none',
  'extensions.changed': 'none',
  'diagnostics.memory.notice': 'none',
  'diagnostics.memory.state': 'none',
  // ---------------------------------------------------------------- one connection's events
  'bridge.hub.thread': KEYS,
  'mcp.auth-url': 'none',
  'git.operation': KEYS,
  'bots.browser.frame': BOT_RULE,
  'browser.view.frame': KEYS,
  'speech.remote.progress': KEYS,
  'extension.panelCommand': KEYS,
  'extension.panelEvent': KEYS
} satisfies Record<ProtocolEventType | ProtocolConnectionEventType, EventRefs>)
