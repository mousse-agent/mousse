import { KEEP_AWAKE_CAPABILITY } from '../../shared/keepAwake'
import { BOT_TELLING_CAPABILITY } from '../../shared/bots/personal/telling'
import { IMAGE_MAX_DATA_CHARS, MESSAGE_IMAGES_MAX_DATA_CHARS, MESSAGE_MAX_IMAGES } from '../../shared/imageLimits'
/**
 * Versioned MMS local protocol envelopes (transport-independent).
 * No Electron imports.
 */

import type { Thread, ThreadListVersion } from '../../shared/types'
import { EXTENSION_PANEL_EVENT_MAX_BYTES, EXTENSION_PANEL_SNAPSHOT_MAX_BYTES } from '../../shared/extensions/types'

export const MMS_PROTOCOL_CHUNK_CAPABILITY = 'envelope-chunks.v1'
/**
 * The client may send a request larger than one frame as envelope chunks (the same `envelope_chunk` frames the
 * service sends), up to `MMS_PROTOCOL_MAX_INBOUND_ENVELOPE_BYTES`. A client sends chunks only to a service that
 * advertised this, so an older service never receives one.
 */
export const MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY = 'envelope-chunks-inbound.v1'
export const MMS_PROTOCOL_CHUNK_BYTES = 256 * 1024
/** One envelope the service sends a client in chunks. */
export const MMS_PROTOCOL_MAX_ENVELOPE_BYTES = 32 * 1024 * 1024
/**
 * One request a client sends the service in chunks: a message with the most images it may carry (80 MiB as base64,
 * about 107 MiB) and its text, with room for the JSON around them.
 */
export const MMS_PROTOCOL_MAX_INBOUND_ENVELOPE_BYTES = 128 * 1024 * 1024
/**
 * Bytes of chunked requests the service holds while they arrive, across all connections: two full requests. A transfer
 * that would take more closes its connection, so what arrives in chunks stays bounded however many clients send.
 */
export const MMS_PROTOCOL_MAX_INBOUND_IN_FLIGHT_BYTES = 2 * MMS_PROTOCOL_MAX_INBOUND_ENVELOPE_BYTES
/** Version 3 uses the single archive method and omits retired daemon RPCs and rollout flags. */
export const MMS_PROTOCOL_VERSION = 3
export const MMS_PROTOCOL_MAX_FRAME_BYTES = 4 * 1024 * 1024 // 4 MiB
export const MMS_PROTOCOL_DEFAULT_REQUEST_TIMEOUT_MS = 60_000
/** Interactive provider login waits for browser consent or pasted credentials. */
export const MMS_PROTOCOL_LOGIN_TIMEOUT_MS = 15 * 60_000
/** Agent turns legitimately run longer than the default control-request timeout. */
export const MMS_PROTOCOL_ORCHESTRATOR_SEND_TIMEOUT_MS = 30 * 60_000
/** Git mutations can wait on hooks, credential helpers or a slow remote; Git itself decides when they are stuck. */
export const MMS_PROTOCOL_GIT_OPERATION_TIMEOUT_MS = 30 * 60_000
/** How long `/compact` waits for a runtime's own compaction; after it the compaction stops and the full history stays. */
export const CONTEXT_COMPACTION_TIME_LIMIT_MS = 5 * 60_000
/**
 * `threads.compact` answers once the compaction ended, which the service limits to `CONTEXT_COMPACTION_TIME_LIMIT_MS`
 * plus Mousse's own cut when the runtime's failed. The caller waits that long and a little more, so it never gives up
 * on a compaction that is still running.
 */
export const MMS_PROTOCOL_COMPACT_TIMEOUT_MS = CONTEXT_COMPACTION_TIME_LIMIT_MS + 2 * 60_000
export const MMS_PROTOCOL_REPLAY_RING_SIZE = 512
/**
 * The most a profile's replay ring holds, by its size estimate. Past it the oldest events leave, and a client that
 * needed them sees a gap and takes a fresh snapshot. A subscribe replays at most 1 MiB anyway (half the outbound
 * backlog), so this only bounds what a client that fell a little behind can catch up on.
 */
