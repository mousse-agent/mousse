/**
 * The default bot model (Settings → Models → Bot model): stored like the title model, Automatic by
 * default, and used by the bots' model choice only while a bot's choice is automatic and the model
 * can run it. Anything else falls back to automatic.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBotModelResolver } from '../../src/mms/bots/model/BotModelResolver'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { InstanceModel } from '../../src/shared/harness/types'
import { getDefaultSettings } from '../../src/shared/settings'

describe('the bot model setting', () => {
  let home: string
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'mousse-bot-model-setting-')) })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('is Automatic by default, keeps the instance, drops any level, and is saved in mousse.conf', () => {
    expect(getDefaultSettings().botModel).toEqual({ instanceId: '', llmProvider: '', model: '' })
    const store = new SettingsStore(MousseConfigStore.loadProfile(home))
    expect(store.get().botModel).toEqual({ instanceId: '', llmProvider: '', model: '' })
    store.set({ botModel: { llmProvider: 'claude-subscription', model: 'sonnet', instanceId: 'claude', effort: 'high' } as never })
    const saved = new SettingsStore(MousseConfigStore.loadProfile(home)).get().botModel
    expect(saved).toEqual({ llmProvider: 'claude-subscription', model: 'sonnet', instanceId: 'claude' })
    // Another model keeps the instance it was picked from.
    store.set({ botModel: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-5.1' } })
    expect(new SettingsStore(MousseConfigStore.loadProfile(home)).get().botModel).toEqual({ instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-5.1' })
    // Back to Automatic.
    store.set({ botModel: { llmProvider: '', model: '', instanceId: '' } })
    expect(new SettingsStore(MousseConfigStore.loadProfile(home)).get().botModel).toEqual({ instanceId: '', llmProvider: '', model: '' })
  })
})

function snapshot(instanceId: string, patch: { driver?: InstanceSnapshot['driver']; auth?: Partial<InstanceSnapshot['auth']> } = {}): InstanceSnapshot {
  return {
    instanceId,
    driver: patch.driver ?? 'pi',
    displayName: instanceId,
    builtIn: false,
    scope: { kind: 'device' },
    enabled: { device: true, effective: true, setBy: 'device' },
    runs: { state: 'yes' },
    auth: { state: 'signed_in', ...patch.auth }
  } as unknown as InstanceSnapshot
}

const model = (id: string): InstanceModel => ({
  id, label: id, source: 'catalog', capabilities: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', images: false }, hidden: false, favorite: false
})

const MODELS: Record<string, InstanceModel[]> = {
  claude: [model('acme-big-2'), model('acme-mid-2')],
  'pi:openai': [model('gpt-5.1'), model('gpt-5.1-mini')],
  'pi:refused': [model('gpt-5.1')]
}

const SNAPSHOTS = [
  snapshot('claude', { driver: 'claude', auth: { credential: 'subscription' } }),
  snapshot('pi:openai', { auth: { credential: 'api_key' } }),
  snapshot('pi:refused')
]

describe('the model New bot starts on', () => {
  const suggested = (snapshots: InstanceSnapshot[], defaultModel?: { instanceId: string; model: string }) => createBotModelResolver({
    snapshots: async () => snapshots,
    models: () => [model('gpt-5.1')],
    hold: { canHoldBot: () => ({ ok: true }) } as never,
    ...(defaultModel ? { defaultModel: () => defaultModel } : {})
  }).suggested()
  const plan = snapshot('claude', { driver: 'claude', auth: { credential: 'subscription' } })
  const key = snapshot('pi:openai', { auth: { credential: 'api_key' } })

  it('is on a plan or a local model, also beside an API key that is the default in Settings', async () => {
    expect(await suggested([key, plan], { instanceId: 'pi:openai', model: 'gpt-5.1' })).toEqual({ instanceId: 'claude', model: 'gpt-5.1' })
    expect(await suggested([key, snapshot('pi:local-ollama', { auth: { credential: 'api_key' } })])).toEqual({ instanceId: 'pi:local-ollama', model: 'gpt-5.1' })
    expect(await suggested([snapshot('codex', { driver: 'codex' })])).toEqual({ instanceId: 'codex', model: 'gpt-5.1' })
    expect(await suggested([snapshot('antigravity', { driver: 'antigravity' })])).toEqual({ instanceId: 'antigravity', model: 'gpt-5.1' })
  })

  it.each([
    ['an API key', key],
    ['a cloud account', snapshot('claude', { driver: 'claude', auth: { credential: 'ambient' } })],
    ['a sign-in that can\'t tell', snapshot('claude', { driver: 'claude', auth: { credential: 'unknown' } })],
    ['Codex on a route of its own', snapshot('codex', { driver: 'codex', auth: { credential: 'api_key' } })]
  ])('is left to the owner with only %s', async (_label, entry) => {
    expect(await suggested([entry], { instanceId: entry.instanceId, model: 'gpt-5.1' })).toBeUndefined()
  })
})
