import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserBroker } from '../../../../src/mms/browser/BrowserBroker'
import { BrowserArtifactService } from '../../../../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy, createFilesystemArtifactPort } from '../../../../src/mms/browser/defaultPorts'
import { createBrowserAutomation } from '../../../../src/mms/browser/automation'
import type { BrowserSessionManagerOptions } from '../../../../src/mms/browser/automation'
import type { BrowserToolContext } from '../../../../src/shared/browser/automation'
import type { ExecutionContext, ExecutionPolicySnapshot } from '../../../../src/shared/execution/types'
import type { BrowserObservation } from '../../../../src/shared/browser/types'
import { NO_FILE_SCOPE, withOwnFolders } from '../../../../src/mms/bots/files/BotFileAccess'
import { browserUploadSource } from '../../../../src/mms/run/mcp/appTools/browserUploads'
import { assertNotCoreCache, isolateCertifiedBrowser, type ChromeSource } from './chrome'
import { DEFAULT_BUDGETS } from './pin'
import type { ObservationMode } from './types'

const HOST_RESOLVER = '--host-resolver-rules=MAP foo.test 127.0.0.1'

export interface EvaluationRuntime {
  profileId: string
  chrome: ChromeSource & { ok: true }
  home: string
  tools: ReturnType<typeof createBrowserAutomation>['tools']
  sessions: ReturnType<typeof createBrowserAutomation>['sessions']
  broker: BrowserBroker
  context: (vision: boolean, runId: string) => BrowserToolContext
  readModelScreenshot: (context: BrowserToolContext, observation: BrowserObservation, maxBytes: number) => Promise<{
    mediaType: 'image/png'
    byteLength: number
    sha256: string
    bytesBase64: string
  }>
  /** Writes a file the evaluation's agent may upload (its own folder) and says where it is. */
  stageUpload: (bytes: string, displayName: string) => Promise<{ path: string; displayName: string; mediaType: string; byteLength: number }>
  close: () => Promise<void>
}

function policy(profileId: string): ExecutionPolicySnapshot {
  return {
    id: `eval-policy-${profileId}`,
    profileId,
    version: 1,
    allowedTools: ['browser_open', 'browser_tabs', 'browser_observe', 'browser_find', 'browser_act', 'browser_wait', 'browser_extract', 'browser_request_human'],
    allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract', 'browser.task'],
    allowedEffects: ['read', 'write', 'external'],
    approvalEffects: [],
    maxToolCalls: DEFAULT_BUDGETS.maxToolCalls,
    maxElapsedMs: DEFAULT_BUDGETS.maxElapsedMs,
    maxArtifactBytes: 10_000_000
  }
}

export function visionFor(mode: ObservationMode): boolean {
  return mode !== 'structured'
}

export async function createEvaluationRuntime(): Promise<EvaluationRuntime> {
  const isolated = await isolateCertifiedBrowser()
  if (!isolated.source.ok) throw new Error(isolated.source.message)
  assertNotCoreCache(isolated.home)
  assertNotCoreCache(isolated.browserRoot)
  const profileId = randomUUID()
  const filesystem = createFilesystemArtifactPort(isolated.artifactRoot)
  const artifacts = { write: filesystem.write.bind(filesystem) }
  mkdirSync(isolated.stageRoot, { recursive: true })
  const uploads = browserUploadSource(withOwnFolders([isolated.stageRoot], NO_FILE_SCOPE), (path) => `${path} is outside the evaluation's files`)
  const broker = new BrowserBroker({
    profileRoot: isolated.profileRoot,
    browserRoot: isolated.browserRoot,
    artifactRoot: isolated.artifactRoot,
    policy: createAllowHttpPolicy(),
    artifacts,
    transport: 'in-process',
    chromeExtraArgs: [HOST_RESOLVER]
  })
  await broker.start()
  const artifactService = new BrowserArtifactService({ profileId, profileRoot: isolated.profileRoot, workerArtifactRoot: isolated.artifactRoot })
  const automationOptions: BrowserSessionManagerOptions = {
    profileId,
    profileRoot: isolated.profileRoot,
    broker,
    decorateObservation: (context, observation) => artifactService.decorateObservation(context, observation),
    stageUpload: (scope, file, maxBytes) => artifactService.stageUpload(scope, file, maxBytes),
    dropUploads: (scope) => artifactService.dropUploads(scope)
  }
  const automation = createBrowserAutomation(automationOptions)
  const snapshot = policy(profileId)
  return {
    profileId,
    chrome: isolated.source,
    home: isolated.home,
    tools: automation.tools,
    sessions: automation.sessions,
    broker,
    context(vision, runId) {
      const executionId = 'eval-' + createHash('sha256').update(runId).digest('hex').slice(0, 32)
      const execution: ExecutionContext = {
        profileId,
        threadId: 'thread-eval',
        turnId: `turn-${executionId}`,
        runId: executionId,
        actor: { kind: 'workflow' },
        policySnapshotId: snapshot.id,
        source: 'cli',
        cancellationId: `cancel-${executionId}`
      }
      return { execution, policy: snapshot, vision, target: { backend: 'managed-chromium' }, uploads }
    },
    async readModelScreenshot(context, observation, maxBytes) {
      if (!observation.screenshot) throw new Error('Model screenshot read requires an observation screenshot')
      const result = await artifactService.read({
        profileId: context.execution.profileId,
        threadId: context.execution.threadId,
        runId: context.execution.runId,
        sessionId: observation.sessionId
      }, observation.screenshot.artifactId, maxBytes)
      if (result.ref.mediaType !== 'image/png') throw new Error('Model screenshot must be an authorized PNG artifact')
      return {
        mediaType: 'image/png',
        byteLength: result.bytes.byteLength,
        sha256: result.ref.sha256,
        bytesBase64: Buffer.from(result.bytes).toString('base64')
      }
    },
    async stageUpload(bytes, displayName) {
      const path = join(isolated.stageRoot, displayName)
      writeFileSync(path, bytes)
      return { path, displayName, mediaType: 'text/plain', byteLength: Buffer.byteLength(bytes) }
    },
    async close() {
      await automation.sessions.closeAll()
      await broker.close()
      await artifactService.dispose()
    }
  }
}
