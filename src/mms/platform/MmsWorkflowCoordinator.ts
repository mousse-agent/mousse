import { workflowApprovalEffects } from '../../shared/workflows/permissionMode'
import type { PermissionMode } from '../../shared/permissionMode'
import { ResourceLifecycleError } from '../lifecycle/ResourceLifecycleStore'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExecutionContext, ExecutionPolicyLayer } from '../../shared/execution/types'
import { isPlainObject, isWorkflowWorkingDirectory, stableStringify, WORKFLOW_UUID_PATTERN, type CompiledGraph, type CompiledWorkflow, type StartWorkflowRequest, type WorkflowExecutionAdapters, type WorkflowRunManifest, type WorkflowRunSnapshot, type WorkflowWorkingDirectory, type WorkspaceExecutionRoot } from '../../shared/workflows'
import type { WorkflowRunStartParams } from '../../shared/workflowRunPlatform'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { executionThreadId, type ThreadDataStore } from '../data/ThreadDataStore'
import type { ProjectManager } from '../data/ProjectManager'
import { ApprovalService } from '../execution/ApprovalService'
import { CancellationRegistry } from '../execution/CancellationRegistry'
import { ExecutionPolicyService } from '../execution/ExecutionPolicyService'
import { FileArtifactStore } from '../execution/ArtifactStore'
import { isConfiguredSandbox } from '../execution/SandboxAdapter'
import { DomainRpcError } from '../protocol/domainRegistry'
import { isWorkflowRevisionCurrent, resolveOwnedThreadWorkspace, resolveScriptWorkingDirectory } from '../workspace/WorkflowWorkspace'
import { inheritChildAdmission } from '../workflows/engine/childAdmission'
import { WorkflowRunService } from '../workflows/engine/WorkflowRunService'
import { sha256Utf8 } from '../workflows/hash'
import { checkBundleRelativePath, isInsideRoot } from '../workflows/pathSafety'
import type { WorkflowRegistry, WorkflowRecordSnapshot } from '../workflows/registry/WorkflowRegistry'
import type { WorkflowRunAdmission, WorkflowRunDomainServices } from '../workflows/registerRunMethods'
import { workflowJsonSchemaValidator } from '../workflows/schema/boundedJsonSchema'
import { workflowStepAnswer, workflowStepAsks, type WorkflowStepAsk } from '../workflows/workflowAsks'
import type { HeldAsk, SettleResult } from '../orchestrator/UserQuestionService'
import type { UserQuestionAnswers } from '../../shared/types'
import { WORKFLOW_EXECUTION_BINDINGS_MAX_BYTES, type WorkflowExecutionBindings } from '../../shared/workflows/executionBindings'

interface AdmissionRecord {
  version: 1
  profileId: string
  digest: string
  /** Detects partial/corrupt changes to host-prepared policy, pins, and ownership fields. */
  recordDigest?: string
  executionKey?: string
  threadName: string
  request: StartWorkflowRequest
}
export interface MmsWorkflowCoordinatorOptions {
  profileId: string
  profileRoot: string
  threads: ThreadDataStore
  projects: ProjectManager
  registry: WorkflowRegistry
  adapters?: WorkflowExecutionAdapters
  installationPolicy?: (record: WorkflowRecordSnapshot, projectId?: string) => Promise<ExecutionPolicyLayer>
  /** The mode a run started without one is held to: its thread's mode, fixed from here on, else the mode new threads start in. */
  defaultPermissionMode?: (threadId?: string, projectId?: string) => PermissionMode
  /**
   * Whether the thread is an incognito chat or a thread of one (`OrchestratorService.isIncognito`): no workflow starts on
   * it, since its inputs would be kept (the admission record, the run store) after the chat is deleted.
   */
  incognitoThread?: (threadId: string) => boolean
  prepareExecution?: (request: StartWorkflowRequest, record: WorkflowRecordSnapshot) => Promise<{
    bindings: WorkflowExecutionBindings
    installationPolicy: ExecutionPolicyLayer
  }>
  prepareChildAdmission?: (request: StartWorkflowRequest, parent: WorkflowRunManifest, record: WorkflowRecordSnapshot) => Promise<{
    executionBindings: WorkflowExecutionBindings
    installationPolicy: ExecutionPolicyLayer
    runPolicy?: ExecutionPolicyLayer
  }>
  onError?: (runId: string, error: unknown) => void
  /** A run ended, however it did, child runs included. May tell of one more than once. */
  onEnded?: (runId: string) => void
  /** The steps of the run that wait for a person now, told each time they may have changed; none once it ended. */
  onAsks?: (runId: string, asks: HeldAsk[]) => void
}