export const MMS_PROTOCOL_REPLAY_RING_BYTES = 8 * 1024 * 1024
export const MMS_PROTOCOL_MAX_PENDING_REQUESTS = 64
/**
 * A window opens a thread at its newest messages (`thread.snapshot` with `newest`), and a whole transcript sent as an
 * event (`thread.messages` that is not `partial`) carries only that many of the newest too, with `earlier` naming the
 * rest: a long thread's window keeps the page it shows and loads older messages as it scrolls back.
 */
export const MMS_TRANSCRIPT_NEWEST_MESSAGES = 200
/** Per-connection outbound write backlog before disconnecting a slow client. */
export const MMS_PROTOCOL_MAX_OUTBOUND_QUEUED_BYTES = 2 * 1024 * 1024 // 2 MiB
export const MMS_PROTOCOL_MAX_ID_LENGTH = 128
export const MMS_PROTOCOL_MAX_METHOD_LENGTH = 96
export const MMS_PROTOCOL_MAX_TEXT_LENGTH = 512 * 1024
export const MMS_PROTOCOL_MAX_OWNER_TOKEN_LENGTH = 256
export const MMS_PROTOCOL_MAX_ORDERED_IDS = 10_000
export const MMS_PROTOCOL_MAX_IMAGES = MESSAGE_MAX_IMAGES
/** Base64 characters in one image. A request past one frame goes in chunks (`MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY`). */
export const MMS_PROTOCOL_MAX_IMAGE_DATA_CHARS = IMAGE_MAX_DATA_CHARS
/** Base64 characters in all of one message's images. */
export const MMS_PROTOCOL_MAX_MESSAGE_IMAGE_DATA_CHARS = MESSAGE_IMAGES_MAX_DATA_CHARS

/**
 * `bridge` is a person on another of the user's computers. The daemon assigns it to a routed call
 * (`OwnerRoutes`); a client can never say it in a hello, and it is never `gui`, so everything that
 * is only for a window on this computer (files panel, direct saves) refuses it.
 */
export type ProtocolClientType = 'cli' | 'gui' | 'bridge' | 'test' | 'unknown'

export type EnvelopeKind =
  | 'hello'
  | 'hello_ok'
  | 'hello_err'
  | 'req'
  | 'res'
  | 'event'
  | 'error'
  | 'connection_event'

export interface ProtocolHello {
  kind: 'hello'
  protocolVersion: number
  ownerToken: string
  clientType: ProtocolClientType
  clientBuild?: string
  requestedCapabilities?: string[]
}

export interface ProtocolHelloOk {
  kind: 'hello_ok'
  protocolVersion: number
  serverVersion?: string
  serverBuild?: string
  instanceId: string
  capabilities: string[]
  globalSequence: number
}

export interface ProtocolHelloErr {
  kind: 'hello_err'
  code: string
  message: string
}

export interface ProtocolRequest {
  kind: 'req'
  id: string
  method: string
  params?: unknown
}

export interface ProtocolResponse {
  kind: 'res'
  id: string
  ok: boolean
  result?: unknown
  error?: ProtocolErrorBody
}

export type ProtocolErrorBody = import('../../shared/errors').AppErrorShape

export interface ProtocolEvent {
  kind: 'event'
  sequence: number
  type: string
  threadId?: string
  profileId?: string
  epoch?: number
  data: unknown
  ts: string
}

/** An event this daemon sends: its type is declared (`PROTOCOL_EVENT_REFS`). A client reads `type` as any string. */
export type DaemonProtocolEvent = ProtocolEvent & { type: ProtocolEventType }

/**
 * What a connection event can carry: MCP sign-in, the live output of the Git action this socket started,
 * and extension panel traffic for the one window holding a panel's attachment lease (`extension.panelCommand` opens,
 * focuses or closes a panel; `extension.panelEvent` carries a live event from the extension's MCP server to the attached panel).
 */
