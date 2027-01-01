/**
 * What another device did on a computer, as the Devices screen shows it.
 *
 * The owner's audit (`bridge_audit`) keeps one row per change a device made here, and the totals of
 * what it read. This file is the shape of what the Devices screen asks for, and the words it uses.
 * It never carries a path of this computer: a folder a device asked to open is kept as a hash in the
 * audit, and shown here only as "a folder".
 */
import type { ApprovalRuleInfo } from '../types'

/** How far back the counts in the one-line summary reach. */
export const DEVICE_ACTIVITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** Rows of the list under the summary. */
export const DEVICE_ACTIVITY_ROWS = 40

/** One call the device made here, with the names of the thread and project it was about. */
export interface DeviceActivityEntry {
  at: number
  /** The protocol method (`files.save`), or a notice row (`thread.first_use`, `pty.first_open`, `project.first_open`, `pty.close`). */
  method: string
  kind: 'change' | 'refused'
  /** `ok`, `uncertain`, the code a refusal gave, or for a closed terminal how it ended and how much went through. */
  outcome: string
  /** A thread of this computer; `name` is null when it is gone since. Opens the thread's transcript. */
  thread?: { id: string; name: string | null }
  /** The project the call was about, by name. A folder that was refused is never named. */
  project?: { name: string | null }
  /** `agent`: one of the device's agents made the call (it was marked as an agent's); absent for a person's. */
  actor?: 'agent'
}

export interface DeviceActivityCount {
  method: string
  count: number
}

export interface DeviceReadHour {
  /** Whole hours since 1970. */
  hour: number
  calls: number
  bytes: number
}

/** A standing "Always for this thread" rule a person on the device made, with the thread it applies to. */
export interface DeviceRuleView {
  threadId: string
  threadName: string | null
  rule: ApprovalRuleInfo
}

/** What was done on a computer from a device, as that computer answers it (`deviceAccess.activity`). */
export interface DeviceActivity {
  /** That computer's clock, which every time in here is of. */
  now: number
  /** The counts cover changes since this time. */
  since: number
  /** Changes that went through, per method. */
  counts: DeviceActivityCount[]
  /** Changes that may have happened (the daemon stopped in the middle of them). */
  uncertain: number
  /** Calls this computer refused since `since`. */
  refused: number
  /** Newest first. */
  entries: DeviceActivityEntry[]
  /** What it read, an hour at a time, newest first, and the totals of those hours. */
  reads: { calls: number; bytes: number; hours: DeviceReadHour[] }
  rules: DeviceRuleView[]
}

export interface DeviceRulesCleared {
  removed: number
  rules: DeviceRuleView[]
}

// ---------------------------------------------------------------- words

interface Phrase {
  /** The one-line summary: "started 3 turns". */
  summary(count: number): string
  /** One row of the list: "Started a turn". */
  row: string
}

const plural = (count: number, one: string, many: string): string =>
  count === 1 ? one : many.replace('{n}', String(count))

const phrase = (row: string, one: string, many: string): Phrase => ({
  row,
  summary: (count) => plural(count, one, many)
})