const ADAPTER_FOR_NODE: Record<string, keyof WorkflowExecutionAdapters> = {
  agent: 'agent', instruction: 'agent', tool: 'tool', 'mcp-tool': 'mcp', 'load-skill': 'skill',
  'browser-session': 'browser', 'browser-observe': 'browser', 'browser-action': 'browser', 'browser-extract': 'browser', 'browser-task': 'browser'
}
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

/** One lifecycle per profile; durable admission never derives authority from the renderer. */
export class MmsWorkflowCoordinator implements WorkflowRunDomainServices {
  readonly profileId: string
  readonly runtime: WorkflowRunService
  readonly approvals: ApprovalService
  readonly cancellation = new CancellationRegistry()
  readonly policy = new ExecutionPolicyService()
  private readonly adapters: WorkflowExecutionAdapters
  private readonly admissionRoot: string
  private readonly canonicalAdmissionRoot: string
  private readonly subscriptions = new Map<string, { close(): void }>()
  private readonly wakeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly latest = new Map<string, WorkflowRunSnapshot>()
  private readonly scheduledWork = new Set<Promise<void>>()
  private readonly parentNudges = new Set<string>()
  private admissions: Promise<unknown> = Promise.resolve()
  private recovery?: Promise<void>
  private disposed = false
  private activeAdmissions = 0

  constructor(private readonly options: MmsWorkflowCoordinatorOptions) {
    this.profileId = options.profileId
    if (options.registry.profileId !== this.profileId) throw new Error('Workflow registry profile mismatch')
    this.admissionRoot = join(options.profileRoot, 'workflow-admissions')
    if (existsSync(this.admissionRoot) && lstatSync(this.admissionRoot).isSymbolicLink()) throw new Error('Workflow admission directory cannot be a symlink')
    mkdirSync(this.admissionRoot, { recursive: true })
    this.canonicalAdmissionRoot = realpathSync(this.admissionRoot)
    this.approvals = new ApprovalService(options)
    this.adapters = {
      ...options.adapters,
      workspace: {
        kind: 'workspace',
        readAuthorizedFile: (path, context) => this.readWorkspaceFile(path, context),
        isRevisionCurrent: (revision, context) => isWorkflowRevisionCurrent(
          { profileId: this.profileId, threads: this.options.threads, projects: this.options.projects }, context, revision),
        resolveWorkingDirectory: (request) => this.resolveWorkingDirectory(request)
      },
      artifacts: new FileArtifactStore(options)
    }
    this.runtime = new WorkflowRunService({
      ...options,
      policy: this.policy,
      cancellation: this.cancellation,
      adapters: this.adapters,
      prepareChildAdmission: (request, parent, child) => this.prepareChildAdmission(request, parent, child),
      onDeferredDriverSettled: (snapshot) => this.track(this.afterDeferredDriverSettled(snapshot).catch((error) => this.options.onError?.(snapshot.manifest.runId, error)))
    })
  }

  /** Trusted composition only. Existing run policy snapshots still cap adapter authority. */
  configureAdapters(adapters: Pick<WorkflowExecutionAdapters, 'agent' | 'tool' | 'mcp' | 'skill' | 'browser'>): void {
    this.assertActive()
    Object.assign(this.adapters, adapters)
  }

  startRecovery(): Promise<void> {
    this.assertActive()
    if (!this.recovery) this.recovery = this.recover()
    return this.recovery
  }

  /** Side-effect-free command preflight before storing a queued invocation. */
  validateStart(params: WorkflowRunStartParams): void {
    this.assertActive()
    if (params.profileId !== this.profileId) throw new DomainRpcError('profile_mismatch', 'Workflow profile mismatch')
    this.assertNotIncognito(params.threadId)
    const definition = this.resolveDefinition(params)
    this.preflight(definition.compiled)
    const input = workflowJsonSchemaValidator.validateData(definition.compiled.inputSchema, params.input)
    if (!input.ok) throw new DomainRpcError('invalid_input', input.diagnostics[0]?.message ?? 'Workflow input is invalid')
    const thread = params.threadId ? this.options.threads.getThread(params.threadId) : undefined
    if (params.threadId && (!thread || thread.archivedAt)) throw new DomainRpcError('thread_unavailable', 'Workflow thread is unavailable')
    const projectId = params.projectId ?? thread?.projectId
    if (thread && thread.projectId !== projectId) throw new DomainRpcError('project_mismatch', 'Workflow project must match its thread')
    if (projectId && !this.options.projects.getProject(projectId)) throw new DomainRpcError('project_unavailable', 'Workflow project is unavailable')
  }