export type ProtocolConnectionEventType =
  | 'mcp.auth-url'
  | 'git.operation'
  | 'speech.remote.progress'
  | 'extension.panelCommand'
  | 'extension.panelEvent'
  | 'groups.watch'
  | 'browser.host.message'
export const PROTOCOL_CONNECTION_EVENT_TYPES: readonly ProtocolConnectionEventType[] = [
  'mcp.auth-url',
  'git.operation',
  'speech.remote.progress',
  'extension.panelCommand',
  'extension.panelEvent',
  // A change to a Group this window watches (`GroupWatchEvent`).
  'groups.watch',
  // Local MMS -> Electron main browser host request/cancel lane (never replayed).
  'browser.host.message'
]

/**
 * Data of `extension.panelCommand` (`ExtensionPanelCommand`), `extension.panelEvent` (`ExtensionPanelEvent`) and the
 * profile-sequenced `extensions.changed` (`ExtensionsChangedEventData`).
 */
export type { ExtensionPanelCommand, ExtensionPanelEvent, ExtensionsChangedEventData } from '../../shared/extensions/types'

/** Granted to every session: it may receive `git.operation` events for the Git actions it starts. */
export const GIT_OPERATIONS_CAPABILITY = 'git.operations.v1'

/**
 * Asked for by a window that binds the first message of a chat made for it (`Thread.firstSendPending`) to the settings
 * it shows. The service refuses such a window's unbound first send as a lost update ("send it again"), and an older
 * window's as one it cannot make ("update Mousse").
 */
export const FIRST_SEND_BINDING_CAPABILITY = 'threads.firstSendBinding.v1'

/**
 * Granted to every session by a service that makes and deletes incognito chats (`threads.create` with `incognito`,
 * `Thread.incognito`, issue #3164). An older service ignores the flag and keeps the chat as an ordinary one, so a window
 * offers Incognito only when its connection was granted this.
 */
export const INCOGNITO_THREADS_CAPABILITY = 'threads.incognito.v1'

/**
 * Asked for by a window that applies `threads.row`: a change to one thread is sent as that thread's row (or its
 * removal), with the list version it belongs to, instead of the whole list. A session without it is sent the whole
 * list (`threads.updated`) for every such change, as before.
 */
export const THREAD_ROWS_CAPABILITY = 'threads.rows.v1'

/**
 * Asked for by a client that merges a `thread.messages` list marked `partial` (the rows a turn changed) into what it
 * holds. A session without it reads every list as the whole transcript, and is sent the thread's newest page instead.
 */
export const PARTIAL_MESSAGES_CAPABILITY = 'thread.messages.partial.v1'

/**
 * `threads.row`'s data: the changed thread's row as the list has it now, or `removed` when it left the list (or became
 * a personal bot's), and the version of the list snapshot it was read from (`ThreadListVersion`).
 */
export interface ThreadRowEventData {
  thread?: Thread
  removed?: string
  version: ThreadListVersion
}

/** One authenticated socket's live display lane. Never sequenced or replayed. */
export interface ProtocolConnectionEvent {
  kind: 'connection_event'
  type: ProtocolConnectionEventType
  profileId: string
  profileEpoch: number
  data: unknown
}
export const MMS_PROTOCOL_MAX_CONNECTION_EVENT_BYTES = 64 * 1024
/**
 * An extension panel event: its payload (`EXTENSION_PANEL_EVENT_MAX_BYTES`) and an optional snapshot
 * (`EXTENSION_PANEL_SNAPSHOT_MAX_BYTES`), with room for the envelope.
 */
export const MMS_PROTOCOL_MAX_EXTENSION_PANEL_EVENT_BYTES = EXTENSION_PANEL_EVENT_MAX_BYTES + EXTENSION_PANEL_SNAPSHOT_MAX_BYTES + 16 * 1024
/** The largest connection event of a type. */
export function maxConnectionEventBytes(type: ProtocolConnectionEventType): number {
  if (type === 'extension.panelEvent' || type === 'extension.panelCommand') return MMS_PROTOCOL_MAX_EXTENSION_PANEL_EVENT_BYTES
  return MMS_PROTOCOL_MAX_CONNECTION_EVENT_BYTES
}

