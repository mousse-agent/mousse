/**
 * PR 4 unit 4h: the Mousse agent engine (the legacy Pi loop) is gone, so every stored `pi:*`
 * connection runs on Pi's agent.
 * - A stored `engine` (`legacy`, the old default, or `rpc`) is ignored on read: the instance runs on
 *   Pi's agent, and its snapshot shows no engine setting.
 * - The first write of the instance's config drops `engine` and keeps everything else, so an older
 *   Mousse reading the file sees only keys it knows.
 * - At the first start, every connection that ran on the legacy engine gets a one-time notice on its
 *   first turn; one already on Pi's agent, one added later and one on a fresh install get none.
 * - Without Pi's runtime in the build, a turn is refused with the reason instead of crashing.
 * - A binding made on the loop froze the loop's caps; they read as the instance's live caps.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PI_RPC_CAPS, piDriver } from '../../src/mms/harness/drivers/pi'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { testHarness } from '../../src/mms/run/testkit/harness'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-pi-engine-migration-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const unused = () => { throw new Error('must not spawn or reach a provider') }
const credentials = () => ({ has: () => true, getConfiguredProviders: () => [], getConfiguredLlmProviders: () => [] }) as never

/** A profile whose instance map holds `stored` for `pi:openrouter`, and records every write. */
function profile(stored: Record<string, unknown>, options: { rpc?: boolean } = {}) {
  const dir = scratch()
  const writes: Array<Record<string, unknown>> = []
  let current = { instances: { 'pi:openrouter': { driver: 'pi', enabled: true, config: { ...stored } } }, seedVersion: 1 }
  const instances = new ProviderInstanceService({
    store: {
      read: () => structuredClone(current),
      write: (next: typeof current) => {
        current = structuredClone(next)
        writes.push(structuredClone(next.instances['pi:openrouter']?.config ?? {}) as Record<string, unknown>)
      }
    } as never
  })
  const harness = testHarness({
    profileHome: dir,
    instances,
    drivers: [piDriver({ credentials, ...(options.rpc === false ? {} : { rpc: { runtime: unused, catalog: unused, evidence: [] } }) })]
  })
  cleanups.push(() => harness.stop())
  return { harness, writes, stored: () => current.instances['pi:openrouter']?.config as Record<string, unknown> }
}

describe('stored Pi engine setting', () => {
  for (const engine of ['legacy', 'rpc', undefined]) {
    it(`reads a connection stored with engine ${engine ?? '(none)'} as one on Pi's agent`, async () => {
      const { harness } = profile({ displayName: 'Router', ...(engine ? { engine } : {}) })
      const resolved = harness.resolveStored({ instanceId: 'pi:openrouter', llmProvider: 'openrouter', model: 'm' }, { purpose: 'composer', allowDisabled: true })
      // Pi's agent without an evidence record here: approval-only, never the loop's caps.
      expect(resolved.caps).toEqual(PI_RPC_CAPS)
      expect('definitionLimits' in resolved.caps).toBe(false)
      const snapshot = (await harness.instances.snapshots({ kind: 'device' })).find((entry) => entry.instanceId === 'pi:openrouter')!
      expect(snapshot).toBeDefined()
      expect('engine' in snapshot).toBe(false)
    })
  }

  it('drops engine on the next write and keeps the rest for older builds', async () => {
    const { harness, stored } = profile({ displayName: 'Router', engine: 'legacy', laterField: 'kept' })
    await harness.instances.configure('pi:openrouter', { displayName: 'Router 2' })
    expect(stored().engine).toBeUndefined()
    expect(stored()).toMatchObject({ displayName: 'Router 2', laterField: 'kept' })
  })

  it('ignores an engine patch from an older client', async () => {
    const { harness, stored } = profile({ engine: 'rpc' })
    await harness.instances.configure('pi:openrouter', { displayName: 'Router', engine: 'legacy' } as never)
    expect(stored().engine).toBeUndefined()
  })
})
