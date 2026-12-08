/**
 * Whether a browser screenshot can reach an ACP agent's model (PR 2 §2): the generic ACP driver has
 * no `mcpImageResults`, so the agent's own `initialize` answer decides. Image input announced is
 * yes; announced as no, or not announced, is no.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { piDriver } from '../../src/mms/harness/drivers/pi'
import { acpDriver } from '../../src/mms/harness/drivers/acp'
import type { Harness } from '../../src/mms/harness/gateway'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { inProcessAgent } from '../../src/mms/run/testkit/acpAgent'
import { testHarness } from '../../src/mms/run/testkit/harness'

const homes: string[] = []
const harnesses: Harness[] = []
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** A harness with one generic ACP instance whose agent answers `initialize` with `agentCapabilities`. */
function fixture(agentCapabilities: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), 'mousse-acp-images-'))
  homes.push(home)
  const agent = inProcessAgent((app) => {
    app.onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: agentCapabilities as never, authMethods: [] }))
  })
  let stored: unknown = { 'acp:fake': { driver: 'acp', enabled: true, config: { binaryPath: process.execPath, args: ['agent.js'] } } }
  const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
  const harness = testHarness({ drivers: [acpDriver({ connect: (_context, request) => agent.connect(request) })], instances, profileHome: home })
  harnesses.push(harness)
  return harness
}

describe('tool result images for an ACP agent', () => {
  it('reach the model when the agent announces image input', async () => {
    const harness = fixture({ promptCapabilities: { image: true } })
    // Before the agent has said anything: unknown, so no.
    expect(harness.catalog.toolImages('acp:fake', 'm')).toBe(false)
    expect(harness.catalog.promptImages('acp:fake', 'm')).toBe(false)
    await harness.instances.recheck('acp:fake')
    expect(harness.catalog.toolImages('acp:fake', 'm')).toBe(true)
    expect(harness.catalog.promptImages('acp:fake', 'm')).toBe(true)
    expect(harness.catalog.promptImages('acp:fake', 'm', 'image/png')).toBe(true)
    expect(harness.catalog.promptImages('acp:fake', 'm', 'image/gif')).toBe(false)
  })

  it('do not when the agent announces no image input, or says nothing about it', async () => {
    const without = fixture({ promptCapabilities: { image: false, embeddedContext: true } })
    await without.instances.recheck('acp:fake')
    expect(without.catalog.toolImages('acp:fake', 'm')).toBe(false)
    expect(without.catalog.promptImages('acp:fake', 'm')).toBe(false)
    const silent = fixture({})
    await silent.instances.recheck('acp:fake')
    expect(silent.catalog.toolImages('acp:fake', 'm')).toBe(false)
    expect(silent.catalog.promptImages('acp:fake', 'm')).toBe(false)
  })
})

it('Pi uses the selected model’s image capability for tool results', () => {
  const home = mkdtempSync(join(tmpdir(), 'mousse-pi-images-'))
  homes.push(home)
  const instances = new ProviderInstanceService({
    store: { read: () => ({ instances: { 'pi:openai': { driver: 'pi', enabled: true } }, seedVersion: 1 }), write: () => {} }
  })
  const harness = testHarness({
    drivers: [piDriver({ credentials: () => ({
      has: () => true,
      getConfiguredProviders: () => [],
      getConfiguredLlmProviders: () => [{
        id: 'openai', label: 'OpenAI',
        models: [{ id: 'fixture-vision', label: 'Vision', images: true }, { id: 'fixture-text', label: 'Text', images: false }]
      }]
    }) })],
    instances,
    profileHome: home
  })
  harnesses.push(harness)
  expect(harness.catalog.toolImages('pi:openai', 'fixture-vision')).toBe(true)
  expect(harness.catalog.toolImages('pi:openai', 'fixture-text')).toBe(false)
  expect(harness.catalog.toolImages('pi:openai', 'unlisted')).toBe(false)
  expect(harness.catalog.promptImages('pi:openai', 'fixture-vision')).toBe(true)
  expect(harness.catalog.promptImages('pi:openai', 'fixture-vision', 'image/gif')).toBe(true)
  expect(harness.catalog.promptImages('pi:openai', 'fixture-text')).toBe(false)
  expect(harness.catalog.promptImages('pi:openai', 'unlisted')).toBe(false)
})