export interface ProtocolTransportError {
  kind: 'error'
  code: string
  message: string
}

export interface ProtocolEnvelopeChunk {
  kind: 'envelope_chunk'
  transferId: string
  index: number
  totalBytes: number
  data: string
}

export type ProtocolEnvelope =
  | ProtocolEnvelopeChunk
  | ProtocolHello
  | ProtocolHelloOk
  | ProtocolHelloErr
  | ProtocolRequest
  | ProtocolResponse
  | ProtocolEvent
  | ProtocolTransportError
  | ProtocolConnectionEvent

/**
 * Allowlisted methods Phase 2–5 (full GUI/CLI local protocol).
 * Remote/HTTP is out of scope.
 */
export const PROTOCOL_METHODS = [
  'applets.get', 'applets.state.get', 'applets.state.save', 'applets.export', 'applets.picture',
  'meetings.start', 'meetings.append', 'meetings.pause', 'meetings.resume', 'meetings.transcribe', 'meetings.interrupt',
  'meetings.finish', 'meetings.get', 'meetings.list', 'meetings.active',
  'meetings.audio.append', 'meetings.audio.read', 'meetings.audio.delete',
  'health',
  'capabilities',
  'projects.list',
  'chatReferences.resolve',
  'refs.threadLink',
  'refs.openThread',
  'projects.open',
  'projects.identity',
  'projects.remove',
  'projects.rename',
  'projects.pin',
  'projects.reorder',
  'projects.trustGitSettings',
  'projects.icon',
  'projects.setIcon',
  'projects.setSettings',
  'projects.quickActions',
  'quickActions.list',
  'projects.setPath',
  'appearance.wallpaperImport',
  'appearance.wallpaperImportBytes',
  'appearance.wallpaperRead',
  'appearance.wallpaperSaveCopy',
  'threads.list',
  'threads.get',
  'threads.create',
  'threads.delete',
  'threads.rename',
  'threads.pin',
  'threads.setHidden',
  'threads.setMute',
  'threads.setHide',
  'threads.archive',
  'threads.dismissArchiveKept',
  'threads.focus',
  'bots.focus',
  'bots.remote.list',
  'bots.remote.file',
  'bots.remote.fileInfo',
  'bots.remote.files',
  'threads.remote.browserView',
  'threads.remote.browserControl',
  'bots.remote.browserView',
  'bots.remote.browserControl',
  'bots.remote.webPicture',
  'bots.transfer',
  'bots.remote.applet',
  'bots.remote.appletState',
  'bots.remote.offerSend',
  'bots.remote.offerState',
  'bots.remote.grantOpen',
  'bots.remote.grantEnd',
  'bots.remote.grantState',
  'bots.marks.list',
  'bots.marks.set',
  'threads.markSeen',
  'threads.reorder',
  'threads.search',
  'threads.regenerateTitle',
  'threads.clearContext',
  'threads.compact',
  'threads.stopCompaction',
  'threads.noteHeard',
  'threads.voiceAnswer',
  'threads.setModel',
  'threads.setWorktreeEnabled',
  'threads.setExpiry',
  'threads.approvalRules',
  'threads.senders',
  'threads.clearApprovalRules',
  'threads.approvalRequests',
  'thread.snapshot',
  'thread.messages',
  'thread.messageImage',
  'thread.replyImage',
  'thread.attachedFile',
  'thread.keepFile',
  'thread.handedFile',
  'thread.handedFileStates',
  'orchestrator.send',
  'orchestrator.sendAccepted',
  'computers.threadFiles',
  'orchestrator.abort',
  'orchestrator.steer',
  'orchestrator.retry',
  'orchestrator.retrySetup',
  'orchestrator.trustSetupFolder',
  'orchestrator.isTurnActive',
  'orchestrator.contextUsage',
  'runs.list',
  'runs.get',
  'runs.events',
  'runs.wait',
  'runs.effects',
  'runs.credentials',
  'runs.transfers',
  'runs.resumeNow',
  'runs.cancelPause',
  'threads.goal',
  'threads.chainHold',
  'thread.fork',
  'thread.mergeBack',
  'orchestrator.answerQuestions',
  'orchestrator.dismissQuestions',
  'orchestrator.pendingQuestions',
  'subagents.list',
  'subagents.stopAll',
  'subagents.fork',
  'subagents.attachTakeaway',
  'subagents.cancelTakeaway',
  'threads.backgroundWork',
  'threads.stopBackground',
  'queue.list',
  'queue.enqueue',
  'queue.edit',
  'queue.reorder',
  'queue.remove',
  'queue.promoteToSteer',
  'queue.interrupt',
  'queue.resolveUncertain',
  'agents.list',
  'agents.stop',
  'workspace.getStatus',
  'workspace.restore',
  'workspace.discardPendingChanges',
  'editor.folder',
  'actions.list',
  'actions.sweepRetention',
  'actions.configureRetention',
  'actions.pin',
  'actions.getAffectedFiles',
  'actions.undoLatest',
  'actions.revertCode',
  'actions.redo',
  'actions.fork',
  'actions.activateBranch',
  'operations.get',
  'operations.abort',
  'operations.recover',
  'publish.start',
  'publish.status',
  'tasks.list',
  'tasks.create',
  'tasks.update',
  'pty.list',
  'pty.create',
  'pty.write',
  'pty.resize',
  'pty.kill',
  'pty.detach',
  'pty.isAlive',
  'pty.lookup',
  'pty.agentRead',
  'pty.outputSince',
  'pty.bot.create',
  'pty.bot.write',
  'pty.bot.resize',
  'pty.bot.kill',
  'pty.bot.isAlive',
  'pty.bot.outputSince',
  'activity.get',
  'activity.snapshot',
  'stats.usage',
  'stats.lineEdits',
  'stats.recordManualEdits',
  'scheduled.list',
  'scheduled.get',
  'scheduled.create',
  'scheduled.update',
  'scheduled.delete',
  'scheduled.pause',
  'scheduled.resume',
  'scheduled.run',
  'scheduled.status',
  'scheduled.settings.get',
  'scheduled.settings.set',
  'scheduled.extend',
  'scheduled.webhook.enable',
  'scheduled.webhook.rotate',
  'scheduled.webhook.disable',
  'scheduled.webhook.deliveries',
  'mcp.listServers',
  'mcp.listTools',
  'mcp.testServer',
  'mcp.authenticate',
  'mcp.restartServer',
  'mcp.getConfigSources',
  'mcp.writeCursorConfig',
  'mcp.openConfigIntent',
  'skills.list',
  'skills.read',
  'skills.refresh',
  'skills.openFolderIntent',
  'settings.get',
  'settings.set',
  'ownerAddress.set',
  'ownerAddress.shown',
  'settings.getOptions',
  'settings.titleOptions',
  'providers.getUsage',
  'providers.getSubscriptionUsage',
  'providers.usageSlots',
  'providers.limitTrends',
  'providers.watchUsage',
  'usage.history',
  'links.preview',
  'providers.getUsageFor',
  'providers.useLimitReset',
  'providers.setUsageProxyKey',
  'providers.clearUsageProxyKey',
  'providers.speechConnections',
  'providers.setSpeechKey',
  'providers.refreshSpeechModels',
  'providers.synthesizeSpeech',
  'providers.transcribeAudio',
  // Harness gateway: instance snapshots and commands. Long operations return an operation id
  // and report through `providers.operation` events.
  'providers.snapshots',
  'providers.events',
  // The devices paired with a computer and what each may do there (`shared/access.ts`): this one's, or with `node` another's.
  'deviceAccess.list',
  'deviceAccess.ends',
  'deviceAccess.set',
  'deviceAccess.setBots',
  'deviceAccess.setBot',
  'deviceAccess.remove',
  'deviceAccess.activity',
  'deviceAccess.clearRules',
  // How another computer (`node`) is connected to its devices: routed there, never answered here.
  'devices.read',
  'devices.way',
  'devices.answer',
  'devices.ask',
  'devices.update',
  'devices.updateStatus',
  'providers.instances.add',
  'providers.instances.setSecret',
  'providers.instances.remove',
  'providers.instances.configure',
  'providers.instances.setEnabled',
  'providers.instances.install',
  'providers.instances.removeInstall',
  'providers.instances.cancelInstall',
  'providers.instances.update',
  'providers.instances.signIn',
  'providers.instances.respondSignIn',
  'providers.instances.signOut',
  'providers.instances.recheck',
  'providers.instances.vendorSettings',
  'providers.instances.setVendorSetting',
  'providers.instances.modelRoute',
  'providers.instances.setModelRoute',
  'providers.instances.addPreview',
  'providers.instances.computerSignIns',
  'providers.instances.refreshModels',
  'providers.instances.refreshAllModels',
  'providers.instances.setModelPrefs',
  'providers.instances.move',
  'providers.registry.search',
  'providers.catalog.addOptions',
  // Local model servers (Add provider → Local models): detection on request, connect, a model's window, the tool check.
  'providers.local.detect',
  'providers.local.connect',
  'providers.local.setModel',
  'providers.local.checkTools',
  'webTools.getCredentialStatus',
  'webTools.setApiKey',
  'webTools.clearApiKey',
  'workspace.getStatus',
  'workspace.restore',
  'actions.list',
  'actions.sweepRetention',
  'actions.configureRetention',
  'actions.pin',
  'actions.getAffectedFiles',
  'actions.undoLatest',
  'actions.revertCode',
  'actions.redo',
  'actions.fork',
  'actions.activateBranch',
  'operations.get',
  'operations.abort',
  'operations.recover',
  'publish.status',
  'publish.start',
  'storage.policy',
  'storage.configure',
  'storage.worktreeFolder',
  'storage.setWorktreeFolder',
  'storage.spareWorktrees',
  'storage.setSpareWorktrees',
  'storage.removeSpareWorktree',
  'storage.cleanup.run',
  'storage.worktrees',
  'storage.worktrees.restore',
  'storage.worktrees.trim',
  'storage.worktrees.keepReady',
  'storage.worktrees.forget',
  'storage.worktrees.remove',
  'storage.usage',
  'storage.browserPartitions',
  'storage.archivedFiles',
  'storage.removeArchivedFiles',
  'files.list',
  'files.read',
  'files.save',
  'files.root',
  'files.drives',
  'files.readAsset',
  'files.search',
  'files.follow',
  'files.grep',
  'git.status',
  'git.heads',
  'git.diff',
  'review.files',
  'review.file',
  'review.turnFile',
  'git.log',
  'git.branches',
  'git.diffStats',
  'git.lastCommitMessage',
  'git.checkUpstream',
  'git.checkout',
  'git.commit',
  'git.suggestCommitMessage',
  'git.push',
  'git.stage',
  'git.unstage',
  'git.discard',
  'git.fetch',
  'git.pull',
  'git.abortInProgress',
  'git.continueInProgress',
  'git.createBranch',
  'git.renameBranch',
  'git.deleteBranch',
  'git.init',
  'git.cancelOperation',
  'git.changes',
  'git.include',
  'git.undoLastCommit',
  'git.revert',
  'git.restoreReverted',
  'git.revertedList',
  'github.status',
  'github.createRepository',
  'github.cloneRepository',
  'pullRequests.get',
  'pullRequests.detail',
  'pullRequests.view',
  'issues.view',
  'pullRequests.choices',
  'pullRequests.checkLog',
  'pullRequests.files',
  'pullRequests.file',
  'pullRequests.commits',
  'pullRequests.guide',
  'pullRequests.cancelGuide',
  'pullRequests.change',
  'pullRequests.draft',
  'pullRequests.create',
  'pullRequests.merge',
  'pullRequests.close',
  'pullRequests.baseBranches',
  'pullRequests.mergeMethod',
  'pullRequests.link',
  'pullRequests.unlink',
  'pullRequests.list',
  'repository.list',
  'pullRequests.resolve',
  'pullRequests.startThread',
  'pullRequests.pushTarget',
  'pullRequests.watch',
  'pullRequests.watchStatus',

  'daemon.shutdown',
  'events.subscribe',
  'gui.devtoolsPoll',
  'gui.devtoolsRespond'
] as const