  async start(params: WorkflowRunStartParams, admission: WorkflowRunAdmission): Promise<WorkflowRunSnapshot> {
    this.assertNotIncognito(params.threadId)
    if (params.threadId) {
      if (!this.options.threads.getThread(params.threadId)) throw new DomainRpcError('thread_unavailable', 'Workflow thread is unavailable')
      this.options.threads.assertThreadAdmission(params.threadId)
    }
    this.activeAdmissions += 1
    try { return await this.startOwned(params, admission) }
    finally { this.activeAdmissions -= 1 }
  }

  /** Refuses a run bound to an incognito chat or a thread of one (`incognitoThread`), before anything of it is written. */
  private assertNotIncognito(threadId: string | undefined): void {
    if (threadId && this.options.incognitoThread?.(threadId))
      throw new DomainRpcError('invalid_params', 'This is an incognito chat: it is deleted when you leave it, so it cannot run workflows.')
  }

  /**
   * Cancels every workflow run started on one of `taskIds` that has not ended, one waiting for input or an approval
   * included: an incognito chat's delete (`IncognitoThreadReaper`), which such a run would otherwise refuse for good
   * (`assertLifecycleIdle`). Parents go first; a child run its parent's cancel already ended is left as it is.
   */
  async cancelForThreads(taskIds: ReadonlySet<string>, reason: string): Promise<void> {
    if (!taskIds.size || this.disposed) return
    const runs = (await this.runtime.list({ profileId: this.profileId }))
      .filter((run) => taskIds.has(run.threadId) && !TERMINAL.has(run.state))
      .sort((a, b) => Number(Boolean(a.parentRunId)) - Number(Boolean(b.parentRunId)))
    for (const run of runs) {
      try {
        await this.runtime.cancel(run.runId, { profileId: this.profileId }, reason)
      } catch (error) {
        this.options.onError?.(run.runId, error)
      }
    }
  }

  assertLifecycleIdle(taskIds: ReadonlySet<string>): void {
    if (this.activeAdmissions || this.scheduledWork.size || [...this.latest.values()].some((run) =>
      taskIds.has(run.manifest.threadId) && !TERMINAL.has(run.manifest.state))) {
      throw new ResourceLifecycleError('busy', 'Cannot trash thread: workflow admission, execution, or a wait is active')
    }
  }