const TURN: Phrase = phrase('Started a turn', 'started a turn', 'started {n} turns')
const STEER: Phrase = phrase('Steered a turn', 'steered a turn', 'steered {n} turns')
/** Send now on a held steer: the steer goes in at once and stops the command it waited for. */
const STEER_NOW: Phrase = phrase('Interrupted a turn to send a steer', 'interrupted a turn to send a steer', 'interrupted turns to send {n} steers')
const STOP: Phrase = phrase('Stopped a turn', 'stopped a turn', 'stopped {n} turns')
const RETRY: Phrase = phrase('Retried a turn', 'retried a turn', 'retried {n} turns')
const QUEUED: Phrase = phrase('Queued a message', 'queued a message', 'queued {n} messages')
const QUEUE_EDIT: Phrase = phrase('Changed the message queue', 'changed the message queue', 'changed the message queue {n} times')
const ANSWER: Phrase = phrase('Answered an approval or question', 'answered an approval or question', 'answered {n} approvals or questions')
const DISMISS: Phrase = phrase('Dismissed an approval or question', 'dismissed an approval or question', 'dismissed {n} approvals or questions')
const MODEL: Phrase = phrase('Changed the model', 'changed the model', 'changed the model {n} times')
const RULES: Phrase = phrase('Cleared "Always" rules', 'cleared "Always" rules', 'cleared "Always" rules {n} times')
const PAUSE: Phrase = phrase('Resumed or cancelled a paused turn', 'resumed or cancelled a paused turn', 'resumed or cancelled {n} paused turns')
const AGENTS: Phrase = phrase('Stopped subagents', 'stopped subagents', 'stopped subagents {n} times')
/** Continue or Stop on a held chain of agent messages (`threads.chainHold`). */
const CHAIN_HOLD: Phrase = phrase('Continued or stopped held agent messages', 'continued or stopped held agent messages', 'continued or stopped held agent messages {n} times')
const TASKS: Phrase = phrase('Changed a task', 'changed a task', 'changed {n} tasks')
const APPLET: Phrase = phrase('Saved an applet', 'saved an applet', 'saved {n} applets')
const WORKFLOW: Phrase = phrase('Worked on a workflow run', 'worked on a workflow run', 'worked on workflow runs {n} times')
const RENAME: Phrase = phrase('Renamed a thread', 'renamed a thread', 'renamed {n} threads')
const ORGANIZE: Phrase = phrase('Pinned or archived a thread', 'pinned or archived a thread', 'pinned or archived {n} threads')
const DELETE: Phrase = phrase('Deleted a thread', 'deleted a thread', 'deleted {n} threads')
const THREAD_SETTING: Phrase = phrase('Changed a thread setting', 'changed a thread setting', 'changed thread settings {n} times')
const FORK: Phrase = phrase('Forked a thread', 'forked a thread', 'forked {n} threads')
const MERGE_BACK: Phrase = phrase('Merged a thread back', 'merged a thread back', 'merged {n} threads back')
const UNDO: Phrase = phrase('Undid a turn', 'undid a turn', 'undid {n} turns')
const REDO: Phrase = phrase('Redid a turn', 'redid a turn', 'redid {n} turns')
const REVERT: Phrase = phrase('Reverted code', 'reverted code', 'reverted code {n} times')
const CONTEXT: Phrase = phrase('Cleared or compacted a thread’s context', 'cleared or compacted a thread’s context', 'cleared or compacted a thread’s context {n} times')
/** It took the question a thread here asked the one there that started it, or said why nobody answers (`threads.settleParentMessage`). */
const QUESTION: Phrase = phrase('Said what became of a thread’s question', 'said what became of a thread’s question', 'said what became of {n} questions from threads')
const HEARD: Phrase = phrase('Stopped a reply read aloud', 'stopped a reply read aloud', 'stopped {n} replies read aloud')
/** `/goal` and the goal marker's buttons: show, set, continue, stop or clear a thread's goal. */
const GOAL: Phrase = phrase('Worked on a thread’s goal', 'worked on a thread’s goal', 'worked on thread goals {n} times')
const HISTORY: Phrase = phrase('Changed the thread’s history', 'changed a thread’s history', 'changed a thread’s history {n} times')
const WORKSPACE: Phrase = phrase('Restored a workspace', 'restored a workspace', 'restored a workspace {n} times')
const OPERATION: Phrase = phrase('Handled a Git operation in progress', 'handled a Git operation in progress', 'handled Git operations in progress {n} times')
const SAVE: Phrase = phrase('Saved a file', 'saved a file', 'saved {n} files')
const PUBLISH: Phrase = phrase('Published a thread’s changes', 'published a thread’s changes', 'published a thread’s changes {n} times')
const STAGE: Phrase = phrase('Changed staged files', 'changed staged files', 'changed staged files {n} times')
const DISCARD: Phrase = phrase('Discarded changes', 'discarded changes', 'discarded changes {n} times')
const REVERT_CHANGES: Phrase = phrase('Reverted changes', 'reverted changes', 'reverted changes {n} times')
const RESTORE_REVERTED: Phrase = phrase('Restored reverted changes', 'restored reverted changes', 'restored reverted changes {n} times')
const COMMIT: Phrase = phrase('Made a commit', 'made a commit', 'made {n} commits')
const UNDO_COMMIT: Phrase = phrase('Undid a commit', 'undid a commit', 'undid {n} commits')
const PUSH: Phrase = phrase('Pushed to a remote', 'pushed to a remote', 'pushed to a remote {n} times')
const SYNC: Phrase = phrase('Fetched or pulled', 'fetched or pulled', 'fetched or pulled {n} times')
const BRANCH: Phrase = phrase('Changed branches', 'changed branches', 'changed branches {n} times')
const GIT_INIT: Phrase = phrase('Started a Git repository', 'started a Git repository', 'started {n} Git repositories')
const COMMIT_MESSAGE: Phrase = phrase('Asked for a commit message', 'asked for a commit message', 'asked for {n} commit messages')
const PULL_REQUEST: Phrase = phrase('Worked on a pull request', 'worked on a pull request', 'worked on pull requests {n} times')
const PR_THREAD: Phrase = phrase('Started a thread from a pull request', 'started a thread from a pull request', 'started {n} threads from pull requests')
const TERMINAL: Phrase = phrase('Opened a terminal', 'opened a terminal', 'opened {n} terminals')
const TERMINAL_KILL: Phrase = phrase('Closed a terminal', 'closed a terminal', 'closed {n} terminals')
const BOT_TERMINAL: Phrase = phrase("Opened a terminal in a bot's folder", "opened a terminal in a bot's folder", "opened {n} terminals in bots' folders")
const CREATE: Phrase = phrase('Created a thread', 'created a thread', 'created {n} threads')
const PROJECT: Phrase = phrase('Changed a project', 'changed a project', 'changed projects {n} times')
// Its own words: a new folder also trusts that repository's Git settings, so the owner can find it in the log.
const PROJECT_FOLDER: Phrase = phrase('Changed a project’s folder', 'changed a project’s folder', 'changed projects’ folders {n} times')
const TRUST_GIT: Phrase = phrase("Trusted a repository’s Git settings", "trusted a repository’s Git settings", "trusted repositories’ Git settings {n} times")
const TRUST_FOLDER: Phrase = phrase('Trusted a project’s folder for Git', 'trusted a project’s folder for Git', 'trusted projects’ folders for Git {n} times')
const PROJECT_OPEN: Phrase = phrase('Opened a folder as a project', 'opened a folder as a project', 'opened {n} folders as projects')
const CLONE: Phrase = phrase('Cloned a repository as a project', 'cloned a repository as a project', 'cloned {n} repositories as projects')
const SOURCE_CONTROL: Phrase = phrase('Connected GitHub', 'connected GitHub', 'connected GitHub {n} times')
const AUTOMATION: Phrase = phrase('Changed an automation', 'changed an automation', 'changed automations {n} times')
const AUTOMATION_RUN: Phrase = phrase('Ran an automation', 'ran an automation', 'ran automations {n} times')
const AUTOMATION_INBOX: Phrase = phrase('Resolved or tuned an automation’s runs', 'resolved or tuned an automation’s runs', 'resolved or tuned automation runs {n} times')
const PROVIDER: Phrase = phrase('Changed a provider', 'changed a provider', 'changed providers {n} times')
const SPEECH_PROVIDER: Phrase = phrase('Changed a speech provider', 'changed a speech provider', 'changed speech providers {n} times')
const PROVIDER_KEY: Phrase = phrase("Saved a provider's key", "saved a provider's key", 'saved provider keys {n} times')
const PROVIDER_SIGN_IN: Phrase = phrase('Signed a provider in or out', 'signed a provider in or out', 'signed providers in or out {n} times')
const EXTENSION_INSTALL: Phrase = phrase('Installed an extension', 'installed an extension', 'installed {n} extensions')
const EXTENSION_UNINSTALL: Phrase = phrase('Uninstalled an extension', 'uninstalled an extension', 'uninstalled {n} extensions')
const EXTENSION: Phrase = phrase('Changed an extension', 'changed an extension', 'changed extensions {n} times')
const EXTENSION_KEY: Phrase = phrase("Saved an extension's key", "saved an extension's key", 'saved extension keys {n} times')
const EXTENSION_ACCOUNT: Phrase = phrase('Connected an account to an extension', 'connected an account to an extension', 'connected {n} accounts to extensions')
const EXTENSION_SOURCE: Phrase = phrase('Changed where extensions come from', 'changed where extensions come from', 'changed where extensions come from {n} times')
// Settings → Devices of this computer, changed from another computer with Full here.
const DEVICE_ACCESS: Phrase = phrase('Changed what a device may do here', 'changed what a device may do here', 'changed what devices may do here {n} times')
const DEVICE_WAY: Phrase = phrase('Changed how a device connects', 'changed how a device connects', 'changed how devices connect {n} times')
const DEVICE_ANSWER: Phrase = phrase('Answered a device that asked for access', 'answered a device that asked for access', 'answered {n} requests for access')
const DEVICE_ASK: Phrase = phrase('Changed a request for access', 'changed a request for access', 'changed requests for access {n} times')
const DEVICE_UPDATE: Phrase = phrase('Changed a device’s update', 'changed a device’s update', 'changed device updates {n} times')
const DEVICE_REMOVE: Phrase = phrase('Removed a device', 'removed a device', 'removed {n} devices')
const SECRET_SHARE: Phrase = phrase('Shared secrets with a thread', 'shared secrets with a thread', 'shared secrets with threads {n} times')
const SECRET_REVOKE: Phrase = phrase('Revoked shared secrets', 'revoked shared secrets', 'revoked shared secrets {n} times')
const SECRET_ANSWER: Phrase = phrase('Answered a secret request', 'answered a secret request', 'answered {n} secret requests')
const SECRET_DECLINE: Phrase = phrase('Declined a secret request', 'declined a secret request', 'declined {n} secret requests')
const OTHER: Phrase = phrase('Made a change', 'made a change', 'made {n} other changes')