export type ProtocolMethod = (typeof PROTOCOL_METHODS)[number]

export const PROTOCOL_CAPABILITIES = [
  INCOGNITO_THREADS_CAPABILITY,
  KEEP_AWAKE_CAPABILITY,
  BOT_TELLING_CAPABILITY,
  MMS_PROTOCOL_CHUNK_CAPABILITY,
  MMS_PROTOCOL_INBOUND_CHUNK_CAPABILITY,
  'errors.v1',
  'health',
  'projects',
  'threads',
  'orchestrator',
  'queue',
  'agents',
  'tasks',
  'pty',
  'questions',
  'scheduled',
  'mcp',
  'skills',
  'settings',
  'providers',
  'events',
  'devgui',
  'profiles-v1',
  GIT_OPERATIONS_CAPABILITY
] as const

/** Every event a daemon raises to its clients (`EventRing.push`); an event that is not here does not compile. */
export type ProtocolEventType =
  | 'thread.message-appended'
  | 'net.updated'
  | 'bots.changed'
  | 'bots.message'
  | 'bots.activity'
  | 'bots.reply'
  | 'bots.usage'
  | 'run.event'
  | 'run.stop-requested'
  | 'run.steer-accepted'
  | 'run.interrupted-on-boot'
  | 'projects.updated'
  | 'threads.updated'
  | 'threads.row'
  | 'threads.touched'
  | 'pullRequests.updated'
  | 'files.changed'
  | 'thread.title-generation-failed'
  | 'subagents.updated'
  | 'thread.backgroundWork'
  | 'thread.freshness'
  | 'thread.message'
  | 'thread.message-updated'
  | 'thread.messages'
  | 'queue.updated'
  | 'turn.started'
  | 'turn.completed'
  | 'turn.interrupted'
  | 'turn.aborted'
  | 'turn.paused'
  | 'turn.steered'
  | 'connection.failed'
  | 'activity'
  | 'activity.snapshot'
  | 'agents.updated'
  | 'tasks.updated'
  | 'agent.spawned'
  | 'questions.pending'
  | 'questions.cleared'
  | 'secrets.requests.changed'
  | 'secrets.shares.changed'
  | 'computerUse.setupRequest.changed'
  | 'computerUse.driver.changed'
  | 'secrets.changed'
  | 'pty.data'
  | 'pty.exit'
  | 'pty.used'
  | 'pty.created'
  | 'scheduled.updated'
  | 'scheduled.status'
  | 'scheduled.runEnded'
  | 'stats.lineEdits.updated'
  | 'meetings.activeChanged'
  | 'voiceLearning.changed'
  | 'voice.ask'
  | 'settings.changed'
  | 'providers.install-event'
  | 'providers.snapshots'
  | 'providers.operation'
  | 'providers.usage'
  | 'mcp.changed'
  | 'extensions.changed'
  | 'quickActions.updated'
  | 'applets.stateSaved'
  | 'ui.open-path'
  | 'ui.notify'
  | 'server.shutdown'
  | 'turn.state'
  | 'bots.tell'
  | 'actions.updated'
  | 'workspace.updated'
  | 'updates.remote.changed'
  | 'power.activeRuns'
  | 'diagnostics.memory.notice'
  | 'diagnostics.memory.state'
  | 'diagnostics.memory.collect'
