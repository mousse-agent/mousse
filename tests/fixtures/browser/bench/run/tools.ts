import { createHash, randomUUID } from 'node:crypto'
import { createBrowserAutomation, BrowserAutomationError } from '../../../../../src/mms/browser/automation'
import { dispatchBrowserTool } from '../../../../../src/mms/orchestrator/browser/dispatch'
import type { BrowserBroker } from '../../../../../src/mms/browser/BrowserBroker'
import type { BrowserRuntimePort } from '../../../../../src/shared/browser/runtime'
import type { BrowserToolContext } from '../../../../../src/shared/browser/automation'
import type { ExecutionContext, ExecutionPolicySnapshot } from '../../../../../src/shared/execution/types'
import type { BenchTools } from '../agent'

const TOOLS = ['browser_open', 'browser_tabs', 'browser_observe', 'browser_find', 'browser_act', 'browser_wait', 'browser_extract', 'browser_request_human']

/**
 * Mousse's browser tools over one backend, called the way a thread's agent calls them: `dispatchBrowserTool` with a
 * structured (no vision) binding, so each reply is the exact text the model gets. `target` is the host's choice: the
 * sidebar's tab (a run started at the window) or Mousse's own Chrome (a run started anywhere else).
 */
export function createBenchTools(input: {
  profileId: string
  profileRoot: string
  broker: Pick<BrowserBroker, 'call'>
  target: NonNullable<BrowserToolContext['target']>
  threadId: string
}): { tools: BenchTools; close: () => Promise<void> } {
  const automation = createBrowserAutomation({ profileId: input.profileId, profileRoot: input.profileRoot, broker: input.broker })
  const policy: ExecutionPolicySnapshot = {
    id: `bench-policy-${input.profileId}`,
    profileId: input.profileId,
    version: 1,
    allowedTools: TOOLS,
    allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract', 'browser.task'],
    allowedEffects: ['read', 'write', 'external'],
    approvalEffects: [],
    maxToolCalls: 500,
    maxElapsedMs: 30 * 60_000,
    maxArtifactBytes: 10_000_000
  }
  const runId = 'bench-' + createHash('sha256').update(randomUUID()).digest('hex').slice(0, 24)
  const execution: ExecutionContext = {
    profileId: input.profileId,
    threadId: input.threadId,
    turnId: `turn-${runId}`,
    runId,
    actor: { kind: 'workflow' },
    policySnapshotId: policy.id,
    source: input.target.backend === 'electron-attached' ? 'gui' : 'cli',
    cancellationId: `cancel-${runId}`
  }
  const port: BrowserRuntimePort = {
    resolveTarget: () => input.target,
    async dispatch(context, name, args) {
      const result = await automation.tools.invoke(name, args, { ...context, target: input.target })
      if (!result.ok) throw new BrowserAutomationError(result.error)
      return result.value
    }
  }
  return {
    tools: {
      async call(name, args) {
        const reply = await dispatchBrowserTool({ port, binding: { execution, policy, mode: 'structured', vision: false }, name, args })
        return { text: reply.text, isError: reply.isError }
      }
    },
    close: () => automation.sessions.closeAll()
  }
}
