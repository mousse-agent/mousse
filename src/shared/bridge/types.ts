import type {
  NodeId,
  RpcId,
  StreamDescriptor,
  StreamHead,
  RpcArtifactRef,
  NetErrorCode
} from '../net'
import type { AgentExecutionBudget } from '../agents/execution'
import type { UsageAgentId, UsageHistoryRange } from '../usageHistory'
import { IMAGE_MAX_DATA_CHARS, INLINE_IMAGE_MIME_TYPES, MESSAGE_MAX_IMAGES, REMOTE_MESSAGE_IMAGES_MAX_DATA_CHARS } from '../imageLimits'
export interface BridgeEntityRef {
  nodeId: NodeId
  entityId: string
}
export interface BridgeDispatchInput {
  repoId: string
  baseCommit: string
  agent: string
  prompt: string
  limits: AgentExecutionBudget
  inputBundle?: RpcArtifactRef
  fetch?: boolean
  push?: boolean
}
/** Images per message, as for local sends (`shared/imageLimits.ts`). */
export const REMOTE_MAX_ATTACHMENTS = MESSAGE_MAX_IMAGES
/** Base64 characters in one staged chunk; keeps each request well inside one 64 KiB frame. */
export const REMOTE_ATTACHMENT_CHUNK_CHARS = 48 * 1024
/**
 * Base64 characters in one staged image: as for local sends, within what one message to a thread on another computer
 * carries (`shared/imageLimits.ts`), so no image is staged that its message would refuse.
 */
