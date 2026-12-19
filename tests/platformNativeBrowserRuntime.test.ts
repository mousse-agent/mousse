import { browserBackendCapabilities } from '../src/shared/browser/capabilities'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@earendil-works/pi-ai'
import type { BrowserRuntimePort } from '../src/shared/browser/runtime'
import type { BrowserToolContext, BrowserToolOutput } from '../src/shared/browser/automation'
import type { BrowserObservation, BrowserSessionRecord } from '../src/shared/browser/types'
import { formatBrowserToolOutput } from '../src/mms/orchestrator/browser'
import { mainBrowserBinding } from '../src/mms/platform/mainBrowserBinding'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import {
  createPolicyTempRoot,
  grantTools,
  providerResponse,
  removeOwnedPolicyTempRoots,
  resolvedDefinition
} from './fixtures/agent-platform/agent-runtime-policy/helpers'
import { disposeDefinitionRuns, runDefinition } from './fixtures/agent-platform/definitionRun'

afterEach(async () => {
  await disposeDefinitionRuns()
  await removeOwnedPolicyTempRoots()
})

interface RecordedDispatch {
  context: BrowserToolContext
  name: string
  args: unknown
}

function sessionRecord(runId: string, threadId: string): BrowserSessionRecord {
  return {
    id: 'session-1',
    profileId: 'profile-1',
    runId,
    threadId,
    persistent: false,
    backend: 'electron-attached',
    browserVersion: 'fixture',
    generation: 1,
    lifecycle: 'agent-controlled',
    controlLeaseId: 'lease-1',
    createdAt: '2026-09-11T00:00:00.000Z',
    updatedAt: '2026-09-11T00:00:00.000Z'
  }
}

function observation(partial: Partial<BrowserObservation> = {}): BrowserObservation {
  return {
    sessionId: 'session-1',
    tabId: 'tab-1',
    generation: 1,
    observationId: 'obs-1',
    documentId: 'doc-1',
    capturedAt: '2026-09-11T00:00:00.000Z',
    url: 'https://example.test/page',
    title: 'Example',
    viewport: { cssWidth: 800, cssHeight: 600, deviceScaleFactor: 1, scrollX: 0, scrollY: 0 },
    tabs: [{ id: 'tab-1', title: 'Example', url: 'https://example.test/page' }],
    elements: [{ ref: 'e1', frameRef: 'f1', role: 'button', name: 'Go', text: 'Go', states: [] }],
    truncated: false,
    warnings: [],
    provenance: 'untrusted-page',
    ...partial
  }
}

function recordingPort(
  outputs: BrowserToolOutput[],
  target: BrowserToolContext['target'] | null = {
    backend: 'electron-attached',
    uiTabId: 'gui-tab-1'
  }
): { port: BrowserRuntimePort; dispatches: RecordedDispatch[]; targets: Parameters<BrowserRuntimePort['resolveTarget']>[0][] } {
  const dispatches: RecordedDispatch[] = []
  const targets: Parameters<BrowserRuntimePort['resolveTarget']>[0][] = []
  const port: BrowserRuntimePort = {
    resolveTarget(context) {
      targets.push(structuredClone(context))
      return target ?? undefined
    },
    async dispatch(context, name, args) {
      if (context.signal?.aborted) {
        const error = new Error('Browser request was cancelled')
        Object.assign(error, { code: 'cancelled' })
        throw error
      }
      // A browser_act call carries the turn's upload source (functions that open files): kept as it is, not copied.
      const { uploads, ...rest } = context
      dispatches.push({ context: { ...structuredClone(rest), ...(uploads ? { uploads } : {}) }, name, args: structuredClone(args) })
      const next = outputs.shift()
      if (!next) throw new Error('fixture browser runtime exhausted')
      return next
    }
  }
  return { port, dispatches, targets }
}

function browserSnapshot() {
  const snapshot = resolvedDefinition()
  snapshot.settings.browser.mode = 'structured'
  grantTools(snapshot, ['browser_open', 'browser_observe', 'browser_act', 'question_ask', 'read'])
  return snapshot
}

/** The tool results the model was sent, in order. */
function toolResults(captured: Context[]): string {
  return JSON.stringify(captured.at(-1)?.messages.filter((message) => message.role === 'toolResult').map((message) => message.content) ?? [])
}

/**
 * A browser definition run on the exact stand-in for Pi RPC: its browser tools are Mousse app tools
 * over the MCP registry, on the host's browser runtime under the definition run's binding.
 */
