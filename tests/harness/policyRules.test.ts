/**
 * PR 4 §4 `checkPolicy` rows: what each restriction needs from the instance, the model-level
 * `reason` of token and USD limits, the `schedule` origin and purpose (refused on an `uncontrolled`
 * instance), and the new typed error codes.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TurnSpec } from '../../src/mms/harness/gateway'
import { INTERACTIVE_PURPOSES, purposeAllowed } from '../../src/mms/harness/policy'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { CODEX_CAPABILITIES } from '../../src/mms/harness/drivers/codex/adapter'
import type { ProviderAdapter, TurnInput } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'

describe('the schedule purpose and origin on the gateway', () => {
  const homes: string[] = []
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  /** A runtime whose turns finish at once. */
  function adapter(): ProviderAdapter & { turns: TurnInput[] } {
    const turns: TurnInput[] = []
    return {
      driver: 'codex',
      capabilities: { ...CODEX_CAPABILITIES },
      configured: () => true,
      turns,
      startTurn: async (input) => {
        turns.push(input)
        return { text: 'ok', aborted: false, modelName: input.model, totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 's', nativeMessages: [], providerRef: { provider: 'codex' } }
      },
      interrupt: async () => 'not_active'
    }
  }

  function fixture(extra: Parameters<typeof adapterDriver>[1]) {
    const home = mkdtempSync(join(tmpdir(), 'mousse-policy-rules-'))
    homes.push(home)
    const runtime = adapter()
    let stored: unknown = { codex: { driver: 'codex', enabled: true } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    const harness = testHarness({ drivers: [adapterDriver(runtime, extra)], instances, profileHome: home })
    const spec = (binding: TurnSpec['binding']): TurnSpec => ({
      binding,
      input: { threadId: 'thread-1', instanceId: 'codex', llmProvider: 'codex', model: 'm', mode: 'agent', prompt: 'hi', signal: new AbortController().signal } as unknown as TurnInput,
      sink: { providerRef: () => {} } as unknown as TurnSpec['sink'],
      control: {} as TurnSpec['control'],
      host: {} as TurnSpec['host']
    })
    return { harness, runtime, spec }
  }

  it('is not an interactive purpose: an uncontrolled instance is refused for it', () => {
    expect(INTERACTIVE_PURPOSES.has('schedule')).toBe(false)
    expect(purposeAllowed({ toolControl: 'uncontrolled' }, 'schedule')).toBe(false)
    const { harness } = fixture({ toolControl: 'uncontrolled' })
    expect(() => harness.resolveStored({ instanceId: 'codex', llmProvider: '', model: 'm' }, { purpose: 'schedule' }))
      .toThrow(expect.objectContaining({ code: 'policy_unenforceable', details: expect.objectContaining({ missing: ['toolControl'] }) }))
    harness.stop()
  })

  it('a schedule-origin binding is refused at admission on an uncontrolled instance', async () => {
    const { harness, runtime, spec } = fixture({ toolControl: 'uncontrolled' })
    const resolved = harness.resolveStored({ instanceId: 'codex', llmProvider: '', model: 'm' }, { purpose: 'turn' })
    // Full access: the only mode an instance that approves tools itself takes.
    const binding = await harness.bind(resolved, { mode: 'agent', origin: 'schedule', permissionMode: 'full' })
    expect(binding.policy).toMatchObject({ origin: 'schedule', approvals: 'grants' })
    await expect(harness.startTurn(spec(binding)).result).rejects.toMatchObject({ code: 'policy_unenforceable' })
    expect(runtime.turns).toHaveLength(0)
    harness.stop()
  })
})