/** A change that is a notice to the owner, not a thing to count. */
export const DEVICE_NOTICE_METHODS = [
  'thread.first_use',
  'pty.first_open',
  'project.first_open',
  'pty.close',
  'editor.open',
  'editor.close',
  'editor.check',
  'browser.open'
] as const

const NOTICE_ROWS: Record<string, string> = {
  'thread.first_use': 'Made its first change here',
  'pty.first_open': 'Opened its first terminal here',
  'project.first_open': 'Opened its first folder as a project here',
  'pty.close': 'A terminal ended',
  'editor.open': 'Opened its editor here',
  'editor.close': 'An editor connection ended',
  'editor.check': 'Checked an editor connection',
  'browser.open': 'Opened a server of this computer in its browser'
}

const PHRASES: Record<string, Phrase> = {
  'orchestrator.send': TURN,
  'orchestrator.steer': STEER,
  'queue.interrupt': STEER_NOW,
  'orchestrator.abort': STOP,
  'orchestrator.retry': RETRY,
  'orchestrator.retrySetup': TURN,
  'orchestrator.trustSetupFolder': TRUST_FOLDER,
  'orchestrator.answerQuestions': ANSWER,
  'orchestrator.dismissQuestions': DISMISS,
  'queue.enqueue': QUEUED,
  'queue.edit': QUEUE_EDIT,
  'queue.reorder': QUEUE_EDIT,
  'queue.remove': QUEUE_EDIT,
  'queue.promoteToSteer': QUEUE_EDIT,
  'queue.resolveUncertain': QUEUE_EDIT,
  'threads.setModel': MODEL,
  'threads.clearApprovalRules': RULES,
  'runs.resumeNow': PAUSE,
  'runs.cancelPause': PAUSE,
  'subagents.stopAll': AGENTS,
  'threads.stopBackground': AGENTS,
  'threads.chainHold': CHAIN_HOLD,
  'agents.stop': AGENTS,
  'tasks.create': TASKS,
  'tasks.update': TASKS,
  'applets.state.save': APPLET,
  'workflowRuns.pause': WORKFLOW,
  'workflowRuns.resume': WORKFLOW,
  'workflowRuns.cancel': WORKFLOW,
  'workflowRuns.approve': WORKFLOW,
  'workflowRuns.answer': WORKFLOW,
  'pullRequests.startThread': PR_THREAD,
  'threads.rename': RENAME,
  'threads.pin': ORGANIZE,
  'threads.archive': ORGANIZE,
  // Dismissing the notice of an archive the thread's agent asked for that was kept.
  'threads.dismissArchiveKept': ORGANIZE,
  'threads.delete': DELETE,
  'threads.regenerateTitle': RENAME,
  'threads.clearContext': CONTEXT,
  'threads.compact': CONTEXT,
  'threads.stopCompaction': CONTEXT,
  'threads.noteHeard': HEARD,
  'threads.settleParentMessage': QUESTION,
  'threads.voiceAnswer': ANSWER,
  'threads.goal': GOAL,
  'threads.setWorktreeEnabled': THREAD_SETTING,
  'threads.setExpiry': THREAD_SETTING,
  'threads.setHidden': THREAD_SETTING,
  'threads.setMute': THREAD_SETTING,
  'threads.setHide': THREAD_SETTING,
  'thread.fork': FORK,
  'thread.mergeBack': MERGE_BACK,
  'actions.undoLatest': UNDO,
  'actions.redo': REDO,
  'actions.revertCode': REVERT,
  'actions.activateBranch': HISTORY,
  'actions.fork': HISTORY,
  'actions.pin': HISTORY,
  'actions.configureRetention': HISTORY,
  'actions.sweepRetention': HISTORY,
  'workspace.restore': WORKSPACE,
  'workspace.discardPendingChanges': DISCARD,
  'operations.abort': OPERATION,
  'operations.recover': OPERATION,
  'files.save': SAVE,
  'publish.start': PUBLISH,
  'git.checkout': BRANCH,
  'git.commit': COMMIT,
  'git.push': PUSH,
  'git.suggestCommitMessage': COMMIT_MESSAGE,
  'git.stage': STAGE,
  'git.unstage': STAGE,
  'git.include': STAGE,
  'git.undoLastCommit': UNDO_COMMIT,
  'git.discard': DISCARD,
  'git.revert': REVERT_CHANGES,
  'git.restoreReverted': RESTORE_REVERTED,
  'git.fetch': SYNC,
  'git.pull': SYNC,
  'git.abortInProgress': OPERATION,
  'git.continueInProgress': OPERATION,
  'git.createBranch': BRANCH,
  'git.renameBranch': BRANCH,
  'git.deleteBranch': BRANCH,
  'git.cancelOperation': OPERATION,
  'git.init': GIT_INIT,
  'pullRequests.create': PULL_REQUEST,
  'pullRequests.draft': PULL_REQUEST,
  'pullRequests.merge': PULL_REQUEST,
  'pullRequests.close': PULL_REQUEST,
  'pullRequests.change': PULL_REQUEST,
  'pullRequests.link': PULL_REQUEST,
  'pullRequests.unlink': PULL_REQUEST,
  'pullRequests.pushTarget': PULL_REQUEST,
  'pullRequests.watch': PULL_REQUEST,
  'pty.create': TERMINAL,
  'pty.kill': TERMINAL_KILL,
  'pty.bot.create': BOT_TERMINAL,
  'pty.bot.kill': TERMINAL_KILL,
  'threads.create': CREATE,
  'projects.rename': PROJECT,
  'projects.pin': PROJECT,
  'projects.remove': PROJECT,
  'projects.setIcon': PROJECT,
  'projects.setSettings': PROJECT,
  'projects.setPath': PROJECT_FOLDER,
  'projects.trustGitSettings': TRUST_GIT,
  'projects.open': PROJECT_OPEN,
  'sourceControl.clone': CLONE,
  'sourceControl.cancelClone': OPERATION,
  'sourceControl.connect': SOURCE_CONTROL,
  'sourceControl.cancel': SOURCE_CONTROL,
  'scheduled.create': AUTOMATION,
  'scheduled.update': AUTOMATION,
  'scheduled.pause': AUTOMATION,
  'scheduled.resume': AUTOMATION,
  'scheduled.delete': AUTOMATION,
  'scheduled.run': AUTOMATION_RUN,
  'automations.keep': AUTOMATION,
  'automations.request.resend': AUTOMATION_RUN,
  'automations.inbox.seen': AUTOMATION_INBOX,
  'automations.inbox.resolve': AUTOMATION_INBOX,
  'automations.inbox.calibrate': AUTOMATION_INBOX,
  'automations.tuning.remove': AUTOMATION_INBOX,
  'providers.instances.add': PROVIDER,
  'providers.instances.remove': PROVIDER,
  'providers.instances.configure': PROVIDER,
  'providers.instances.setEnabled': PROVIDER,
  'providers.instances.install': PROVIDER,
  'providers.instances.removeInstall': PROVIDER,
  'providers.instances.cancelInstall': PROVIDER,
  'providers.instances.update': PROVIDER,
  'providers.instances.refreshModels': PROVIDER,
  'providers.instances.refreshAllModels': PROVIDER,
  'providers.instances.setModelPrefs': PROVIDER,
  'providers.instances.setModelRoute': PROVIDER,
  'providers.instances.setSecret': PROVIDER_KEY,
  'providers.setSpeechKey': SPEECH_PROVIDER,
  'providers.refreshSpeechModels': SPEECH_PROVIDER,
  'providers.local.connect': PROVIDER,
  'providers.local.setModel': PROVIDER,
  'providers.local.checkTools': PROVIDER,
  'providers.instances.signIn': PROVIDER_SIGN_IN,
  'providers.instances.respondSignIn': PROVIDER_SIGN_IN,
  'providers.instances.signOut': PROVIDER_SIGN_IN,
  'extensions.install': EXTENSION_INSTALL,
  'extensions.uninstall': EXTENSION_UNINSTALL,
  'extensions.update': EXTENSION,
  'extensions.setEnabled': EXTENSION,
  'extensions.rollback': EXTENSION,
  'extensions.setConnection': EXTENSION,
  'extensions.updateSettings': EXTENSION,
  'extensions.deleteSecret': EXTENSION,
  'extensions.accounts.setDefault': EXTENSION,
  'extensions.accounts.remove': EXTENSION,
  'extensions.accounts.cancelConnect': EXTENSION,
  'extensions.setSecret': EXTENSION_KEY,
  'extensions.keyPool.add': EXTENSION_KEY,
  'extensions.keyPool.replace': EXTENSION_KEY,
  'extensions.keyPool.update': EXTENSION,
  'extensions.keyPool.reorder': EXTENSION,
  'extensions.keyPool.remove': EXTENSION,
  'extensions.keyPool.checkAgain': EXTENSION,
  'extensions.search.select': EXTENSION,
  'extensions.search.migrateLegacyKey': EXTENSION_KEY,
  'extensions.accounts.answerGoogleSignIn': EXTENSION_ACCOUNT,
  'extensions.accounts.connectAppPassword': EXTENSION_ACCOUNT,
  'extensions.addRegistry': EXTENSION_SOURCE,
  'extensions.removeRegistry': EXTENSION_SOURCE,
  'deviceAccess.set': DEVICE_ACCESS,
  'deviceAccess.setBots': DEVICE_ACCESS,
  'deviceAccess.setBot': DEVICE_ACCESS,
  'deviceAccess.remove': DEVICE_REMOVE,
  'devices.way': DEVICE_WAY,
  'devices.answer': DEVICE_ANSWER,
  'devices.ask': DEVICE_ASK,
  'devices.update': DEVICE_UPDATE,
  'deviceAccess.clearRules': RULES,
  'secrets.share': SECRET_SHARE,
  'secrets.shares.revoke': SECRET_REVOKE,
  'secrets.requests.answer': SECRET_ANSWER,
  'secrets.requests.useSaved': SECRET_ANSWER,
  'secrets.requests.decline': SECRET_DECLINE
}

