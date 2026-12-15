import type { PrivateStreamKind } from '../bridge/routed'
import type { StreamKind } from './streams'
import { botMethodAccess } from '../bots/personal/methodTable'

/**
 * What a call or stream from another device of the user's list does on this computer, as the receiver's per-device
 * switches see it. Every remote method another device can call here (every family: routed, the Bridge remote API,
 * the hub, bots, lists, speech and Net's own) and every stream kind has one class. A test reads the methods a real
 * daemon registers (`tests/net/bridge/routed/accessClasses.test.ts`) and fails on one with no class, or a row here that
 * names none, so a new method is classed when it is added.
 *
 * - `view`: reads threads, lists and what a transcript already shows, and the connection's own traffic. Passes for
 *   every device this computer serves.
 * - `bots_use`: a bot's chat, its replies, questions, held actions and pictures, its memory read; runs within the bot's
 *   own permissions. `bots_full`: makes a bot or sets one up (its name, look, permissions and asks, memory edits,
 *   schedules, pause). Both are the `level` of their `BOT_METHODS` row, held to the device's bot level here and each
 *   bot's Devices choice in `remoteBotMethods`' one wrapper; no thread switch governs them.
 * - `speech`: dictation and read-aloud for any message, on this computer's speech models. Passes for every device this
 *   computer serves, View and chat included; it never follows bot access.
 * - `work`: starts, sends to, steers, stops or changes threads, their queue, settings, files and Git, projects,
 *   automations and agent chats; and reads that expose the computer's files (Files, Git, review).
 * - `terminal`: opens, reads or types into a terminal (the device's terminal switch governs it).
 * - `editor`: an editor connection or its folder (the device's editor switch governs it).
 * - `update`: installs an update of Mousse here, which stops every turn and the service. Only a device with Full
 *   control that is not blocked reaches it (`checkNodePolicy`), whatever its grant says.
 * - `devices_view`: reads this computer's Settings → Devices (no keys, addresses or routes). Passes for every device
 *   this computer serves. `devices_full`: changes it (access rows, Block, Remove, "Let my other devices work here"):
 *   only a device with Full control that is not blocked (`checkNodePolicy`, and `DevicesHost` again).
 *
 * "Work on threads from this device" off (`net_node_policy.work`) refuses `work` in every family, with the reason
 * `work_off`. Kept apart from the rows of `ROUTED_METHODS` and keyed by the Net method name.
 */
export const ACCESS_CLASSES = ['view', 'bots_use', 'bots_full', 'speech', 'work', 'terminal', 'editor', 'update', 'devices_view', 'devices_full'] as const
export type AccessClass = (typeof ACCESS_CLASSES)[number]

const routed = (classes: Record<string, AccessClass>): Record<string, AccessClass> =>
  Object.fromEntries(Object.entries(classes).map(([name, value]) => [`routed.${name}`, value]))

