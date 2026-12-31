// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A bridge where anything not named below answers with nothing, and a listener registration returns its remover. */
function bridge(named: Record<string, unknown>): unknown {
  const make = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => (typeof key === 'string' ? (named[`${path}${key}`] ?? make(`${path}${key}.`)) : undefined),
      apply: () => (path.split('.').at(-2)?.startsWith('on') ? () => undefined : Promise.resolve(undefined))
    })
  return make('')
}

afterEach(() => {
  vi.resetModules()
})

const LISTED = { providerId: 'local-server', providerLabel: 'My server', label: 'A model', can: { listen: true } }

/** The app's real speech host with one job from a phone: what it answers and when it said it was working. */
async function serve(job: Record<string, unknown>, remote: (method: string, params: Record<string, unknown>) => unknown = () => undefined, settings: unknown = {}) {
  const working: boolean[] = []
  let announced = false
  let finish: (answer: unknown) => void = () => undefined
  const finished = new Promise<unknown>((resolve) => (finish = resolve))
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'speech.host.wait') {
      if (announced) return new Promise(() => undefined)
      announced = true
      return { jobs: [{ id: 'sj_wiring_job', op: job.op, kind: job.kind }], cancelled: [] }
    }
    if (method === 'speech.host.take') return { job: { id: params?.id, params: {}, ...job } }
    if (method === 'speech.host.finish') finish(params?.result)
    if (method === 'speech.remote.call') return remote(String(params?.method), params?.params as Record<string, unknown>)
    return { active: true }
  })
  ;(window as unknown as { mousse: unknown }).mousse = bridge({
    'platformRequest.request': request,
    'settings.get': async () => settings,
    'speech.setWorking': async (busy: boolean) => void working.push(busy),
    'settings.getOptions': async () => ({ llmProviders: [], voiceModels: [{ ...LISTED, modelId: 'unclear', unsaid: true }, { ...LISTED, modelId: 'whisper-1' }] }),
    'dictation.localModels': async () => [],
    'readAloud.localModels': async () => []
  })
  const { PhoneSpeechHost } = await import('../../src/renderer/speechRelay/PhoneSpeechHost')
  const root = createRoot(document.createElement('div'))
  await act(async () => root.render(createElement(PhoneSpeechHost)))
  const answer = await finished
  await vi.waitFor(() => expect(working).toEqual([true, false]))
  await act(async () => root.unmount())
  return answer
}

it('the window says it works while it runs a job another device sent, stops after, and offers no model whose server does not say what it does', async () => {
  const answer = JSON.stringify(await serve({ op: 'options', kind: 'dictation' }))
  expect(answer).toContain('"modelId":"whisper-1"')
  expect(answer).not.toContain('unclear')
})

it("tells a phone whether voice chat here makes the waiting sound, on unless switched off", async () => {
  expect(await serve({ op: 'options', kind: 'readAloud' }, undefined, { pill: { voice: { processingCues: false } } })).toMatchObject({ processingCues: false })
  expect(await serve({ op: 'options', kind: 'readAloud' })).toMatchObject({ processingCues: true })
})

it("saves a phone's pick for the computer this window runs speech on, and changes nothing there", async () => {
  const { useSpeechPreferences } = await import('../../src/renderer/speech/speechPreferences')
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const saved = () => {
    useSpeechPreferences.setState({ profileId: null })
    useSpeechPreferences.getState().syncProfile(useAppStore.getState().profileId)
    return useSpeechPreferences.getState().preferences.remoteModels
  }
  useSpeechPreferences.getState().syncProfile(useAppStore.getState().profileId)
  useSpeechPreferences.getState().setDictationNode('node_studio')
  useSpeechPreferences.getState().setRemoteModel('node_studio', 'dictation', { model: { source: 'provider', providerId: 'openai', modelId: 'whisper-1' }, label: 'Whisper 1' })
  const sent: string[] = []
  const pick = { source: 'provider', providerId: 'openrouter', modelId: 'openai/whisper-large-v3' }
  const answer = await serve({ op: 'choose', kind: 'dictation', params: { selection: pick }, from: { node: 'node_phone', computer: false } }, (method) => {
    sent.push(method)
    return { ok: true, takesModel: true, kind: 'dictation', selection: null, providers: [], onlyWhenPicked: [{ ...pick, providerLabel: 'OpenRouter', label: 'Whisper Large V3' }], local: [] }
  })
  expect(answer).toMatchObject({ ok: true, selection: pick })
  expect(saved()).toEqual({ node_studio: { dictation: { model: pick, label: 'OpenRouter · Whisper Large V3' } } })
  expect(sent).toEqual(['speech.options'])
})

it("a phone's pick for this computer ends the wait for the computer that is gone", async () => {
  const { useSpeechPreferences } = await import('../../src/renderer/speech/speechPreferences')
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useSpeechPreferences.getState().syncProfile(useAppStore.getState().profileId)
  const { preferences } = useSpeechPreferences.getState()
  useSpeechPreferences.setState({ preferences: { ...preferences, gone: { dictation: 'node_gone', readAloud: 'node_gone' } } })
  expect(await serve({ op: 'choose', kind: 'dictation', params: { selection: { source: 'provider', providerId: 'local-server', modelId: 'whisper-1' } } })).toMatchObject({ ok: true })
  expect(useSpeechPreferences.getState().preferences.gone).toEqual({ readAloud: 'node_gone' })
})

it('tells another computer that a third one runs speech here, never which, and a model it then chooses is the one this computer uses', async () => {
  const { useSpeechPreferences } = await import('../../src/renderer/speech/speechPreferences')
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useSpeechPreferences.getState().syncProfile(useAppStore.getState().profileId)
  useSpeechPreferences.getState().setDictationNode('node_laptop')
  const { preferences } = useSpeechPreferences.getState()
  useSpeechPreferences.setState({ preferences: { ...preferences, names: { node_laptop: 'My nickname for it' } } })
  const from = { node: 'node_desk', computer: true }
  const told = await serve({ op: 'options', kind: 'dictation', from })
  expect(told).toMatchObject({ runsElsewhere: true })
  expect(JSON.stringify(told)).not.toMatch(/nickname|node_laptop/)
  expect(await serve({ op: 'choose', kind: 'dictation', from, params: { selection: { source: 'provider', providerId: 'local-server', modelId: 'whisper-1' } } })).toMatchObject({ ok: true })
  expect(useSpeechPreferences.getState().preferences.dictationNode).toBeNull()
  expect(await serve({ op: 'options', kind: 'dictation', from })).not.toHaveProperty('runsElsewhere')
})