export const REMOTE_ATTACHMENT_MAX_CHARS = Math.min(IMAGE_MAX_DATA_CHARS, REMOTE_MESSAGE_IMAGES_MAX_DATA_CHARS)
/** The image types a remote send stages: those every provider takes inline (`INLINE_IMAGE_MIME_TYPES`), as the service's validators require. */
export const REMOTE_ATTACHMENT_MIME = new RegExp(`^(${INLINE_IMAGE_MIME_TYPES.join('|')})$`)
/** A remote send or queued message: text, optional chat mode, and images staged with `attachments.stage`. */
export interface BridgeChatInput {
  threadId: string
  content: string
  mode?: string | { type: 'skill'; skillId: string }
  attachments?: string[]
}
export interface BridgeRemoteParams {
  'projects.list': Record<string, never>
  'threads.list': {
    projectId?: string
  }
  'threads.get': {
    threadId: string
  }
  'threads.search': {
    query: string
    limit?: number
  }
  'thread.snapshot': {
    threadId: string
  }
  /** A phone's page of the messages before `before` (the `earlier.before` of a snapshot or of the previous page). */
  'thread.messages': {
    threadId: string
    before: string
    limit?: number
  }
  /** One page of a reply too large for one RPC reply (`{ paged }`), held for a minute for the caller that got it. */
  'reply.page': {
    id: string
    index: number
  }
  'threads.create': {
    name: string
    projectId?: string
    worktreeEnabled?: boolean
    /** The caller's own project the thread is started from; stored on the thread for the caller. */
    startedFromProjectId?: string
  }
  'projects.match': {
    /** Root commits of the source repository (1 to 256). */
    roots: string[]
    /** Normalized remotes of the source repository, as `portableRepository` lists them. */
    remotes?: string[]
  }
  'projects.open': {
    /** Absolute path of an existing directory on the receiving machine. */
    path: string
  }
  'threads.rename': {
    threadId: string
    name: string
  }
  'threads.pin': {
    threadId: string
    pinned: boolean
  }
  'threads.archive': {
    threadId: string
    archived: boolean
    /** Stop and archive: archives a thread that still runs something, stopping it, instead of refusing (`thread_busy`). */
    force?: boolean
  }
  /** Legacy: `threads.archive` under its old name, still accepted from a phone or computer that runs an older Mousse. */
  'threads.settle': {
    threadId: string
    settled: boolean
  }
  'orchestrator.send': BridgeChatInput
  'queue.enqueue': BridgeChatInput
  'queue.list': {
    threadId: string
  }
  'queue.remove': {
    threadId: string
    itemId: string
  }
  'queue.reorder': {
    threadId: string
    /** Queued message ids in their new order. */
    orderedIds: string[]
  }
  'queue.promoteToSteer': {
    threadId: string
    itemId: string
  }
  'quickActions.list': {
    threadId: string
  }
  'composer.options': {
    threadId?: string
    /** A new chat's project there (its id there): its skills are offered too. Ignored with `threadId`. */
    projectId?: string
  }
  'threads.setModel': {
    threadId: string
    /** The model as its agent lists it; the reasoning level is `effort`. */
    model: { instanceId?: string; llmProvider?: string; model: string; effort?: string }
  }
  'attachments.stage': {
    /** Caller-chosen id the send names in `attachments`. */
    upload: string
    index: number
    total: number
    name: string
    mimeType: string
    /** One slice of the image's base64. */
    data: string
  }
  'orchestrator.steer': {
    threadId: string
    run: RpcId
    text: string
  }
  'orchestrator.abort': {
    threadId: string
    run: RpcId
  }
  'orchestrator.isTurnActive': {
    threadId: string
  }
  'orchestrator.contextUsage': {
    threadId: string
  }
  'orchestrator.pendingQuestions': {
    threadId: string
  }
  'orchestrator.answerQuestions': {
    threadId: string
    requestId: string
    answers: Record<string, string | string[]>
    /** Images staged with `attachments.stage`, by the id of the question each answers. */
    attachments?: Record<string, string[]>
  }
  'orchestrator.dismissQuestions': {
    threadId: string
    requestId: string
  }
  'storage.usage': Record<string, never>
  'usage.history': { range: UsageHistoryRange; timeZone?: string; agent?: UsageAgentId }
  'usage.limits': Record<string, never>
  'bridge.thread.open': {
    threadId: string
  }
  'bridge.artifacts.open': {
    forRpcId: RpcId
    forMethod: 'bridge.dispatch'
  }
  'bridge.dispatch': BridgeDispatchInput
}
export type BridgeMethod = keyof BridgeRemoteParams
export interface BridgeThreadOpenResult {
  descriptor: StreamDescriptor
  head: StreamHead
}
export interface BridgeHubRequestOptions {
  id?: RpcId
  idem?: string
  deadlineMs?: number
}
/** Options for `bridge.hub.create`: the request options plus how the new thread is set up. */
export interface BridgeHubCreateOptions extends BridgeHubRequestOptions {
  /** Run the thread in its own git worktree on the target machine. */
  worktreeEnabled?: boolean
  /** This machine's project the thread is started from, so every device can list it there. */
  startedFromProjectId?: string
}
export type BridgeHubRequestState =
  'prepared' | 'unknown' | 'completed' | 'failed' | 'cancelRequested'