/** Every remote method by its Net name. A routed row is `routed.<row>`; the phone API's rows keep their bare names. */
export const METHOD_ACCESS: Readonly<Record<string, AccessClass>> = Object.freeze({
  // ---------------------------------------------------------------- Net itself
  'net.info': 'view',
  'net.direct.endpoints': 'view',
  'net.direct.webrtc.offer': 'view',
  // What this computer lets the caller do here: the caller's own access, read back.
  'bridge.access.mine': 'view',
  // What the account's authority recorded each device of the account is (a phone or a computer).
  'net.nodeKinds': 'view',
  // Moving the keeper role: signed by the user's own keys, and never a thread's or a bot's.
  'authority.transfer.ready': 'view',
  'authority.transfer.import': 'view',
  'authority.transfer.activate': 'view',
  'authority.transfer.ack': 'view',
  'authority.transfer.retirement': 'view',
  // Updating this computer from another one (its status included: a blocked device sees nothing of it).
  'update.prepare': 'update',
  'update.status': 'update',
  'update.install': 'update',
  'update.cancel': 'update',

  // ---------------------------------------------------------------- the Bridge remote API (phones)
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
  // Legacy name of `threads.archive`, from a phone that runs an older Mousse.
  'threads.settle': 'work',
  'threads.regenerateTitle': 'work',
  'threads.setExpiry': 'work',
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
  // Dictation and read-aloud for any message, a bot's included: runs nothing on a thread.
  'speech.options': 'speech',
  'speech.choose': 'speech',
  'speech.download': 'speech',
  'speech.cancelDownload': 'speech',
  // Deleting a model or changing speech settings changes this computer: "Work on threads" governs them.
  'speech.delete': 'work',
  'speech.configure': 'work',
  'speech.upload': 'speech',
  'speech.transcribe': 'speech',
  'speech.speak': 'speech',

  // ---------------------------------------------------------------- Bridge: streams, lists, agent chats, hub
  'bridge.thread.open': 'view',
  'bridge.lists.open': 'view',
  // The method an artifact is for is checked again, with its own class, whenever the artifact is opened or read.
  'bridge.artifacts.open': 'view',
  'chats.send': 'work',
  'chats.cancel': 'work',
  'bridge.dispatch': 'work',

  // ---------------------------------------------------------------- personal bots: `BOT_METHODS`' remote rows
  ...botMethodAccess(),
  // The bots feed and one bot's chat stream, opened by each device for itself (`remoteBotMethods`' one gate).
  'bridge.bots.open': 'bots_use',
  'bridge.bot.open': 'bots_use',

  // ---------------------------------------------------------------- routed: the transport
  ...routed({
    page: 'view',
    // A terminal's stream is held to the terminal switch where it opens and on every record.
    'stream.open': 'view',
    'stream.close': 'view',
    stage: 'work',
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
    'thread.changesSince': 'view',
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
    'threads.inventory': 'view',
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
    'files.stat': 'work',
    'files.search': 'work',
    'files.grep': 'work',
    'editor.folder': 'editor',
    // Asks a person here to turn editor connections on; it changes nothing by itself.
    'editor.ask': 'editor',
    'pty.list': 'terminal',
    'pty.lookup': 'terminal',
    'pty.scrollback': 'terminal',
    'pty.agentRead': 'terminal',
    'pty.isAlive': 'terminal',
    'pty.outputSince': 'terminal',
    // A thread agent's browser: watching it is reading the thread; taking it and using it is work on it.
    'browser.view.get': 'view',
    'browser.view.hold': 'work',
    'browser.view.send': 'work',
    'browser.view.tab': 'work',
    'browser.view.resume': 'work',
    // Files for the page's file picker under the device's hold: work on the thread, as a message's files are.
    'browser.view.files': 'work',
    'pty.bot.isAlive': 'terminal',
    'pty.bot.outputSince': 'terminal'
  }),

  // ---------------------------------------------------------------- routed: chat and changes
  ...routed({
    'orchestrator.send': 'work',
    'orchestrator.steer': 'work',
    'orchestrator.abort': 'work',
    'orchestrator.steerNow': 'work',
    'orchestrator.retry': 'work',
    'orchestrator.retrySetup': 'work',
    'orchestrator.trustSetupFolder': 'work',
    'threads.clearContext': 'work',
    'threads.compact': 'work',
    'threads.stopCompaction': 'work',
    // Setting or continuing a goal starts turns.
    'threads.goal': 'work',
    'orchestrator.answerQuestions': 'work',
    'orchestrator.dismissQuestions': 'work',
    'queue.enqueue': 'work',
    'queue.edit': 'work',
    'queue.reorder': 'work',
    'queue.remove': 'work',
    'queue.promoteToSteer': 'work',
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
    // Legacy name of `threads.archive`, from a computer that runs an older Mousse.
    'threads.settle': 'work',
    'threads.dismissArchiveKept': 'work',
    'threads.delete': 'work',
    'threads.regenerateTitle': 'work',
    'threads.setWorktreeEnabled': 'work',
    'threads.setExpiry': 'work',
    'threads.setHidden': 'work',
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
    'files.write': 'work',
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
    // Local model servers: finding them is a view; connecting one, setting a window or checking tools is work.
    'providers.local.detect': 'view',
    'providers.local.connect': 'work',
    'providers.local.setModel': 'work',
    'providers.local.checkTools': 'work',
    // Settings → Devices of this computer, from another one: viewing it passes for any device this computer serves;
    // changing it needs Full control (`checkNodePolicy`), checked again by `DevicesHost` after any wait.
    'devices.read': 'devices_view',
    'devices.policy': 'devices_full',
    'devices.block': 'devices_full',
    'devices.remove': 'devices_full',
    'devices.workOnThreads': 'devices_full'
  })
})

/**
 * Every stream kind. A Space's streams follow its membership; an artifact's stream is checked again against the
 * method it is for, with that method's class.
 */
export const STREAM_ACCESS: Readonly<Record<StreamKind, AccessClass>> = Object.freeze({
  'node.thread': 'view',
  'node.artifact': 'view',
  'space.meta': 'view',
  'space.channel': 'view',
  'space.thread': 'view',
  'space.private': 'view'
})

/** Every kind of private stream one device opens on another (`routed.stream.open`, and the bot streams). */
export const ROUTED_STREAM_ACCESS: Readonly<Record<PrivateStreamKind, AccessClass>> = Object.freeze({
  thread: 'view',
  lists: 'view',
  // A Git action's progress, for the computer that started it.
  channel: 'view',
  terminal: 'terminal',
  // The bots feed and a bot's chat: held to the bot level and each bot's Devices, never to thread sharing.
  bots: 'bots_use',
  bot: 'bots_use'
})

/** A method with no class counts as work: a device that may only view threads never reaches it. */
export const methodAccess = (method: string): AccessClass =>
  Object.hasOwn(METHOD_ACCESS, method) ? METHOD_ACCESS[method]! : 'work'

/** The classes "Work on threads from this device" governs: off, each is refused. Bot access is not among them. */
export const needsWork = (access: AccessClass): boolean => access === 'work'
