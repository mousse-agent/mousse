import { describe, expect, it } from 'vitest'
import { composerSelection, pickerListsModel, pickerProviders } from '../../src/renderer/lib/providerSnapshots'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { LlmModelOption, LlmProviderOption } from '../../src/shared/settings'

/**
 * The model a new chat starts on by itself is never one known to be for speech, and such a model can still be picked.
 * Inputs that change the outcome: what each listed model is known to be (a well-known name, or marked by its server's
 * list), whether anything else is offered, and a model already picked by hand.
 */
const model = (id: string, more: Partial<LlmModelOption> = {}): LlmModelOption => ({ id, label: id, ...more })
const server = (id: string, models: LlmModelOption[]): [InstanceSnapshot, LlmProviderOption] => [
  {
    instanceId: id,
    driver: 'pi',
    displayName: id,
    builtIn: false,
    enabled: { effective: true },
    auth: { state: 'signed_in' },
    install: { state: 'installed' },
    models: { entries: models.map((entry) => ({ id: entry.id, label: entry.label, capabilities: { efforts: [] } })) }
  } as unknown as InstanceSnapshot,
  { id, instanceId: id, label: id, models } as LlmProviderOption
]
const offered = (...servers: Array<[InstanceSnapshot, LlmProviderOption]>) => pickerProviders(servers.map(([snapshot]) => snapshot), servers.map(([, listing]) => listing))
const none = { instanceId: '', llmProvider: '', model: '' }
const startsOn = (providers: ReturnType<typeof offered>) => composerSelection({ threadModel: undefined, profileDefault: none, providers })?.model

describe('the model a new chat starts on', () => {
  it('is the first one that is not for speech, by its name or its server\'s list', () => {
    expect(startsOn(offered(server('mine', [model('whisper-1'), model('kokoro'), model('my-ears', { speech: true }), model('qwen3'), model('llama')])))).toBe('qwen3')
  })

  it('comes from the next provider when the first one has only speech models, and is none when nothing else is offered', () => {
    const speech = server('ears', [model('whisper-1'), model('kokoro')])
    expect(startsOn(offered(speech, server('mine', [model('qwen3')])))).toBe('qwen3')
    expect(startsOn(offered(speech))).toBeUndefined()
  })

  it('can still be one of them when a person picks it', () => {
    const providers = offered(server('mine', [model('whisper-1'), model('qwen3')]))
    const picked = { instanceId: 'mine', llmProvider: 'mine', model: 'whisper-1' }
    expect(pickerListsModel(picked, providers)).toBe(true)
    expect(composerSelection({ threadModel: picked, profileDefault: none, providers })).toEqual(picked)
    expect(composerSelection({ threadModel: undefined, profileDefault: picked, providers })).toEqual(picked)
  })
})
