import { botMethodAccess } from '../bots/personal/methodTable'
import type { LiveKind } from '../bridge/live'
import { THREAD_VIEW_STREAM_METHOD } from '../bridge/routed'
import { ACCESS_LOWER_METHOD } from './local'
import type { TunnelKind } from './tunnel'

/**
 * What a call or stream from another device of the user's list does on this computer. Everything another device can open
 * here has a name and one class, and the gate (`mms/access/PersonAccess.ts`) decides by it from the receiver's per-device
 * switches. What has no class can't be opened. A test opens everything a real daemon serves
 * (`tests/access/gate.test.ts`), so a new name is classed when it is added.
 *
 * - `handshake`: knowing each other and asking for access. Passes for a blocked device too.
 * - `view`: reads threads, lists and what a transcript already shows, and the connection's own traffic. Passes for
 *   every device this computer serves.
 * - `bots_use`: a bot's chat, its replies, questions, held actions and pictures, its memory read; runs within the bot's
 *   own permissions. `bots_full`: makes a bot or sets one up (its name, look, permissions and asks, memory edits,
 *   schedules, pause). Both follow the device's bot level here; which bot it reaches is each bot's Devices choice.
 * - `speech`: dictation and read-aloud for any message, on this computer's speech models. Passes for every device this
 *   computer serves, View and chat included; it never follows bot access.
 * - `work`: starts, sends to, steers, stops or changes threads, their queue, settings, files and Git, projects
 *   and automations; and reads that expose the computer's files (Files, Git, review).
 * - `terminal`: opens, reads or types into a terminal (the device's terminal switch governs it). `ports`: a browser
 *   connection to a server here, for a device that may work on threads and open terminals.
 * - `editor`: an editor connection or its folder (the device's editor switch governs it).
 * - `update`: installs an update of Mousse here, which stops every turn and the service. Only for Full control.
 * - `devices_view`: reads this computer's Settings → Devices (no keys, addresses or routes). Passes for every device
 *   this computer serves. `devices_full`: changes it (access rows, Block, Remove, "Let my other devices work here"):
 *   only for Full control (`DevicesHost` checks again after any wait).
 *
 * "Let my other devices work here" off refuses every `routed.` name.
 */
export const ACCESS_CLASSES = ['handshake', 'view', 'bots_use', 'bots_full', 'speech', 'work', 'terminal', 'ports', 'editor', 'update', 'devices_view', 'devices_full'] as const
export type AccessClass = (typeof ACCESS_CLASSES)[number]

const routed = (classes: Record<string, AccessClass>): Record<string, AccessClass> =>
  Object.fromEntries(Object.entries(classes).map(([name, value]) => [`routed.${name}`, value]))

/** What only the older networking carries. */
const OLD_NETWORK: Readonly<Record<string, AccessClass>> = {
  'net.direct.endpoints': 'view',
  // What the account's authority recorded each device of the account is (a phone or a computer).
  'net.nodeKinds': 'view',
  // Moving the keeper role: signed by the user's own keys, and never a thread's or a bot's.
  'authority.transfer.ready': 'handshake',
  'authority.transfer.import': 'handshake',
  'authority.transfer.activate': 'handshake',
  'authority.transfer.ack': 'handshake',
  'authority.transfer.retirement': 'handshake',
  // Its answer names a folder and opens nothing, so it is told with the editor switch off too.
  'routed.editor.folder': 'view',
  // The phone API's rows, by their bare names.
  'projects.list': 'view',
  'projects.match': 'view',
  'threads.list': 'view',
  'threads.get': 'view',
  'threads.search': 'view',
  'thread.snapshot': 'view',
  'thread.messages': 'view',
  'reply.page': 'view',
  'orchestrator.isTurnActive': 'view',
  'orchestrator.contextUsage': 'view',
  'orchestrator.pendingQuestions': 'view',
  'composer.options': 'view',
  'queue.list': 'view',
  'quickActions.list': 'view',
  'storage.usage': 'view',
  'usage.history': 'view',
  'usage.limits': 'view',
  'secrets.requests.list': 'view',
  'secrets.requests.answer': 'work',
  'secrets.requests.decline': 'work',
  'secrets.requests.useSaved': 'work',
  // A key the person pasted, kept as a secret from the composer's quiet hint: a change, as a message is.
  'secrets.keepPasted': 'work',
  'threads.create': 'work',
  'projects.open': 'work',
  'threads.rename': 'work',
  'threads.pin': 'work',
  'threads.archive': 'work',
  'threads.regenerateTitle': 'work',
  'threads.setExpiry': 'work',
  'threads.setMute': 'work',
  'threads.setHide': 'work',
  'threads.delete': 'work',
  'projects.setPath': 'work',
  'orchestrator.send': 'work',
  'orchestrator.steer': 'work',
  'orchestrator.abort': 'work',
  'orchestrator.answerQuestions': 'work',
  'orchestrator.dismissQuestions': 'work',
  'threads.setModel': 'work',
  // Images for a thread's message or answer; a bot's chat takes none.
  'attachments.stage': 'work',
  'queue.enqueue': 'work',
  'queue.remove': 'work',
  'queue.reorder': 'work',
  'queue.promoteToSteer': 'work',
}

