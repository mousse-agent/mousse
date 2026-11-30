/**
 * A computer's private lists carry its model-list revision (stage 8 of #2287): it moves when a provider or its
 * models change, and the lists stream publishes a new snapshot then, so another computer reads its models again.
 * A phone's lists carry none. The harness is scripted: what it lists, and its change events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MmsListsSource } from '../../../../src/mms/bridge/remote/MmsListsSource'
import { ModelListRevision } from '../../../../src/mms/bridge/remote/modelListRevision'
import type { HarnessGatewayEvent } from '../../../../src/mms/harness/gateway'
import type { LlmProviderOption } from '../../../../src/shared/settings'

const services = () =>
  ({
    projects: { listProjects: () => [] },
    threads: { listAllThreads: () => [], on: () => undefined, off: () => undefined },
    orchestrator: { getTurnSnapshot: () => ({}), on: () => undefined, off: () => undefined },
    threadRuntimes: { getActivitySnapshot: () => ({}), on: () => undefined, off: () => undefined },
    questions: { on: () => undefined, off: () => undefined },
    events: { on: () => undefined, off: () => undefined },
    platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } }
  }) as never

const claude = (models: string[]): LlmProviderOption => ({ id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: models.map((id) => ({ id, label: id })) }) as LlmProviderOption

describe("a computer's model-list revision", () => {
  let listed: LlmProviderOption[]
  let model: string
  let harnessListeners: Set<(event: HarnessGatewayEvent) => void>
  let saved: Set<() => void>
  let revision: ModelListRevision

  const harnessSays = (scope: 'device' | 'project') => {
    for (const listener of harnessListeners) listener({ type: 'snapshots', data: { scope: scope === 'device' ? { kind: 'device' } : { kind: 'project', projectId: 'p' }, snapshots: [] } } as HarnessGatewayEvent)
  }
  const settingSaved = () => { for (const listener of saved) listener() }

  beforeEach(() => {
    vi.useFakeTimers()
    listed = [claude(['opus'])]
    model = 'opus'
    harnessListeners = new Set()
    saved = new Set()
    revision = new ModelListRevision({
      harness: {
        listedLlmProviders: () => listed,
        instances: { subscribe: (listener) => { harnessListeners.add(listener); return () => harnessListeners.delete(listener) } }
      },
      settings: { get: () => ({ provider: { llmProvider: 'claude-subscription', model, instanceId: 'claude' } }) as never },
      onSettingsSaved: (listener) => { saved.add(listener); return () => saved.delete(listener) }
    })
  })
  afterEach(() => vi.useRealTimers())

  it('is in the private lists only', () => {
    expect(new MmsListsSource(services(), undefined, { private: true, models: revision }).snapshot().models).toEqual(expect.any(String))
    expect(new MmsListsSource(services(), undefined, { models: revision }).snapshot()).not.toHaveProperty('models')
  })

  // What happens on the computer, what the harness or the settings say of it, and whether the lists publish again.
  it.each<[string, () => void, () => void, boolean]>([
    ['a model is added (a refresh, or a sign-in that lists more)', () => { listed = [claude(['opus', 'sonnet'])] }, () => harnessSays('device'), true],
    ['a provider signs out (it lists nothing while it cannot run)', () => { listed = [] }, () => harnessSays('device'), true],
    ['a provider is added', () => { listed = [claude(['opus']), { id: 'codex', instanceId: 'codex', label: 'Codex', models: [{ id: 'gpt', label: 'GPT' }] } as LlmProviderOption] }, () => harnessSays('device'), true],
    ['the default model changes', () => { model = 'sonnet' }, settingSaved, true],
    ['a check ends with the same models', () => undefined, () => harnessSays('device'), false],
    ['another setting is saved', () => undefined, settingSaved, false],
    ["a project's view of the providers changes", () => { listed = [claude(['opus', 'sonnet'])] }, () => harnessSays('project'), false]
  ])('when %s, moves and publishes: %s', (_name, change, signal, publishes) => {
    const source = new MmsListsSource(services(), undefined, { private: true, models: revision })
    const changed = vi.fn()
    const stop = source.watch(changed)
    const before = source.snapshot().models
    change()
    signal()
    vi.advanceTimersByTime(1_000)
    expect(changed).toHaveBeenCalledTimes(publishes ? 1 : 0)
    expect(source.snapshot().models !== before).toBe(publishes)
    stop()
    // A stopped watch leaves nothing subscribed.
    expect(harnessListeners.size).toBe(0)
    expect(saved.size).toBe(0)
  })

  it('is absent without a harness, so the reader reads models as it does for an older computer', () => {
    const none = new ModelListRevision({ settings: { get: () => ({ provider: { llmProvider: 'claude-subscription', model: 'opus' } }) as never } })
    expect(new MmsListsSource(services(), undefined, { private: true, models: none }).snapshot()).not.toHaveProperty('models')
  })
})
