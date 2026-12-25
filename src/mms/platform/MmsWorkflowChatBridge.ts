import { readStarter, type Starter } from '../../shared/accessByPerson'
import { isPermissionMode, type PermissionMode } from '../../shared/permissionMode'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatMode, OrchestratorSendRequest } from '../../shared/types'
import type { WorkflowChatRun } from '../../shared/workflowChat'
import type { WorkflowRunStartParams } from '../../shared/workflowRunPlatform'
import { isPlainObject, stableStringify, WORKFLOW_UUID_PATTERN, type WorkflowRunSnapshot } from '../../shared/workflows'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import type { ThreadDataStore } from '../data/ThreadDataStore'
import { DomainRpcError } from '../protocol/domainRegistry'
import { sha256Utf8 } from '../workflows/hash'
import { WorkflowInvocationError, type WorkflowInvocationResolver } from '../workflows/commands/WorkflowInvocationResolver'
import { WorkflowCommandSyntaxError } from '../../shared/workflows/commandTokenizer'
import type { MmsWorkflowCoordinator } from './MmsWorkflowCoordinator'
import { validateWorkflowRunParams } from '../workflows/runDomainValidation'
import { isBackgroundWorkflowObserved, isBackgroundWorkflowTerminal, WORKFLOW_CHAT_SOURCES, type WorkflowChatSource } from './MmsWorkflowChat'

interface Receipt {
  version: 2
  profileId: string
  threadId: string
  original: string
  digest: string
  title: string
  source: WorkflowChatSource
  /** Who sent the command: the workflow it starts is theirs. */
  starter: Starter
  params: WorkflowRunStartParams
  /** On a command sent before its thread alone had a mode (`savedMode`). */
  permissionMode?: PermissionMode
  integrity: string
}
export interface WorkflowChatExecutor {
  prepare(threadId: string, input: OrchestratorSendRequest, source: WorkflowChatSource, starter: Starter): Promise<OrchestratorSendRequest>
  /** The mode a waiting command was held to before its thread alone had one. */
  savedMode(invocationId: string, threadId: string): PermissionMode | undefined
  execute(invocationId: string, threadId: string, original: string, signal: AbortSignal): Promise<WorkflowChatRun>
  observe(run: WorkflowChatRun, signal: AbortSignal, terminalOnly?: boolean): Promise<{ snapshot: WorkflowRunSnapshot; aborted: boolean }>
}
interface Options {
  profileId: string
  profileRoot: string
  threads: ThreadDataStore
  resolver: WorkflowInvocationResolver
  runs: MmsWorkflowCoordinator
  skillMode(name: string): Promise<ChatMode | undefined>
  /**
   * Whether the queued workflow command was removed from its thread's queue: the run database's record
   * (`MessageQueue.cancelWorkflow`), written with the removal, is the only word on it.
   */
  cancelled(invocationId: string): boolean
}

/** Prepared receipts have no effects. Only a claimed chat turn admits the graph. */
export class MmsWorkflowChatBridge implements WorkflowChatExecutor {
  private readonly root: string
  private readonly canonicalRoot: string
  private preparing: Promise<unknown> = Promise.resolve()
  constructor(private readonly options: Options) {
    this.root = join(options.profileRoot, 'workflow-chat-invocations')
    if (existsSync(this.root) && lstatSync(this.root).isSymbolicLink()) throw new Error('Workflow receipt directory cannot be a symlink')
    mkdirSync(this.root, { recursive: true })
    this.canonicalRoot = realpathSync(this.root)
  }

  prepare(threadId: string, input: OrchestratorSendRequest, source: WorkflowChatSource, starter: Starter): Promise<OrchestratorSendRequest> {
    // The input reference is strictly host-owned and is never accepted from RPC.
    if (input.workflowInvocationId) throw new DomainRpcError('invalid_params', 'A workflow receipt cannot be supplied by a client')
    if (!WORKFLOW_CHAT_SOURCES.includes(source)) throw new DomainRpcError('invalid_params', 'Workflow source is not admitted by the host')
    if (!input.content.startsWith('/')) return Promise.resolve(input)
    const task = this.preparing.then(() => this.prepareSerial(threadId, input, source, starter))
    this.preparing = task.catch(() => undefined)
    return task.catch((error: unknown) => {
      if (error instanceof WorkflowInvocationError) throw new DomainRpcError(error.code, error.message, error.details)
      if (error instanceof WorkflowCommandSyntaxError) throw new DomainRpcError(error.code, error.message, { offset: error.offset })
      throw error
    })
  }