  private async startOwned(params: WorkflowRunStartParams, admission: WorkflowRunAdmission): Promise<WorkflowRunSnapshot> {
    this.assertActive()
    if (params.profileId !== this.profileId || !WORKFLOW_UUID_PATTERN.test(params.requestId)) throw new DomainRpcError('profile_mismatch', 'Workflow admission identity is invalid')
    await this.startRecovery()
    // The MMS installation lease owns this profile. Serialize async preparation
    // in that process; atomic durable records survive a process replacement.
    const started = this.admissions.then(() => this.admit(params, admission))
    this.admissions = started.catch(() => undefined)
    return started
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const timer of this.wakeTimers.values()) clearTimeout(timer)
    this.wakeTimers.clear()
    for (const subscription of this.subscriptions.values()) subscription.close()
    this.subscriptions.clear()
    await Promise.allSettled([...this.scheduledWork])
    await this.admissions
    await this.recovery?.catch(() => undefined)
    await this.runtime.shutdown()
  }

  private async admit(params: WorkflowRunStartParams, admission: WorkflowRunAdmission): Promise<WorkflowRunSnapshot> {
    this.assertActive()
    const path = this.admissionPath(params.requestId)
    const digest = sha256Utf8(stableStringify({ params, source: admission.source }))
    let record: AdmissionRecord
    if (existsSync(path)) {
      record = this.readAdmission(params.requestId)
      if (record.version !== 1 || record.profileId !== this.profileId || record.digest !== digest || record.request.requestId !== params.requestId) throw new DomainRpcError('WORKFLOW_CONCURRENCY_CONFLICT', 'This request identity was already used for a different workflow invocation')
      const existing = (await this.runtime.list({ profileId: this.profileId })).find((run) => run.requestId === params.requestId)
      if (existing && !this.options.threads.getThread(record.request.threadId)) throw new DomainRpcError('thread_unavailable', 'The original workflow thread was removed; start a new run explicitly')
    } else {
      const definition = this.resolveDefinition(params)
      this.preflight(definition.compiled)
      const input = workflowJsonSchemaValidator.validateData(definition.compiled.inputSchema, params.input)
      if (!input.ok) throw new DomainRpcError('invalid_input', input.diagnostics[0]?.message ?? 'Workflow input is invalid')
      const thread = params.threadId ? this.options.threads.getThread(params.threadId) : undefined
      if (params.threadId && (!thread || thread.id !== params.threadId || thread.archivedAt)) throw new DomainRpcError('thread_unavailable', 'The selected thread is unavailable in this profile')
      const projectId = params.projectId ?? thread?.projectId
      if (thread && thread.projectId !== projectId) throw new DomainRpcError('project_mismatch', 'Workflow project must match its thread')
      if (projectId && !this.options.projects.getProject(projectId)) throw new DomainRpcError('project_unavailable', 'The selected project is unavailable in this profile')
      const executionKey = thread ? undefined : this.profileId + '/workflow/' + params.requestId
      const permissionMode = admission.permissionMode ?? this.options.defaultPermissionMode?.(params.threadId, projectId)
      const base = this.options.installationPolicy ? await this.options.installationPolicy(definition, projectId) : this.defaultPolicy()
      // The run's steps ask or run by the mode it is held to (#338).
      const installationPolicy = permissionMode ? { ...base, approvalEffects: workflowApprovalEffects(permissionMode) } : base
      this.assertActive()
      record = {
        version: 1, profileId: this.profileId, digest, executionKey, threadName: ('Workflow: ' + definition.compiled.name).slice(0, 120),
        request: {
          profileId: this.profileId, threadId: thread?.id ?? executionThreadId(executionKey!), projectId,
          requestId: params.requestId, actor: { kind: 'workflow', definitionId: definition.definitionId, definitionRevision: definition.semanticHash },
          source: admission.source, starter: admission.starter, definitionId: definition.definitionId,
          ...(params.draft ? { expectedDraftSemanticHash: definition.semanticHash } : { revisionId: definition.semanticHash }),
          input: structuredClone(params.input), installationPolicy,
          ...(permissionMode ? { permissionMode } : {}),
          runPolicy: {
            allowedCapabilities: definition.compiled.permissions,
            maxElapsedMs: definition.compiled.limits.timeoutMs,
            maxArtifactBytes: definition.compiled.limits.maxArtifactBytes
          }
        }
      }
      if (this.options.prepareExecution) {
        const prepared = await this.options.prepareExecution(record.request, definition)
        this.assertActive()
        if (prepared.bindings.profileId !== this.profileId || Buffer.byteLength(JSON.stringify(prepared.bindings), 'utf8') > WORKFLOW_EXECUTION_BINDINGS_MAX_BYTES) throw new DomainRpcError('invalid_input', 'Workflow execution bindings exceed their profile or size boundary')
        record.request.executionBindings = structuredClone(prepared.bindings)
        record.request.installationPolicy = prepared.installationPolicy
      }
      // Persist the chosen thread and policy before either thread creation or
      // engine admission. Retrying cannot resolve a newly published head.
      this.admissionPath(params.requestId)
      record.recordDigest = this.admissionRecordDigest(record)
      if (Buffer.byteLength(JSON.stringify(record, null, 2), 'utf8') >= 16 * 1024 * 1024) throw new DomainRpcError('invalid_input', 'Workflow admission exceeds 16 MiB')
      atomicWriteJsonSync(path, record)
    }
    this.assertActive()
    if (record.executionKey) this.options.threads.ensureExecutionThread(record.executionKey, record.threadName, record.request.projectId, undefined, { permissionMode: record.request.permissionMode })
    this.ownedScope(record.request)
    const snapshot = await this.runtime.admit(record.request)
    await this.watch(snapshot.manifest.runId)
    return snapshot
  }

  private resolveDefinition(params: WorkflowRunStartParams): WorkflowRecordSnapshot {
    const row = this.options.registry.list().find((item) => item.source === 'profile' && item.id === params.definitionId && !item.archived && item.enabled)
    if (!row) throw new DomainRpcError('workflow_unavailable', 'Workflow is unavailable in this profile')
    const revisionId = params.revisionId ?? row.headRevisionId
    if (!params.draft && !revisionId) throw new DomainRpcError('stale_revision', 'Publish a workflow revision before running it from the library')
    const record = params.draft ? this.options.registry.get(params.definitionId) : this.options.registry.getRevision(params.definitionId, revisionId!)
    if (!record || (params.draft && record.semanticHash !== params.expectedDraftSemanticHash)) throw new DomainRpcError('stale_revision', 'The workflow revision changed or is unavailable')
    if (!record.compiled.runnable) throw new DomainRpcError('invalid_input', record.compiled.diagnostics.find((item) => item.severity === 'error')?.message ?? 'Workflow is not runnable')
    return record
  }

  private admissionPath(requestId: string): string {
    if (!WORKFLOW_UUID_PATTERN.test(requestId)) throw new DomainRpcError('invalid_input', 'Invalid workflow admission identity')
    if (lstatSync(this.admissionRoot).isSymbolicLink() || realpathSync(this.admissionRoot) !== this.canonicalAdmissionRoot) throw new DomainRpcError('invocation_unavailable', 'Workflow admission directory changed')
    return join(this.admissionRoot, requestId + '.json')
  }

  private readAdmission(requestId: string): AdmissionRecord {
    const path = this.admissionPath(requestId), limit = 16 * 1024 * 1024
    const before = lstatSync(path)
    if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw new DomainRpcError('invocation_unavailable', 'Workflow admission is not a bounded regular file')
    const descriptor = openSync(path, 'r')
    try {
      const opened = fstatSync(descriptor)
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > limit) throw new DomainRpcError('invocation_unavailable', 'Workflow admission changed while opening')
      const bytes = Buffer.alloc(opened.size + 1)
      let count = 0
      while (count < bytes.length) {
        const read = readSync(descriptor, bytes, count, bytes.length - count, null)
        if (!read) break
        count += read
      }
      if (count !== opened.size) throw new DomainRpcError('invocation_unavailable', 'Workflow admission changed while reading')
      const decoded: unknown = JSON.parse(bytes.subarray(0, count).toString('utf8'))
      if (!isPlainObject(decoded) || !isPlainObject(decoded.request) || typeof decoded.request.threadId !== 'string' || !isPlainObject(decoded.request.installationPolicy)) throw new DomainRpcError('invocation_unavailable', 'Workflow admission record is malformed')
      const record = decoded as unknown as AdmissionRecord
      if (
        typeof record.recordDigest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(record.recordDigest) ||
        this.admissionRecordDigest(record) !== record.recordDigest
      ) throw new DomainRpcError('invocation_unavailable', 'Workflow admission record failed its integrity check')
      this.admissionPath(requestId)
      const after = lstatSync(path)
      if (after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size) throw new DomainRpcError('invocation_unavailable', 'Workflow admission changed while reading')
      return record
    } catch (error) {
      if (error instanceof DomainRpcError) throw error
      throw new DomainRpcError('invocation_unavailable', 'Workflow admission record is not readable')
    } finally { closeSync(descriptor) }
  }

  private admissionRecordDigest(record: AdmissionRecord): string {
    const { recordDigest: _recordDigest, ...content } = record
    return sha256Utf8(stableStringify(content))
  }

  private preflight(compiled: CompiledWorkflow): void {
    const visit = (graph: CompiledGraph): void => {
      for (const node of graph.nodes) {
        if (node.type === 'script' && node.config.executionMode === 'sandboxed' && !this.adapters.sandbox) {
          throw new DomainRpcError('executor_unavailable', 'No sandbox execution adapter is configured for node ' + node.id)
        }
        if (node.type === 'script' && node.config.workingDirectory === 'profile-sandbox' && !isConfiguredSandbox(this.adapters.sandbox)) {
          throw new DomainRpcError('executor_unavailable', 'profile-sandbox is unavailable: no supported isolation backend is configured for node ' + node.id)
        }
        const adapter = ADAPTER_FOR_NODE[node.type]
        if (adapter && !this.adapters[adapter]) throw new DomainRpcError('executor_unavailable', 'No ' + adapter + ' execution adapter is configured for node ' + node.id)
        for (const nested of Object.values(node.subgraphs ?? {})) visit(nested)
      }
    }
    visit(compiled.graph)
  }

  private defaultPolicy(): ExecutionPolicyLayer {
    return {
      allowedTools: ['workflow.node', 'workflow.script', 'workflow.approval', ...(this.adapters.agent ? ['workflow.agent'] : []), ...(this.adapters.browser ? ['workflow.browser'] : [])],
      allowedCapabilities: ['script.trusted-local', 'human.input', 'human.approval', 'workspace.read', 'artifact.write', ...(this.adapters.agent ? ['model.invoke'] : []), ...(this.adapters.skill ? ['skill.load'] : [])],
      allowedEffects: ['pure', 'read', 'write', 'external', 'unknown'],
      approvalEffects: workflowApprovalEffects('ask')
    }
  }

  private ownedScope(context: Pick<ExecutionContext, 'profileId' | 'threadId' | 'projectId'>): string | undefined {
    this.assertActive()
    if (context.profileId !== this.profileId) throw new DomainRpcError('profile_mismatch', 'Workflow context belongs to another profile')
    this.options.threads.assertThreadAdmission(context.threadId)
    const thread = this.options.threads.getThread(context.threadId)
    if (!thread || thread.id !== context.threadId || thread.archivedAt || thread.projectId !== context.projectId) throw new DomainRpcError('thread_unavailable', 'Workflow thread ownership changed')
    const project = context.projectId ? this.options.projects.getProject(context.projectId) : undefined
    if (context.projectId && !project) throw new DomainRpcError('project_unavailable', 'Workflow project was removed')
    return project?.path
  }

  private async resolveWorkingDirectory(request: {
    workingDirectory: WorkflowWorkingDirectory
    context: ExecutionContext
    stagingDir: string
    signal: AbortSignal
  }): Promise<WorkspaceExecutionRoot> {
    this.assertActive()
    this.ownedScope(request.context)
    if (!isWorkflowWorkingDirectory(request.workingDirectory)) {
      throw new DomainRpcError('invalid_input', 'script.workingDirectory must be thread-workspace, run-staging, or profile-sandbox')
    }
    const resolved = await resolveScriptWorkingDirectory({
      owner: { profileId: this.profileId, threads: this.options.threads, projects: this.options.projects },
      workingDirectory: request.workingDirectory,
      context: request.context,
      stagingDir: request.stagingDir,
      sandboxRoot: isConfiguredSandbox(this.adapters.sandbox) ? this.adapters.sandbox.workspaceRoot : undefined,
      signal: request.signal
    })
    this.ownedScope(request.context)
    if (request.workingDirectory === 'thread-workspace' && resolved.acquireMutationLease) {
      const acquire = resolved.acquireMutationLease
      return {
        ...resolved,
        acquireMutationLease: async (signal) => {
          const lease = await acquire(signal)
          let released = false
          return {
            ...lease,
            readAuthorizedFile: (path) => {
              if (released) throw new Error('Workflow file input writer lease was released')
              return this.readWorkspaceFile(path, request.context, resolved.cwd)
            },
            release: () => { released = true; lease.release() }
          }
        }
      }
    }
    return resolved
  }

  private async readWorkspaceFile(relativePath: string, context: ExecutionContext, leasedRoot?: string): Promise<{ bytes: Uint8Array; name: string }> {
    this.ownedScope(context)
    const root = leasedRoot ?? (await resolveOwnedThreadWorkspace(
      { profileId: this.profileId, threads: this.options.threads, projects: this.options.projects },
      context
    )).cwd
    this.ownedScope(context)
    const checked = checkBundleRelativePath(relativePath)
    if (!checked.ok) throw new DomainRpcError('invalid_input', checked.reason)
    const rootReal = realpathSync(root)
    let target = rootReal
    for (const segment of checked.segments) {
      target = join(target, segment)
      if (lstatSync(target).isSymbolicLink()) throw new DomainRpcError('invalid_input', 'Workflow file inputs cannot follow symbolic links')
    }
    const before = lstatSync(target)
    if (!before.isFile() || !isInsideRoot(rootReal, realpathSync(target))) throw new DomainRpcError('invalid_input', 'Workflow file input must be a regular project file')
    const handle = await open(target, 'r')
    try {
      const opened = await handle.stat()
      if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile() || opened.size > 16 * 1024 * 1024) throw new DomainRpcError('invalid_input', 'Workflow file input changed or exceeds 16 MiB')
      const buffer = Buffer.alloc(Math.min(opened.size + 1, 16 * 1024 * 1024 + 1))
      let offset = 0
      while (offset < buffer.length) {
        const read = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (read.bytesRead === 0) break
        offset += read.bytesRead
      }
      if (offset > opened.size || !isInsideRoot(rootReal, realpathSync(target))) throw new DomainRpcError('invalid_input', 'Workflow file input changed while reading')
      this.ownedScope(context)
      return { bytes: buffer.subarray(0, offset), name: checked.relativePath }
    } finally { await handle.close() }
  }

  private async recover(): Promise<void> {
    const runs = await this.runtime.list({ profileId: this.profileId })
    for (const run of runs) {
      if (this.disposed) return
      if (TERMINAL.has(run.state)) {
        if (run.parentRunId) this.track(this.nudgeParent(run.runId).catch((error) => this.options.onError?.(run.runId, error)))
        continue
      }
      await this.watch(run.runId)
      const parentDriving = run.parentRunId
        ? runs.some((candidate) => candidate.runId === run.parentRunId && ['queued', 'running'].includes(candidate.state))
        : false
      if (parentDriving || !['queued', 'running'].includes(run.state)) continue
      try {
        this.ownedScope(run)
        await this.runtime.resume(run.runId, { profileId: this.profileId, deferExecution: true })
      } catch (error) { this.options.onError?.(run.runId, error) }
    }
  }

  private async watch(runId: string): Promise<void> {
    if (this.disposed || this.subscriptions.has(runId)) return
    this.subscriptions.set(runId, this.runtime.subscribe(runId, { profileId: this.profileId }, (snapshot) => this.scheduleWake(snapshot)))
    this.scheduleWake(await this.runtime.get(runId, { profileId: this.profileId }))
  }

  private scheduleWake(snapshot: WorkflowRunSnapshot, notBefore = 0): void {
    const { runId, state, parentRunId } = snapshot.manifest
    this.latest.set(runId, snapshot)
    const previous = this.wakeTimers.get(runId)
    if (previous) clearTimeout(previous)
    this.wakeTimers.delete(runId)
    if (!this.disposed) this.showAsks(snapshot)
    if (this.disposed || TERMINAL.has(state)) {
      this.subscriptions.get(runId)?.close()
      this.subscriptions.delete(runId)
      this.latest.delete(runId)
      if (parentRunId) this.track(this.nudgeParent(runId).catch((error) => this.options.onError?.(runId, error)))
      return
    }
    for (const wait of snapshot.pendingWaits ?? []) {
      if (!wait.childRunId) continue
      this.track(this.watch(wait.childRunId).catch((error) => this.options.onError?.(wait.childRunId!, error)))
      const child = this.latest.get(wait.childRunId)
      if (child) this.armWake(child, notBefore)
    }
    // Decided while another step of the run held it (or as the service stopped): the run goes on from the decision now.
    if (state.startsWith('waiting-') && snapshot.pendingWaits?.some((wait) => wait.approvalId && !wait.childRunId && this.approvals.get(wait.approvalId, this.profileId)?.consumedAt)) {
      this.track(this.runtime.resume(runId, { profileId: this.profileId, deferExecution: true }).then(() => undefined, (error) => this.takeFailed(runId, error)))
    }
    this.armWake(snapshot, notBefore)
  }

  /** A decision made while another step holds the run waits for that step (`scheduleWake`): not an error. */
  private takeFailed(runId: string, error: unknown): void {
    if (!(error instanceof Error && error.message.includes('is leased by pid'))) this.options.onError?.(runId, error)
  }

  private showAsks(snapshot: WorkflowRunSnapshot): void {
    const { runId, threadId } = snapshot.manifest
    this.options.onAsks?.(runId, workflowStepAsks(snapshot, (id) => this.approvals.get(id, this.profileId)).map((ask) => ({
      requestId: ask.requestId,
      threadId,
      questions: [ask.question],
      settle: (answers) => this.settleAsk(runId, ask, answers)
    })))
  }

  /** What a person answered on the card, taken by the run as the CLI's answer is; `null` refuses the step, or stops a run that asks. */
  private settleAsk(runId: string, ask: WorkflowStepAsk, answers: UserQuestionAnswers | null): SettleResult {
    if (this.disposed) return { ok: false, reason: 'unknown' }
    const owner = { profileId: this.profileId, deferExecution: true }
    const answer = String(answers?.[ask.question.id] ?? '')
    // A request the run could not take shows again.
    const act = (work: Promise<unknown>): void => this.track(work.then(() => undefined, async (error) => {
      this.takeFailed(runId, error)
      this.scheduleWake(await this.runtime.get(runId, owner))
    }).catch((error) => this.options.onError?.(runId, error)))
    if (ask.approvalId) {
      const { approvalId } = ask
      if (answers && answer !== 'allow' && answer !== 'refuse') throw new DomainRpcError('invalid_input', 'Pick Allow or Refuse')
      const approved = answer === 'allow'
      const before = this.approvals.get(approvalId, this.profileId)
      if (!before || before.revokedAt) return { ok: false, reason: 'cancelled' }
      if (before.consumedAt) return { ok: false, reason: 'already_answered', decision: before.decision === 'approved' ? 'allow' : 'reject' }
      act(this.runtime.approve(runId, owner, { approvalId, approved, actorId: 'person' }))
      return { ok: true, decision: approved ? 'allow' : 'reject' }
    }
    if (!answers) {
      act(this.runtime.cancel(runId, owner, 'stopped at a question'))
      return { ok: true }
    }
    act(this.runtime.answer(runId, owner, { instanceKey: ask.instanceKey, data: workflowStepAnswer(ask.schema, answer) }))
    return { ok: true }
  }

  private armWake(snapshot: WorkflowRunSnapshot, notBefore = 0): void {
    const { runId } = snapshot.manifest
    const previous = this.wakeTimers.get(runId)
    if (previous) clearTimeout(previous)
    this.wakeTimers.delete(runId)
    const wakeAt = this.ownedDeadline(snapshot)
    if (!wakeAt) return
    const at = Date.parse(wakeAt)
    if (!Number.isFinite(at)) { this.options.onError?.(runId, new Error('Invalid workflow wake time')); return }
    const timer = setTimeout(() => {
      this.wakeTimers.delete(runId)
      this.track(this.wake(runId).catch((error) => this.options.onError?.(runId, error)))
    }, Math.max(5, Math.min(2_147_000_000, Math.max(at, notBefore) - Date.now())))
    timer.unref()
    this.wakeTimers.set(runId, timer)
  }

  private ownedDeadline(snapshot: WorkflowRunSnapshot): string | undefined {
    if (snapshot.manifest.state !== 'waiting-condition' || !snapshot.wakeAt) return undefined
    if (!snapshot.manifest.parentRunId) return snapshot.wakeAt
    const parent = this.latest.get(snapshot.manifest.parentRunId)
    const mirrored = parent?.pendingWaits?.find((wait) =>
      wait.childRunId === snapshot.manifest.runId && wait.instanceKey === snapshot.manifest.parentInstanceKey
    )?.wakeAt
    if (mirrored === snapshot.wakeAt) return undefined
    return snapshot.wakeAt
  }

  private async wake(runId: string): Promise<void> {
    if (this.disposed) return
    const current = await this.runtime.get(runId, { profileId: this.profileId })
    if (current.manifest.state !== 'waiting-condition') return
    this.ownedScope(current.manifest)
    try {
      const next = await this.runtime.tick(runId, { profileId: this.profileId, deferExecution: true })
      this.scheduleWake(next)
    } catch (error) {
      // Another admitted control request can briefly own the same durable lease.
      // Re-read state before retrying; cancellation or a changed wait wins.
      if (error instanceof Error && error.message.includes('is leased by pid')) {
        this.scheduleWake(await this.runtime.get(runId, { profileId: this.profileId }), Date.now() + 250)
        return
      }
      throw error
    }
  }

  private async afterDeferredDriverSettled(snapshot: WorkflowRunSnapshot): Promise<void> {
    if (this.disposed) return
    for (const wait of snapshot.pendingWaits ?? []) {
      if (wait.childRunId) await this.watch(wait.childRunId)
    }
    if (!snapshot.manifest.parentRunId) return
    await this.nudgeParent(snapshot.manifest.runId)
  }

  private async nudgeParent(childRunId: string, notBefore = 0): Promise<void> {
    if (this.disposed || this.parentNudges.has(childRunId)) return
    if (notBefore > Date.now()) {
      const timer = setTimeout(() => {
        this.wakeTimers.delete('parent:' + childRunId)
        this.track(this.nudgeParent(childRunId).catch((error) => this.options.onError?.(childRunId, error)))
      }, Math.max(5, Math.min(2_147_000_000, notBefore - Date.now())))
      timer.unref()
      this.wakeTimers.set('parent:' + childRunId, timer)
      return
    }
    this.parentNudges.add(childRunId)
    try {
      const child = await this.runtime.get(childRunId, { profileId: this.profileId })
      const parentRunId = child.manifest.parentRunId
      const parentInstanceKey = child.manifest.parentInstanceKey
      if (!parentRunId || !parentInstanceKey) return
      if (!TERMINAL.has(child.manifest.state)) return
      const parent = await this.runtime.get(parentRunId, { profileId: this.profileId })
      if (parent.manifest.profileId !== this.profileId || TERMINAL.has(parent.manifest.state)) return
      if (['queued', 'running'].includes(parent.manifest.state)) return
      const linkedWait = parent.pendingWaits?.find((wait) => wait.instanceKey === parentInstanceKey && wait.childRunId === childRunId)
      const linkedAttempt = parent.attempts.find((attempt) => attempt.instanceKey === parentInstanceKey && attempt.childRunId === childRunId)
      if (!linkedWait && !linkedAttempt) return
      if (child.manifest.parentRunId !== parent.manifest.runId || child.manifest.parentInstanceKey !== parentInstanceKey) return
      this.ownedScope(parent.manifest)
      await this.watch(parentRunId)
      await this.runtime.resume(parentRunId, { profileId: this.profileId, deferExecution: true })
    } catch (error) {
      if (error instanceof Error && error.message.includes('is leased by pid')) {
        this.parentNudges.delete(childRunId)
        this.track(this.nudgeParent(childRunId, Date.now() + 250).catch((retryError) => this.options.onError?.(childRunId, retryError)))
        return
      }
      this.options.onError?.(childRunId, error)
    } finally {
      this.parentNudges.delete(childRunId)
    }
  }

  private async prepareChildAdmission(
    request: StartWorkflowRequest,
    parent: WorkflowRunManifest,
    child: WorkflowRecordSnapshot
  ) {
    if (this.options.prepareChildAdmission) return this.options.prepareChildAdmission(request, parent, child)
    try {
      return inheritChildAdmission({ parent, child, request })
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'dependency_missing'
      throw new DomainRpcError(code, error instanceof Error ? error.message : 'Child workflow admission failed')
    }
  }

  private track(work: Promise<void>): void {
    this.scheduledWork.add(work)
    void work.then(
      () => this.scheduledWork.delete(work),
      () => this.scheduledWork.delete(work)
    )
  }

  private assertActive(): void {
    if (this.disposed) throw new DomainRpcError('profile_unavailable', 'Workflow services for this profile are stopped')
  }
}