/** The methods of both networks. A routed row is `routed.<row>`. */
const METHODS: Readonly<Record<string, AccessClass>> = {
  // ---------------------------------------------------------------- Net itself
  'net.info': 'handshake',
  // What this computer lets the caller do here: the caller's own access, read back.
  'bridge.access.mine': 'handshake',
  // The caller takes away some of that access itself (`DevicesHost.lower`).
  [ACCESS_LOWER_METHOD]: 'handshake',
  // Updating this computer from another one (its status included: a blocked device sees nothing of it).
  'update.prepare': 'update',
  'update.status': 'update',
  'update.install': 'update',
  'update.cancel': 'update',

  // ---------------------------------------------------------------- speech
  // Dictation and read-aloud for any message, a bot's included: runs nothing on a thread.
  'speech.options': 'speech',
  'speech.choose': 'speech',
  'speech.download': 'speech',
  'speech.cancelDownload': 'speech',
  // Deleting a model or changing speech settings changes this computer: "Work on threads" governs them.
  'speech.delete': 'work',
  'speech.configure': 'work',
  'speech.listen': 'speech',
  'speech.upload': 'speech',
  'speech.speak': 'speech',
  'speech.warm': 'speech',
  // Voice Learning's switch and model: reading them is speech, changing what this computer sends to a model is work.
  'speech.learning': 'speech',
  'speech.setLearning': 'work',

  // ---------------------------------------------------------------- Bridge: artifacts, hub
  // The method an artifact is for is checked again, with its own class, whenever the artifact is opened or read.
  'bridge.artifacts.open': 'view',
  'bridge.dispatch': 'work',

  // ---------------------------------------------------------------- personal bots: `BOT_METHODS`' remote rows
  ...botMethodAccess(),

  // ---------------------------------------------------------------- routed: the transport
  ...routed({
    page: 'view',
    // Opens an upload sent a part at a time (or reads how much of it is here), then its parts.
    'stage.open': 'work',
    'stage.part': 'work',
    // Opens a message's large values as one send (or reads where it stands); their bytes go on the bulk lane under it.
    'send.open': 'work'
  }),

  // ---------------------------------------------------------------- routed: reads
  ...routed({
    'threads.get': 'view',
    'threads.markSeen': 'view',
    'thread.snapshot': 'view',
    'thread.messages': 'view',
    'thread.messageImage': 'view',
    // A picture a reply shows by its file's path, read only when that reply names it.
    'thread.replyImage': 'view',
    // A file in the thread's attachment folder, read in pages by another device.
    'thread.attachedFile': 'view',
    // A file a reply hands the person, read only by that reply and the file's id; and what each such file is now.
    'thread.handedFile': 'view',
    'thread.handedFileStates': 'view',
    'orchestrator.isTurnActive': 'view',
    'orchestrator.contextUsage': 'view',
    'orchestrator.pendingQuestions': 'view',
    'orchestrator.sendAccepted': 'view',
    // An agent's read of what became of its own message held here; it changes nothing.
    'orchestrator.heldSend': 'view',
    // The chips of a thread's `/secform` secrets: names and states, never a value.
    'secrets.shares.list': 'view',
    'queue.list': 'view',
    'runs.list': 'view',
    'runs.get': 'view',
    'runs.events': 'view',
    'runs.wait': 'view',
    'activity.get': 'view',
    'subagents.list': 'view',
    'threads.backgroundWork': 'view',
    'agents.list': 'view',
    'tasks.list': 'view',
    'threads.approvalRules': 'view',
    'threads.approvalRequests': 'view',
    'actions.list': 'view',
    'operations.get': 'view',
    'publish.status': 'view',
    'applets.get': 'view',
    'applets.state.get': 'view',
    'applets.export': 'view',
    'applets.picture': 'view',
    'workflowRuns.list': 'view',
    'workflowRuns.get': 'view',
    'workflowRuns.trace': 'view',
    'pullRequests.get': 'view',
    'pullRequests.detail': 'view',
    'pullRequests.view': 'view',
    'pullRequests.baseBranches': 'view',
    'pullRequests.mergeMethod': 'view',
    'pullRequests.watchStatus': 'view',
    'pullRequests.list': 'view',
    'pullRequests.resolve': 'view',
    'projects.match': 'view',
    'composer.options': 'view',
    'usage.history': 'view',
    'usage.limits': 'view',
    'providers.limitTrends': 'view',
    'projects.list': 'view',
    'threads.list': 'view',
    'threads.search': 'view',
    'activity.snapshot': 'view',
    'chatReferences.resolve': 'view',
    'providers.snapshots': 'view',
    'skills.list': 'view',
    'skills.read': 'view',
    'github.status': 'view',
    'sourceControl.status': 'view',
    'sourceControl.repositories': 'view',
    'sourceControl.projectSource': 'view',
    'folders.browse': 'work',
    'automations.list': 'view',
    // The Automations inbox there: its runs, items and Tuning notes, and the Needs you counts.
    'automations.inbox.list': 'view',
    'automations.inbox.counts': 'view',
    // An agent's schedule_list there: the jobs it shares with this computer, as `automations.list` lists them.
    'scheduled.list': 'view',
    // Reads of the computer's files and Git: not a view of the thread.
    'workspace.getStatus': 'work',
    'actions.getAffectedFiles': 'work',
    'review.files': 'work',
    'review.file': 'work',
    // A file the thread's agent wrote, read from the owner's disk as it is now (and its repository's last commit):
    // more than the transcript shows, so it follows the device's work access, as the Files and review reads do.
    'review.turnFile': 'work',
    'git.status': 'work',
    'git.checkUpstream': 'work',
    'git.changes': 'work',
    'git.revertedList': 'work',
    'git.diff': 'work',
    'git.log': 'work',
    'git.branches': 'work',
    'git.diffStats': 'work',
    'git.lastCommitMessage': 'work',
    'files.list': 'work',
    'files.read': 'work',
    'files.readAsset': 'work',
    'files.search': 'work',
    'files.grep': 'work',
    'editor.folder': 'editor',
    // Asks a person here to turn editor connections on, so it works while they are off; it changes nothing by itself.
    'editor.ask': 'view',
    'pty.list': 'terminal',
    'pty.lookup': 'terminal',
    'pty.agentRead': 'terminal',
    'pty.isAlive': 'terminal',
    'pty.outputSince': 'terminal',
    // A thread's browser: watching it is reading the thread; taking it and using it is work on it.
    'browser.view.get': 'view',
    'browser.view.hold': 'work',
    'browser.view.resume': 'work',
    'browser.view.send': 'work',
    'browser.view.tab': 'work',
    'pty.bot.isAlive': 'terminal',
    'pty.bot.outputSince': 'terminal'
  }),

  // ---------------------------------------------------------------- routed: chat and changes
  ...routed({
    'orchestrator.send': 'work',
    'orchestrator.steer': 'work',
    'orchestrator.abort': 'work',
    'orchestrator.retry': 'work',
    'orchestrator.retrySetup': 'work',
    'orchestrator.trustSetupFolder': 'work',
    'threads.clearContext': 'work',
    'threads.compact': 'work',
    'threads.stopCompaction': 'work',
    'threads.noteHeard': 'work',
    'threads.voiceAnswer': 'work',
    // Setting or continuing a goal starts turns.
    'threads.goal': 'work',
    'orchestrator.answerQuestions': 'work',
    'orchestrator.dismissQuestions': 'work',
    'queue.enqueue': 'work',
    'queue.edit': 'work',
    'queue.reorder': 'work',
    'queue.remove': 'work',
    'queue.promoteToSteer': 'work',
    'queue.interrupt': 'work',
    'queue.resolveUncertain': 'work',
    'threads.setModel': 'work',
    'threads.setPermissionMode': 'work',
    'threads.clearApprovalRules': 'work',
    'runs.resumeNow': 'work',
    'runs.cancelPause': 'work',
    // Continue sends what an agents' chain held; Stop drops it.
    'threads.chainHold': 'work',
    // `/secform` on a thread of this computer from a window of another: keeping and revoking a thread's secrets is work.
    'secrets.share': 'work',
    'secrets.shares.revoke': 'work',
    // A thread's secret card answered from a window of another computer: reading it is a view, answering is work.
    'secrets.requests.list': 'view',
    'secrets.requests.answer': 'work',
    'secrets.requests.decline': 'work',
    'secrets.requests.useSaved': 'work',
    'subagents.stopAll': 'work',
    'threads.stopBackground': 'work',
    'agents.stop': 'work',
    'tasks.create': 'work',
    'tasks.update': 'work',
    'applets.state.save': 'work',
    'workflowRuns.pause': 'work',
    'workflowRuns.resume': 'work',
    'workflowRuns.cancel': 'work',
    'workflowRuns.approve': 'work',
    'workflowRuns.answer': 'work',
    'pullRequests.startThread': 'work',
    'threads.rename': 'work',
    'threads.pin': 'work',
    'threads.archive': 'work',
    'threads.dismissArchiveKept': 'work',
    'threads.parentMessage': 'work',
    'threads.settleParentMessage': 'work',
    'threads.delete': 'work',
    'threads.regenerateTitle': 'work',
    'threads.setWorktreeEnabled': 'work',
    'threads.setExpiry': 'work',
    'threads.setHidden': 'work',
    'threads.setMute': 'work',
    'threads.setHide': 'work',
    'thread.fork': 'work',
    'thread.mergeBack': 'work',
    'actions.undoLatest': 'work',
    'actions.redo': 'work',
    'actions.revertCode': 'work',
    'actions.activateBranch': 'work',
    'actions.fork': 'work',
    'actions.pin': 'work',
    'actions.configureRetention': 'work',
    'actions.sweepRetention': 'work',
    'workspace.restore': 'work',
    'workspace.discardPendingChanges': 'work',
    'operations.abort': 'work',
    'operations.recover': 'work',
    'files.save': 'work',
    'publish.start': 'work',
    'git.checkout': 'work',
    'git.commit': 'work',
    'git.push': 'work',
    'git.suggestCommitMessage': 'work',
    'git.include': 'work',
    'git.undoLastCommit': 'work',
    'git.revert': 'work',
    'git.restoreReverted': 'work',
    'git.stage': 'work',
    'git.unstage': 'work',
    'git.discard': 'work',
    'git.fetch': 'work',
    'git.pull': 'work',
    'git.abortInProgress': 'work',
    'git.continueInProgress': 'work',
    'git.createBranch': 'work',
    'git.renameBranch': 'work',
    'git.deleteBranch': 'work',
    'git.cancelOperation': 'work',
    'git.init': 'work',
    'pullRequests.create': 'work',
    'pullRequests.draft': 'work',
    'pullRequests.merge': 'work',
    'pullRequests.close': 'work',
    'pullRequests.link': 'work',
    'pullRequests.unlink': 'work',
    'pullRequests.pushTarget': 'work',
    'pullRequests.watch': 'work',
    'pty.create': 'terminal',
    'pty.kill': 'terminal',
    'pty.write': 'terminal',
    'pty.resize': 'terminal',
    'pty.bot.create': 'terminal',
    'pty.bot.kill': 'terminal',
    'pty.bot.write': 'terminal',
    'pty.bot.resize': 'terminal',
    'threads.create': 'work',
    'projects.rename': 'work',
    'projects.pin': 'work',
    'projects.remove': 'work',
    // What Mousse then runs for the repository is as much as a terminal: the owner also checks the terminal switch.
    'projects.trustGitSettings': 'work',
    'projects.open': 'work',
    // A project's icon is an image file of the computer, as a Files preview is.
    'projects.icon': 'work',
    'projects.setIcon': 'work',
    'projects.setSettings': 'work',
    'projects.quickActions': 'view',
    'quickActions.list': 'view',
    'projects.setPath': 'work',
    'sourceControl.connect': 'work',
    'sourceControl.cancel': 'work',
    'sourceControl.clone': 'work',
    'sourceControl.cancelClone': 'work',
    'scheduled.create': 'work',
    'scheduled.update': 'work',
    'scheduled.run': 'work',
    'scheduled.pause': 'work',
    'scheduled.resume': 'work',
    'scheduled.delete': 'work',
    // Keep removes an automation's end there; Resend starts a run there with a request it stored.
    'automations.keep': 'work',
    'automations.request.resend': 'work',
    // Resolve, Undo, Too noisy / Should have told me, and removing a Tuning note change what that computer keeps.
    'automations.inbox.resolve': 'work',
    'automations.inbox.undo': 'work',
    'automations.inbox.calibrate': 'work',
    'automations.tuning.remove': 'work',
    // Settings → Providers of this computer, from another one: reading it is a view; changing it is work. Checking an
    // entry again starts its agent and may reset what is known of it, so it is work too.
    'providers.events': 'view',
    'providers.catalog.addOptions': 'view',
    'providers.registry.search': 'view',
    'providers.instances.recheck': 'work',
    'providers.instances.add': 'work',
    'providers.instances.setSecret': 'work',
    'providers.instances.remove': 'work',
    'providers.instances.configure': 'work',
    'providers.instances.setEnabled': 'work',
    'providers.instances.install': 'work',
    'providers.instances.removeInstall': 'work',
    'providers.instances.cancelInstall': 'work',
    'providers.instances.update': 'work',
    'providers.instances.signIn': 'work',
    'providers.instances.respondSignIn': 'work',
    'providers.instances.signOut': 'work',
    'providers.instances.refreshModels': 'work',
    'providers.instances.refreshAllModels': 'work',
    'providers.instances.setModelPrefs': 'work',
    // A Codex entry's model provider: reading the summary is a view; agreeing to it (or back to ChatGPT) is work.
    'providers.instances.modelRoute': 'view',
    'providers.instances.setModelRoute': 'work',
    'providers.instances.addPreview': 'view',
    // Starts the computer's agents to ask them, for a page that adds providers.
    'providers.instances.computerSignIns': 'work',
    // Local model servers: finding them is a view; connecting one, setting a window or checking tools is work.
    'providers.local.detect': 'view',
    'providers.local.connect': 'work',
    'providers.local.setModel': 'work',
    'providers.local.checkTools': 'work',
    // Settings → Devices of this computer, from another one: viewing it passes for any device this computer serves;
    // changing it needs Full control, checked again by `DevicesHost` after any wait.
    'devices.read': 'devices_view',
    'devices.let': 'devices_full',
    'devices.policy': 'devices_full',
    'devices.block': 'devices_full',
    'devices.bots': 'devices_full',
    'devices.remove': 'devices_full',
    'devices.workOnThreads': 'devices_full'
  })
}