async function runBrowserNative(input: {
  outputs: ReturnType<typeof providerResponse>[]
  runtimeOutputs?: BrowserToolOutput[]
  target?: BrowserToolContext['target'] | null
  snapshot?: ReturnType<typeof resolvedDefinition>
  budget?: { maxToolCalls?: number; maxElapsedMs?: number; maxTurns?: number }
  signal?: AbortSignal
}) {
  const snapshot = input.snapshot ?? browserSnapshot()
  const recorded = recordingPort(input.runtimeOutputs ?? [], input.target)
  const runId = 'run-browser-1'
  const projectPath = createPolicyTempRoot()
  const run = runDefinition(snapshot, input.outputs, {
    runId,
    source: 'editor',
    projectPath,
    input: 'use the selected tab',
    host: { workspaceRoots: [projectPath], browserRuntime: recorded.port },
    profileBrowser: recorded.port,
    budget: input.budget as never,
    signal: input.signal
  })
  const result = await run.pending
  return { result, captured: run.captured, threadId: run.threadId, recorded, snapshot, runId }
}

describe('definition browser runtime binding', () => {
  it('keeps bounded browser output valid JSON when untrusted page content is truncated', () => {
    const formatted = formatBrowserToolOutput({
      extraction: { value: '"\\'.repeat(80_000), truncated: false }
    })
    expect(formatted.text.length).toBeLessThanOrEqual(64 * 1024)
    expect(JSON.parse(formatted.text)).toMatchObject({
      untrusted: true, provenance: 'untrusted-page', truncated: true
    })
  })

  it('narrows main-turn authority by source, mode, and enabled tools while permitting an access request without a selected tab', () => {
    let selected = true
    const services = {
      profileId: 'profile-main',
      settings: { get: () => ({ integrations: { tools: {
        enabled: true,
        enabledTools: ['browser_open', 'browser_observe', 'browser_act']
      } } }) },
      threads: { getThread: (id: string) => id === 'thread-main' ? { id, projectId: undefined } : undefined },
      projects: { getProject: () => undefined },
      // A custom mode that denies edits, as a reviewer's would.
      modeRegistry: { getModeSync: (mode: string) => (mode === 'reviewer' ? { permission: { edit: 'deny' } } : undefined) },
      platform: { browser: { selectedTarget: () => selected ? { backend: 'electron-attached', uiTabId: 'tab-main' } : undefined } }
    } as unknown as MmsProfileServices

    const gui = mainBrowserBinding(services, {
      threadId: 'thread-main', turnId: 'turn-main', source: 'gui', mode: 'agent'
    })
    expect(gui?.execution).toMatchObject({
      profileId: 'profile-main', threadId: 'thread-main', turnId: 'turn-main', source: 'gui'
    })
    expect(gui?.policy.allowedTools).toEqual(['browser_act', 'browser_observe', 'browser_open'])
    expect(Object.isFrozen(gui)).toBe(true)
    expect(Object.isFrozen(gui?.execution)).toBe(true)

    const reviewer = mainBrowserBinding(services, {
      threadId: 'thread-main', turnId: 'turn-reviewer', source: 'gui', mode: 'reviewer'
    })
    expect(reviewer?.policy.allowedTools).toEqual(['browser_observe'])
    selected = false
    expect(mainBrowserBinding(services, {
      threadId: 'thread-main', turnId: 'turn-missing', source: 'gui', mode: 'agent'
    })?.execution.source).toBe('gui')
    expect(mainBrowserBinding(services, {
      threadId: 'thread-main', turnId: 'turn-cli', source: 'cli', mode: 'agent'
    })?.execution.source).toBe('cli')
    expect(mainBrowserBinding(services, {
      threadId: 'thread-main', turnId: 'turn-remote', source: 'remote', mode: 'agent'
    })).toBeUndefined()
  })

  it('rejects forged target, profile, execution, and persistent-workspace claims without calling the runtime', async () => {
    const { result, recorded, captured } = await runBrowserNative({
      runtimeOutputs: [{ session: sessionRecord('run-browser-1', 'thread-1'), observation: observation() }],
      outputs: [
        providerResponse([{
          type: 'toolCall',
          id: 'open-forged',
          name: 'browser_open',
          arguments: {
            url: 'https://example.test',
            uiTabId: 'model-selected',
            backend: 'managed-chromium',
            persistent: true,
            workspaceId: 'model-selected-workspace',
            profileId: 'other-profile',
            execution: { threadId: 'forged' }
          }
        }], 'toolUse'),
        providerResponse([{ type: 'text', text: 'refused forged target' }], 'stop')
      ]
    })
    expect(result.status).toBe('completed')
    expect(recorded.dispatches).toEqual([])
    expect(toolResults(captured)).toContain('host authority fields')
    expect(toolResults(captured)).toContain('uiTabId')
    expect(toolResults(captured)).toContain('workspaceId')
  })
})