/** Every method the owner audits as a change that has words of its own; the test checks it against the routed table. */
export const AUDITED_CHANGE_METHODS: readonly string[] = Object.keys(PHRASES)

const phraseOf = (method: string): Phrase => PHRASES[method] ?? OTHER

/**
 * The one-line summary of what a device did, from the per-method counts: "Started 3 turns, answered
 * 2 approvals or questions, made a commit, opened a terminal". Methods with the same words are added
 * together, and the order is the order of the most common first.
 */
export function describeDeviceActivity(counts: readonly DeviceActivityCount[], place?: ActivityPlace): string {
  const totals = new Map<Phrase, number>()
  for (const { method, count } of counts) {
    if ((DEVICE_NOTICE_METHODS as readonly string[]).includes(method) || count <= 0) continue
    const phrase = phraseOf(method)
    totals.set(phrase, (totals.get(phrase) ?? 0) + count)
  }
  const parts = [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([phrase, count]) => phrase.summary(count))
  if (!parts.length) return ''
  return saidOf(place, upperFirst(parts.join(', ')))
}

/** Another computer than the one that shows this, on which it was done: "Studio", "on Studio". */
export interface ActivityPlace {
  name: string
  at: string
}
/** The words above name the computer it was done on "here" and "this computer". */
const saidOf = (place: ActivityPlace | undefined, text: string): string =>
  place ? text.replace(/\b(?:[Tt]his computer|here)\b/g, (word) => (word === 'here' ? place.at : place.name)) : text

