import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import type { ProviderAdapter, TurnInput, TurnResult, TurnSink } from '../src/mms/harness/adapter'
import { normalizeProviderError } from '../src/mms/orchestrator/providerErrors'
import { testHarness } from '../src/mms/run/testkit/harness'
import { PI_TEST_CAPABILITIES } from './support/piStub'

const roots: string[] = []
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('orchestrator provider failure after a completed tool checkpoint', () => {
  it('does not auto-retry a progressed tool turn and keeps prior turns for manual continuation', async () => {
    const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-orchestrator-checkpoint-')); roots.push(home)
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await main.start()
    try {
      main.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'fixture-model' },
        integrations: { ...main.settings.get().integrations, skills: { ...main.settings.get().integrations.skills, enabled: false } } })
      let effects = 0
      const seen: Array<{ prompt: string; priorHistory?: string }> = []
      const adapter: ProviderAdapter = {
        driver: 'pi',
        capabilities: PI_TEST_CAPABILITIES,
        configured: () => true,
        async startTurn(input: TurnInput, sink: TurnSink): Promise<TurnResult> {
          seen.push({ prompt: input.prompt, priorHistory: input.priorHistory })
          const providerRef = { provider: input.llmProvider, model: input.model }
          sink.providerRef(providerRef)
          if (seen.length === 1) {
            effects += 1
            sink.progress()
            sink.tool({ kind: 'build_tool_call', phase: 'start', callId: 'effect-once', title: 'mcp_write', summary: 'mcp_write', details: [], response: '' })
            sink.tool({ kind: 'build_tool_result', phase: 'complete', callId: 'effect-once', title: 'mcp_write', summary: 'mcp_write', details: [], response: 'effect durably completed' })
            // As Pi's engine reports a failed provider request after progress.
            throw normalizeProviderError(new Error('ECONNRESET'), input.llmProvider)
          }
          const text = 'resumed with the completed effect'
          sink.text({ phase: 'complete', content: text, contentIndex: 0 })
          return { text, aborted: false, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', providerRef }
        },
        interrupt: async () => 'not_active'
      }
      main.orchestrator.setHarness(testHarness({ adapters: [adapter], profileHome: main.getProfileHomeDir() }))
      const thread = main.threads.createThread('Provider checkpoint fixture')
      const failed = await main.orchestrator.send({ content: 'perform fixture effect', mode: 'agent' }, false, { threadId: thread.id })
      expect(failed.error).toMatchObject({ code: 'provider_unavailable', errorInfo: { retryable: true } })
      expect(seen).toHaveLength(1)
      expect(effects).toBe(1)
      const persisted = main.threads.loadThreadData(thread.id)
      expect(persisted.messages.at(-1)?.error).toMatchObject({ code: 'provider_unavailable' })

      const resumed = await main.orchestrator.send({ content: 'continue from the completed effect', mode: 'agent' }, false, { threadId: thread.id })
      expect(resumed.message).toBe('resumed with the completed effect')
      expect(effects).toBe(1)
      expect(seen).toHaveLength(2)
      expect(seen[1]!.priorHistory).toContain('perform fixture effect')
    } finally { await main.stop() }
  }, 30_000)
})