  private async prepareSerial(threadId: string, input: OrchestratorSendRequest, source: WorkflowChatSource, starter: Starter): Promise<OrchestratorSendRequest> {
    this.thread(threadId)
    if (input.requestId && !WORKFLOW_UUID_PATTERN.test(input.requestId)) throw new DomainRpcError('invalid_params', 'Invalid workflow request identity')
    const digest = sha256Utf8(stableStringify({ profileId: this.options.profileId, threadId, content: input.content, mode: input.mode, images: input.images, source }))
    if (input.requestId && existsSync(this.path(input.requestId))) {
      const receipt = this.read(input.requestId, threadId)
      if (receipt.digest !== digest) throw new DomainRpcError('WORKFLOW_CONCURRENCY_CONFLICT', 'This request identity already belongs to a different invocation')
      if (this.options.cancelled(input.requestId)) throw new DomainRpcError('invocation_cancelled', 'This queued workflow was removed; use a new request identity to run it again')
      return { ...input, workflowInvocationId: input.requestId }
    }
    const invocation = await this.options.resolver.resolve(input.content, { profileId: this.options.profileId })
    if (invocation.kind === 'text') return { ...input, content: invocation.text }
    if (invocation.kind === 'builtin') return input
    if (invocation.kind === 'unknown') {
      // Only `/workflow <name>` must name a workflow. Any other `/word` that is no command (`/secform`, a path) goes to
      // the agent as typed.
      if (/^\/workflow(\s|$)/.test(input.content)) throw new DomainRpcError('unknown_command', 'Unknown workflow: /' + invocation.name)
      return input
    }
    if (invocation.kind === 'ambiguous') throw new DomainRpcError('ambiguous_command', 'Choose an explicit namespace: ' + invocation.choices.join(' or '))
    if (invocation.kind === 'skill') {
      const mode = await this.options.skillMode(invocation.name)
      if (!mode) throw new DomainRpcError('skill_unavailable', 'Skill is unavailable in this profile')
      return { ...input, mode }
    }
    if (!input.requestId) throw new DomainRpcError('request_id_required', 'Workflow slash commands require a stable caller requestId')
    if (input.images?.length) throw new DomainRpcError('invalid_arguments', 'Pass workflow attachments through its declared input fields')
    const params: WorkflowRunStartParams = { profileId: this.options.profileId, threadId, definitionId: invocation.definitionId,
      revisionId: invocation.revisionId, requestId: input.requestId, input: invocation.input }
    this.options.runs.validateStart(params)
    this.thread(threadId)
    const body: Omit<Receipt, 'integrity'> = { version: 2, profileId: this.options.profileId, threadId, original: input.content, digest,
      title: invocation.record.compiled.name, source, starter, params }
    const receipt: Receipt = { ...body, integrity: sha256Utf8(stableStringify(body)) }
    atomicWriteJsonSync(this.path(input.requestId), receipt)
    return { ...input, workflowInvocationId: input.requestId }
  }

  savedMode(invocationId: string, threadId: string): PermissionMode | undefined {
    return this.read(invocationId, threadId).permissionMode
  }

  async execute(invocationId: string, threadId: string, original: string, signal: AbortSignal): Promise<WorkflowChatRun> {
    const receipt = this.read(invocationId, threadId)
    if (receipt.original !== original) throw new DomainRpcError('WORKFLOW_CONCURRENCY_CONFLICT', 'Queued workflow content no longer matches its durable receipt')
    if (this.options.cancelled(invocationId)) throw new DomainRpcError('invocation_cancelled', 'The queued workflow was removed')
    if (signal.aborted) throw new DomainRpcError('cancelled', 'Workflow start cancelled before admission')
    const snapshot = await this.options.runs.start(receipt.params, {
      connectionId: (receipt.source === 'remote' || receipt.source === 'schedule' ? receipt.source : 'chat') + ':' + invocationId,
      source: receipt.source,
      starter: readStarter(receipt.starter)
    })
    return { invocationId, profileId: receipt.profileId, threadId, definitionId: receipt.params.definitionId,
      revisionId: receipt.params.revisionId!, runId: snapshot.manifest.runId, title: receipt.title, state: snapshot.manifest.state }
  }