const TERMINAL_ENDS: Record<string, string> = {
  exited: 'the shell ended',
  killed: 'the device closed it',
  owner_stopped: 'stopped on this computer',
  blocked: 'the device was blocked',
  terminal_off: 'terminals were switched off for the device',
  setting_off: 'other computers were switched off',
  access_lost: 'the device lost access',
  net_off: 'networking was turned off',
  create_failed: 'it could not finish starting'
}

const REFUSALS: Record<string, string> = {
  thread_not_found: 'the thread was gone',
  queue_conflict: 'the queue had changed',
  forbidden: 'not allowed',
  rate_limited: 'too many at once',
  bad_request: 'not a valid request',
  off: 'Off',
  read_only: 'Read-only',
  started_from: 'the work also came from a device that may not do that here',
  blocked: 'Off',
  capability: 'Read-only',
  net_off: 'networking is off',
  no_ssh_server: 'this computer has no SSH server running',
  no_host_key: 'its SSH host key could not be read',
  host_untrusted: 'its SSH server could not be shown to be the system’s own',
  limit: 'too many open at once',
  declined_recently: 'you said Not now a short while ago'
}

/** "End; in 12 B; out 1.2 KiB" as the audit keeps it, in words. */
function closedTerminal(outcome: string): string {
  const [reason = '', input, output] = outcome.split('; ')
  const ended = TERMINAL_ENDS[reason] ?? reason.replaceAll('_', ' ')
  const bytes = (part: string | undefined, label: string): string => {
    const match = /^(?:in|out) (\d+) B$/.exec(part ?? '')
    return match ? `${label} ${formatBytes(Number(match[1]))}` : ''
  }
  const traffic = [bytes(input, 'typed'), bytes(output, 'shown')].filter(Boolean).join(', ')
  return traffic ? `${ended} (${traffic})` : ended
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`
}

const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

const entryWords = (entry: Pick<DeviceActivityEntry, 'method' | 'kind' | 'outcome'>): string => {
  const notice = NOTICE_ROWS[entry.method]
  if (entry.kind === 'refused') {
    const tried = notice ?? PHRASES[entry.method]?.row
    const why = upperFirst(REFUSALS[entry.outcome] ?? entry.outcome.replaceAll('_', ' '))
    return `Refused: ${why}${tried ? ` (tried: ${tried.charAt(0).toLowerCase()}${tried.slice(1)})` : ''}`
  }
  if (notice) return entry.method === 'pty.close' ? `${notice}: ${closedTerminal(entry.outcome)}` : notice
  const row = phraseOf(entry.method).row
  return entry.outcome === 'uncertain' ? `${row} (may have happened)` : row
}

/**
 * One row of the list, in plain words. A refusal says that first and why, then what was tried where the list has words
 * for it. A lost outcome says it may have happened.
 */
export const describeActivityEntry = (entry: Parameters<typeof entryWords>[0], place?: ActivityPlace): string => saidOf(place, entryWords(entry))
