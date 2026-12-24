// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { DEFAULT_SPEECH_PREFERENCES, useSpeechPreferences, type RemoteSpeechModel } from '../../src/renderer/speech/speechPreferences'
import { SpeechSettings } from '../../src/renderer/speech/SpeechSettings'
import { useAppStore } from '../../src/renderer/stores/appStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const STUDIO = 'node_studio'
const TTS1: RemoteSpeechModel = { model: { source: 'provider', providerId: 'openai', modelId: 'tts-1' }, label: 'TTS One', voice: 'onyx' }
const MANIFEST = { description: '', parameters: '', license: '', homepage: '', bytes: 1 }
const OFFER = {
  ok: true,
  takesModel: true,
  selection: { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro' },
  providers: [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'tts-1', label: 'TTS One' }],
  local: [
    { ...MANIFEST, id: 'ready', label: 'Ready Voice', state: { status: 'downloaded' } },
    { ...MANIFEST, id: 'missing', label: 'Missing Voice', state: { status: 'not-downloaded' } }
  ]
}

/** What Studio answers to `speech.options`; a promise that never settles is a list still loading. */
let studio: () => unknown
let root: Root
let page: HTMLElement

function bridge(named: Record<string, unknown>): unknown {
  const make = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => (typeof key === 'string' ? (named[`${path}${key}`] ?? make(`${path}${key}.`)) : undefined),
      apply: () => (path.split('.').at(-2)?.startsWith('on') ? () => undefined : Promise.resolve(undefined))
    })
  return make('')
}

const online = (state: 'open' | 'closed') =>
  useComputersStore.setState({ devices: [{ node: STUDIO, name: 'Studio', kind: 'computer', state }] as never })
const picked = () => useSpeechPreferences.getState().preferences.remoteModels[STUDIO]?.readAloud
const row = () => page.querySelector<HTMLElement>('[aria-label="Read aloud model on Studio"]')
/** Opens the row's list and returns its options. */
async function open(): Promise<HTMLElement[]> {
  await act(async () => row()!.click())
  return [...document.querySelectorAll<HTMLElement>('[role=option]')]
}
/** Settings, Speech with read aloud on Studio. */
async function show(asked: RemoteSpeechModel | null): Promise<void> {
  useSpeechPreferences.setState({ profileId: 'default', preferences: { ...DEFAULT_SPEECH_PREFERENCES, readAloudNode: STUDIO, remoteModels: asked ? { [STUDIO]: { readAloud: asked } } : {} } })
  await act(async () => root.render(createElement(SpeechSettings)))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  localStorage.clear()
  Element.prototype.scrollIntoView = () => undefined
  studio = () => OFFER
  ;(window as unknown as { mousse: unknown }).mousse = bridge({
    'platformRequest.request': async (method: string) => (method === 'speech.remote.call' ? studio() : undefined),
    'settings.getOptions': async () => ({ llmProviders: [], voiceModels: [] }),
    'dictation.localModels': async () => [],
    'readAloud.localModels': async () => []
  })
  useAppStore.setState({ profileId: 'default', profileReady: false })
  online('open')
  page = document.body.appendChild(document.createElement('div'))
  root = createRoot(page)
})
afterEach(async () => {
  await act(async () => root.unmount())
  page.remove()
  vi.useRealTimers()
})

describe('Settings, Speech with read aloud run on another computer', () => {
  it('lists the models that are ready there, its own choice first', async () => {
    await show(null)
    expect(page.textContent).toContain('Reads messages aloud on Studio.')
    expect((await open()).map((option) => option.textContent)).toEqual(["Studio's choice (Kokoro)", 'TTS One', 'Ready Voice'])
  })

  it('lists its OpenRouter and added servers for dictation too, though a first dictation there uses neither by itself', async () => {
    studio = () => ({ ...OFFER, onlyWhenPicked: [{ providerId: 'openrouter', providerLabel: 'OpenRouter', modelId: 'scribe', label: 'Scribe' }] })
    useSpeechPreferences.setState({ profileId: 'default', preferences: { ...DEFAULT_SPEECH_PREFERENCES, dictationNode: STUDIO } })
    await act(async () => root.render(createElement(SpeechSettings)))
    await act(async () => page.querySelector<HTMLElement>('[aria-label="Dictation model on Studio"]')!.click())
    expect([...document.querySelectorAll('[role=option]')].map((option) => option.textContent)).toContain('Scribe')
  })

  it('shows the voice picked for that computer while it is away', async () => {
    online('closed')
    await show(TTS1)
    expect(page.querySelector('[aria-label="Voice on Studio"]')!.textContent).toBe('onyx')
  })

  it('names a picked model that is not ready there any more', async () => {
    studio = () => ({ ...OFFER, providers: [] })
    await show(TTS1)
    expect(row()!.textContent).toBe('TTS One (not ready on Studio)')
  })

  it.each([
    ['is offline', () => online('closed'), /Studio is offline/],
    ['has no window open', () => (studio = () => ({ ok: false, code: 'no_host', error: 'No window' })), /Mousse is not open on Studio/],
    ['does not answer', () => (studio = () => Promise.reject(new Error('lost'))), /Could not read the models on Studio. Trying again./],
    ['has not answered yet', () => (studio = () => new Promise(() => undefined)), /Checking the models on Studio/],
    ['is on an older version', () => (studio = () => ({ ...OFFER, takesModel: undefined })), /To use TTS One, update Mousse on Studio/]
  ])('keeps the pick in sight, says why it is not used, and lets it be undone, while that computer %s', async (_case, arrange, reason) => {
    arrange()
    await show(TTS1)
    expect(row()!.textContent).toBe('TTS One')
    expect(page.textContent).toMatch(reason)
    const options = await open()
    expect(options.map((option) => option.textContent)).toEqual([expect.stringMatching(/^Studio's choice/), 'TTS One'])
    await act(async () => options[0]!.click())
    expect(picked()).toBeUndefined()
  })

  it('says how to get the list when that computer is on an older version', async () => {
    studio = () => ({ ...OFFER, takesModel: undefined })
    await show(null)
    expect(page.textContent).toContain('To pick a model here, update Mousse on Studio.')
    expect(row()).toBeNull()
  })

  it('lists the models by itself once that computer can answer', async () => {
    studio = () => ({ ok: false, code: 'no_host', error: 'No window' })
    await show(TTS1)
    expect(page.textContent).toMatch(/Mousse is not open on Studio/)
    studio = () => OFFER
    await act(async () => vi.advanceTimersByTimeAsync(3_000))
    expect(page.textContent).toContain('Runs on Studio. Its own choice stays as it is.')
    expect(await open()).toHaveLength(3)
  })
})
