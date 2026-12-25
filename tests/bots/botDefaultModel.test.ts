/**
 * The default bot model (Settings → Models → Bot model): stored like the title model, Automatic by
 * default, and used by the bots' model choice only while a bot's choice is automatic and the model
 * can run it. Anything else falls back to automatic.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotChatService } from '../../src/mms/bots/chat/BotChatService'
import { createBotModelResolver } from '../../src/mms/bots/model/BotModelResolver'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import type { BotModelSlots } from '../../src/shared/bots/personal/definition'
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

function snapshot(instanceId: string, patch: { driver?: InstanceSnapshot['driver']; auth?: Partial<InstanceSnapshot['auth']>; promptCacheHour?: InstanceSnapshot['promptCacheHour'] } = {}): InstanceSnapshot {
  return {
    instanceId,
    driver: patch.driver ?? 'pi',
    displayName: instanceId,
    builtIn: false,
    scope: { kind: 'device' },
    enabled: { device: true, effective: true, setBy: 'device' },
    runs: { state: 'yes' },
    auth: { state: 'signed_in', ...patch.auth },
    ...(patch.promptCacheHour ? { promptCacheHour: patch.promptCacheHour } : {})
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
  const resolver = (snapshots: InstanceSnapshot[], defaultModel?: { instanceId: string; model: string }, local?: InstanceModel['local']) => createBotModelResolver({
    snapshots: async () => snapshots,
    models: () => [{ ...model('gpt-5.1'), ...(local ? { local } : {}) }],
    hold: { canHoldBot: () => ({ ok: true }) } as never,
    ...(defaultModel ? { defaultModel: () => defaultModel } : {})
  })
  const suggested = (...input: Parameters<typeof resolver>) => resolver(...input).suggested()
  const claude = (basis: 'subscription' | 'per_token' | 'unconfirmed', auth: Partial<InstanceSnapshot['auth']> = { credential: 'subscription' }) =>
    snapshot('claude', { driver: 'claude', auth, promptCacheHour: { basis, on: basis === 'subscription' } })
  const plan = claude('subscription')
  const LOCAL = { tools: 'reported', images: false } as const
  const key = snapshot('pi:openai', { auth: { credential: 'api_key' } })

  it('is on a plan or a local model, also beside an API key that is the default in Settings', async () => {
    expect(await suggested([key, plan], { instanceId: 'pi:openai', model: 'gpt-5.1' })).toEqual({ instanceId: 'claude', model: 'gpt-5.1' })
    expect(await suggested([key, snapshot('pi:local-ollama', { auth: { credential: 'api_key' } })], undefined, LOCAL)).toEqual({ instanceId: 'pi:local-ollama', model: 'gpt-5.1' })
    expect(await suggested([snapshot('codex', { driver: 'codex' })])).toEqual({ instanceId: 'codex', model: 'gpt-5.1' })
    expect(await suggested([snapshot('antigravity', { driver: 'antigravity' })])).toEqual({ instanceId: 'antigravity', model: 'gpt-5.1' })
    expect(await suggested([snapshot('pi:github-copilot', { auth: { credential: 'subscription' } })])).toEqual({ instanceId: 'pi:github-copilot', model: 'gpt-5.1' })
  })

  it.each([
    ['an API key', key],
    ['a cloud account', claude('per_token', { credential: 'ambient' })],
    ['a gateway\'s token in Claude Code, which reads as a plan', claude('unconfirmed')],
    ['a sign-in that spends credits', snapshot('pi:openrouter', { auth: { credential: 'subscription', billedByUse: true } })],
    ['a sign-in that can\'t tell', claude('unconfirmed', { credential: 'unknown' })],
    ['Codex on a route of its own', snapshot('codex', { driver: 'codex', auth: { credential: 'api_key' } })]
  ])('is left to the owner with only %s', async (_label, entry) => {
    expect(await suggested([entry], { instanceId: entry.instanceId, model: 'gpt-5.1' })).toBeUndefined()
  })

  it.each([['a hosted API', { hosted: true }], ['a server with a saved key', { keyed: true }], ['an Ollama cloud model', { cloud: true }]] as const)('is not %s among the local entries', async (_label, facts) => {
    const entry = snapshot('pi:local-endpoint', { auth: { credential: 'api_key' } })
    expect(await suggested([entry], { instanceId: entry.instanceId, model: 'gpt-5.1' }, { ...LOCAL, ...facts })).toBeUndefined()
  })

  it('is on the plan that is not at its usage limit', async () => {
    const chooser = resolver([plan, snapshot('codex', { driver: 'codex' })], { instanceId: 'claude', model: 'gpt-5.1' })
    chooser.markLimited('claude', new Date(Date.now() + 3_600_000).toISOString())
    expect(await chooser.suggested()).toEqual({ instanceId: 'codex', model: 'gpt-5.1' })
  })
})

describe('what New bot keeps of the last bot', () => {
  const plan = { credential: 'subscription', unbilled: true } as const, key = { credential: 'api_key' } as const
  const last = async (slots: BotModelSlots, claude: object, openai: object) => {
    const engine = { lastPicks: () => slots, lastMade: () => undefined, events: new EventEmitter() } as never
    const option = (instanceId: string, extra: object) => ({ instanceId, entry: instanceId, model: 'm', label: 'M', efforts: [], ...extra })
    return (await new BotChatService(engine, { store: {} as never, now: () => Date.now(), modelOptions: async () => [option('claude', claude), option('pi:openai', openai)] }).modelChoices()).last
  }
  const pick = (instanceId: string, credential: 'subscription' | 'api_key') => ({ instanceId, model: 'm', credential })
  const shown = (instanceId: string) => ({ instanceId, model: 'm' })

  it('is its Model, unless that entry now signs in another way, and its Work only when that never bills by use', async () => {
    expect(await last({ talk: pick('pi:openai', 'api_key'), work: pick('claude', 'subscription') }, plan, key)).toEqual({ talk: shown('pi:openai'), work: shown('claude') })
    expect(await last({ talk: pick('claude', 'subscription'), work: pick('pi:openai', 'api_key') }, plan, key)).toEqual({ talk: shown('claude'), work: null })
    expect(await last({ talk: pick('claude', 'subscription'), work: null }, key, key)).toEqual({ talk: null, work: null })
  })
})

it('a sign-in that only makes a key which spends credits (OpenRouter) says so, and a plan\'s does not', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mousse-billed-sign-in-'))
  try {
    const service = new ProviderAuthService(join(home, 'auth.json'))
    const { credentials } = service as unknown as { credentials: { modify(id: string, change: () => Promise<unknown>): Promise<unknown> } }
    for (const id of ['openrouter', 'github-copilot', 'xai']) await credentials.modify(id, async () => ({ type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 3_600_000 }))
    expect(Object.fromEntries(service.getConfiguredProviders().map(({ id, billedByUse }) => [id, billedByUse]))).toEqual({ 'github-copilot': undefined, openrouter: true, xai: undefined })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