/** Every remote method by its Net name, on either network. */
export const METHOD_ACCESS: Readonly<Record<string, AccessClass>> = Object.freeze({ ...OLD_NETWORK, ...METHODS })

/** The name of a live view, by its subject. */
export const VIEW_NAMES: Readonly<Record<LiveKind, string>> = {
  lists: 'routed.view.lists',
  thread: 'routed.view.thread',
  terminal: 'routed.view.terminal',
  bots: 'bots.view.bots',
  bot: 'bots.view.bot'
}
/** The name of a tunnel, by its kind. */
export const TUNNEL_NAMES: Readonly<Record<TunnelKind, string>> = {
  ssh: 'routed.editor.open',
  'ssh.check': 'routed.editor.check',
  loopback: 'routed.browser.open'
}
/** Watching a bot's browser. */
export const BOT_BROWSER_WATCH = 'bots.browser.stream'

const EDITOR_TUNNELS: Readonly<Record<string, AccessClass>> = {
  [TUNNEL_NAMES.ssh]: 'editor',
  [TUNNEL_NAMES['ssh.check']]: 'editor'
}
/** What opens over the engine without being a method. */
const ENGINE_STREAMS: Readonly<Record<string, AccessClass>> = {
  // The exchange in which two computers say what each lets the other do, and ask for more.
  'access.open': 'handshake',
  'access.state': 'handshake',
  'access.watch': 'handshake',
  pairback: 'handshake',
  [VIEW_NAMES.lists]: 'view',
  [VIEW_NAMES.thread]: 'view',
  [VIEW_NAMES.terminal]: 'terminal',
  [VIEW_NAMES.bots]: 'bots_use',
  [VIEW_NAMES.bot]: 'bots_use',
  [THREAD_VIEW_STREAM_METHOD]: 'view',
  [BOT_BROWSER_WATCH]: 'bots_use',
  [TUNNEL_NAMES.loopback]: 'ports',
  ...EDITOR_TUNNELS
}

/** The older networking (`net`), or the engine. */
export type AccessNetwork = 'net' | 'engine'
/** Everything another device can open here, by the network it comes over. */
export const REACHABLE: Readonly<Record<AccessNetwork, Readonly<Record<string, AccessClass>>>> = Object.freeze({
  net: Object.freeze({ ...METHODS, ...EDITOR_TUNNELS, ...OLD_NETWORK }),
  engine: Object.freeze({ ...METHODS, ...ENGINE_STREAMS })
})