export interface BridgeHubRequestStatus {
  id: RpcId
  original: RpcId
  target: NodeId
  method: BridgeMethod
  state: BridgeHubRequestState
  /** The thread a chat method named, so a client can find the run of one thread after a reload. */
  threadId?: string
  /** Set while this computer is waiting for the target's answer; a restart leaves an unfinished request without it. */
  running?: boolean
  createdAt: number
  updatedAt: number
  error?: NetErrorCode
}
export const BRIDGE_HUB_LOCAL_METHODS = [
  'bridge.hub.projects',
  'bridge.hub.threads',
  'bridge.hub.get',
  'bridge.hub.search',
  'bridge.hub.create',
  'bridge.hub.openProject',
  'bridge.hub.matchProject',
  'bridge.hub.composerOptions',
  'bridge.hub.setModel',
  'bridge.hub.stageAttachment',
  'bridge.hub.send',
  'bridge.hub.steer',
  'bridge.hub.abort',
  'bridge.hub.questions',
  'bridge.hub.attach',
  'bridge.hub.detach',
  'bridge.hub.dispatch',
  'bridge.hub.result',
  'bridge.hub.cancel',
  'bridge.hub.requests',
  'bridge.hub.storage',
  'bridge.hub.usageHistory',
  'bridge.hub.usageLimits'
] as const
export type BridgeHubLocalMethod = (typeof BRIDGE_HUB_LOCAL_METHODS)[number]
/** Trusted local ingress uses the already authenticated network capability. */
export const BRIDGE_HUB_LOCAL_CAPABILITY = 'net.v1'
export interface BridgeHubLocalParams {
  'bridge.hub.projects': {
    target: NodeId
  }
  'bridge.hub.threads': {
    target: NodeId
    projectId?: string
  }
  'bridge.hub.get': {
    ref: BridgeEntityRef
  }
  'bridge.hub.search': {
    target: NodeId
    query: string
    limit?: number
  }
  'bridge.hub.create': {
    target: NodeId
    name: string
    projectId?: string
    options?: BridgeHubCreateOptions
  }
  'bridge.hub.openProject': {
    target: NodeId
    /** Absolute path of an existing directory on the target machine. */
    path: string
    options?: BridgeHubRequestOptions
  }
  /** Which project on the target is the same Git repository; resolves `{ projectId }` or `{}`. */
  'bridge.hub.matchProject': BridgeRemoteParams['projects.match'] & {
    target: NodeId
    options?: BridgeHubRequestOptions
  }
  /** The models, modes and skills the target's composer offers (`composer.options`). */
  'bridge.hub.composerOptions': {
    target: NodeId
    threadId?: string
    projectId?: string
    options?: BridgeHubRequestOptions
  }
  'bridge.hub.setModel': {
    ref: BridgeEntityRef
    model: BridgeRemoteParams['threads.setModel']['model']
    options?: BridgeHubRequestOptions
  }
  /** One base64 slice of an image the next `bridge.hub.send` names in `attachments`. */
  'bridge.hub.stageAttachment': BridgeRemoteParams['attachments.stage'] & {
    target: NodeId
    options?: BridgeHubRequestOptions
  }
  'bridge.hub.send': {
    ref: BridgeEntityRef
    content: string
    /** Chat mode for this message, as `orchestrator.send` takes it. */
    mode?: BridgeChatInput['mode']
    /** Upload ids staged with `bridge.hub.stageAttachment`. */
    attachments?: string[]
    options?: BridgeHubRequestOptions
  }
  'bridge.hub.steer': {
    ref: BridgeEntityRef
    run: RpcId
    text: string
    options?: BridgeHubRequestOptions
  }
  'bridge.hub.abort': {
    ref: BridgeEntityRef
    run: RpcId
    options?: BridgeHubRequestOptions
  }
  /** The questions and approvals the thread is waiting on (`orchestrator.pendingQuestions`); resolves `{ pending }`. */
  'bridge.hub.questions': {
    ref: BridgeEntityRef
  }
  'bridge.hub.attach': {
    ref: BridgeEntityRef
  }
  'bridge.hub.detach': {
    ref: BridgeEntityRef
  }
  'bridge.hub.dispatch': {
    target: NodeId
    input: BridgeDispatchInput
    options?: BridgeHubRequestOptions
  }
  'bridge.hub.result': {
    id: RpcId
  }
  'bridge.hub.cancel': {
    id: RpcId
  }
  'bridge.hub.requests': {
    target?: NodeId
  }
  'bridge.hub.storage': {
    target: NodeId
  }
  'bridge.hub.usageHistory': {
    target: NodeId
    range: UsageHistoryRange
    timeZone?: string
    agent?: UsageAgentId
  }
  /** The other computer's current provider limits, by account (`usage.limits`). */
  'bridge.hub.usageLimits': {
    target: NodeId
  }
}
export type BridgeHubThreadEvent = import('./display').BridgeDisplayPart
export const BRIDGE_HUB_THREAD_EVENT = 'bridge.hub.thread'