  async observe(run: WorkflowChatRun, signal: AbortSignal, terminalOnly = false): Promise<{ snapshot: WorkflowRunSnapshot; aborted: boolean }> {
    const owner = { profileId: this.options.profileId }
    if (run.profileId !== this.options.profileId || run.threadId !== this.read(run.invocationId, run.threadId).threadId) {
      throw new DomainRpcError('profile_mismatch', 'Workflow observation does not belong to this thread/profile')
    }
    const current = await this.options.runs.runtime.get(run.runId, owner)
    if (current.manifest.runId !== run.runId || current.manifest.profileId !== this.options.profileId) {
      throw new DomainRpcError('profile_mismatch', 'Workflow observation does not belong to this profile')
    }
    const observed = terminalOnly ? isBackgroundWorkflowTerminal : isBackgroundWorkflowObserved
    if (observed(current.manifest.state) || signal.aborted) return { snapshot: current, aborted: signal.aborted }
    return await new Promise((resolve, reject) => {
      let settled = false
      const finish = (snapshot: WorkflowRunSnapshot, aborted: boolean, error?: unknown) => {
        if (settled) return
        settled = true
        subscription.close()
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve({ snapshot, aborted })
      }
      const subscription = this.options.runs.runtime.subscribe(run.runId, owner, (snapshot) => {
        if (snapshot.manifest.runId !== run.runId) return
        if (observed(snapshot.manifest.state)) finish(snapshot, false)
      })
      const onAbort = () => {
        void this.options.runs.runtime.get(run.runId, owner).then(
          (snapshot) => finish(snapshot, true),
          (error) => finish(current, true, error)
        )
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void this.options.runs.runtime.get(run.runId, owner).then((snapshot) => {
        if (observed(snapshot.manifest.state)) finish(snapshot, signal.aborted)
      }, (error) => finish(current, signal.aborted, error))
    })
  }

  private path(id: string): string {
    if (lstatSync(this.root).isSymbolicLink() || realpathSync(this.root) !== this.canonicalRoot) throw new DomainRpcError('invocation_unavailable', 'Workflow receipt directory changed')
    if (!WORKFLOW_UUID_PATTERN.test(id)) throw new DomainRpcError('invalid_params', 'Invalid workflow receipt identity')
    return join(this.root, id + '.json')
  }
  private thread(id: string): void {
    const thread = this.options.threads.getThread(id)
    if (!thread || thread.archivedAt) throw new DomainRpcError('thread_unavailable', 'Workflow thread is unavailable in this profile')
  }
  private read(id: string, threadId: string): Receipt {
    this.thread(threadId)
    const path = this.path(id)
    if (!existsSync(path)) throw new DomainRpcError('invocation_unavailable', 'Workflow invocation receipt is missing')
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw new DomainRpcError('invocation_unavailable', 'Workflow invocation receipt is invalid')
    const descriptor = openSync(path, 'r')
    let receipt: Receipt
    try {
      const opened = fstatSync(descriptor)
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new DomainRpcError('invocation_unavailable', 'Workflow receipt changed while opening')
      const bytes = Buffer.alloc(2 * 1024 * 1024 + 1)
      let count = 0
      while (count < bytes.length) {
        const n = readSync(descriptor, bytes, count, bytes.length - count, null)
        if (!n) break
        count += n
      }
      if (count === bytes.length) throw new DomainRpcError('invocation_unavailable', 'Workflow receipt exceeds its bound')
      const decoded: unknown = JSON.parse(bytes.subarray(0, count).toString('utf8'))
      if (!isPlainObject(decoded) || !isPlainObject(decoded.params)) throw new DomainRpcError('invocation_unavailable', 'Workflow receipt is invalid')
      receipt = decoded as unknown as Receipt
      this.path(id)
      const after = lstatSync(path)
      if (after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino) throw new DomainRpcError('invocation_unavailable', 'Workflow receipt changed while reading')
    } catch (error) {
      if (error instanceof DomainRpcError) throw error
      throw new DomainRpcError('invocation_unavailable', 'Workflow receipt is not readable')
    } finally { closeSync(descriptor) }
    const { integrity, ...body } = receipt
    if (typeof integrity !== 'string' || !/^[a-f0-9]{64}$/.test(integrity) || sha256Utf8(stableStringify(body)) !== integrity) throw new DomainRpcError('invocation_unavailable', 'Workflow receipt integrity check failed')
    if (receipt.version !== 2 || receipt.profileId !== this.options.profileId || receipt.threadId !== threadId || receipt.params?.profileId !== this.options.profileId || receipt.params.threadId !== threadId || receipt.params.requestId !== id) throw new DomainRpcError('profile_mismatch', 'Workflow receipt does not belong to this thread/profile')
    validateWorkflowRunParams('workflowRuns.start', receipt.params)
    if (!receipt.params.revisionId || receipt.params.draft || !WORKFLOW_CHAT_SOURCES.includes(receipt.source) || typeof receipt.title !== 'string' || receipt.title.length > 120 || !/^[a-f0-9]{64}$/.test(receipt.digest) || (receipt.permissionMode !== undefined && !isPermissionMode(receipt.permissionMode))) throw new DomainRpcError('invocation_unavailable', 'Invalid workflow invocation receipt')
    return receipt
  }
}
