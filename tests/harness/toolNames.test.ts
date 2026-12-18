/**
 * PR 6 §2: neutral built-in tool names. Each driver maps a neutral name to its runtime's names (an
 * array: `search` is two tools on both runtimes); a name a runtime has no tool for is refused. Every
 * mapped name exists in the pinned runtime: Claude Code's in the SDK's `ToolInputSchemas`, Pi's in
 * its `tools/index.js`.
 */
import { describe, expect, it } from 'vitest'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/drivers/pi'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { PiStubAdapter } from '../support/piStub'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { type NeutralTool } from '../../src/shared/harness/tools'

describe('neutral tool names', () => {
  it('the gateway refuses a tool the instance has no name for with policy_unenforceable', () => {
    const pi = new PiStubAdapter()
    const driver = { ...adapterDriver(pi), nativeToolNames: (neutral: NeutralTool) => PI_NATIVE_TOOLS[neutral] ?? [] }
    const instances = new ProviderInstanceService({
      store: { read: () => ({ instances: undefined }), write: () => {} },
      providerAuth: { credentials: { listProviderIds: () => ['openrouter'] } }
    })
    const harness = testHarness({ drivers: [driver], instances })
    expect(harness.nativeToolNames('pi:openrouter', ['read', 'edit'])).toEqual({ ok: true, names: ['read', 'edit'] })
    expect(harness.nativeToolNames('pi:openrouter', ['read', 'web_fetch'])).toMatchObject({
      ok: false,
      error: { code: 'policy_unenforceable', missing: ['toolControl'], instanceId: 'pi:openrouter', reason: expect.stringContaining('web_fetch') }
    })
  })
})
