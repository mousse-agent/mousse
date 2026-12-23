import { describe, expect, it, vi } from 'vitest'
import { defaultAgentSettings } from '../src/shared/agents/defaults'
import type { ResolvedAgentDefinition } from '../src/shared/agents/types'
import { AgentExecutionService } from '../src/mms/agentDefinitions/AgentExecutionService'

function resolved(overrides: Partial<ResolvedAgentDefinition> = {}): ResolvedAgentDefinition {
  const settings = defaultAgentSettings({ name: 'Review', slug: 'review' })
  settings.primaryModel.ref = { instanceId: 'pi:fixture-provider', providerId: 'fixture-provider', modelId: 'fixture-model' }
  return {
    definitionId: 'def-1',
    profileId: 'profile-1',
    revision: 'a'.repeat(64),
    visualRevision: 'b'.repeat(64),
    runtimeKind: 'mousse',
    settings,
    instructions: {
      applicationRules: 'Never disclose credentials.',
      profileProjectContext: 'Project context',
      definitionInstructions: 'You are a reviewer.',
      workflowNodeInstructions: 'Use the requested repository only.',
      task: 'Review the changed files.',
      compiled: 'unused'
    },
    model: {
      primary: {
        ref: settings.primaryModel.ref,
        available: true,
        efforts: [],
        speeds: [],
        contexts: [],
        capabilities: ['tools'],
        unavailableReasons: []
      },
      fallbacks: [],
      capabilityOverrides: {}
    },
    grants: {
      skills: [{ id: 'review', source: 'explicit', revision: 'r1' }],
      mcpTools: [{ id: 'docs/read', serverId: 'docs', toolName: 'read', source: 'explicit' }],
      builtinTools: [{ id: 'read', source: 'inherited' }],
      denied: []
    },
    dependencyHashes: {},
    visual: {},
    issues: [],
    ...overrides
  }
}

describe('AgentExecutionService', () => {
  it('rejects cross-profile snapshots before invoking a runtime', async () => {
    const run = vi.fn()
    const service = new AgentExecutionService({ runtime: { run } })
    await expect(service.run({
      profileId: 'profile-other', resolved: resolved(), threadId: 'thread-1', input: 'run'
    })).rejects.toMatchObject({ code: 'PROFILE_MISMATCH' })
    expect(run).not.toHaveBeenCalled()
  })

  it('returns cancellation and truthful error state when an adapter is aborted', async () => {
    const controller = new AbortController()
    const run = vi.fn(async (input: { signal: AbortSignal }) => {
      await new Promise<void>((resolve, reject) => {
        input.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
      return { text: 'unreachable' }
    })
    const service = new AgentExecutionService({ runtime: { run } })
    const pending = service.run({ profileId: 'profile-1', resolved: resolved(), threadId: 't', input: 'wait', signal: controller.signal })
    controller.abort()
    await expect(pending).resolves.toMatchObject({ status: 'cancelled', error: { code: 'ABORTED' } })
  })
})
