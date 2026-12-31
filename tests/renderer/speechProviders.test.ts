// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDictationStore } from '../../src/renderer/dictation/dictationStore'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'
import { useSpeechPreferences } from '../../src/renderer/speech/speechPreferences'
import { cells, click, closePage, connected, dialog, fakes, menu, model, models, openMenu, openPage, page, pick, pickModel, place, press, row, setUpPage, studioOffer, STUDIO, theirs, type, type ProvidersCall, type RemoteCall } from './speechPage'

/** Settings, Speech: the speech providers of this computer and of "Studio", and the models Studio can use itself. Every key is made up. */

const KEY = 'fixture-key-one'
const TTS = { providerId: 'speech-elevenlabs', providerLabel: 'ElevenLabs', modelId: 'eleven_v3', label: 'Eleven v3' }
const ELEVEN_HERE = { source: 'provider', providerId: 'speech-elevenlabs', modelId: 'scribe', label: 'ElevenLabs · Scribe' } as const

const button = (name: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent) === name)
const field = () => dialog()!.querySelector<HTMLInputElement>('input')!
const choice = (name: string) => [...dialog()!.querySelectorAll<HTMLElement>('[role=radio]')].find((entry) => entry.querySelector('.prov-choice-label')!.textContent === name)
const said = (title: string) => row(title)!.querySelector('.settings-item-desc')!.textContent
const keyCalls = (): ProvidersCall[] => fakes.providerCalls.filter(({ method }) => method === 'providers.setSpeechKey')
const own = () => JSON.stringify([useSpeechPreferences.getState().preferences, useDictationStore.getState().selection, useReadAloudStore.getState().selection])
async function openStudio(): Promise<void> {
  await click(page.querySelector('[role=combobox][aria-label="Computer"]'))
  await click([...document.querySelectorAll('[role=option]')].find((entry) => entry.textContent === 'Studio'))
}
async function connect(name: string, key: string): Promise<void> {
  await click(button('Connect provider', page))
  await click(choice(name))
  await type(field(), key)
  await click(button('Connect', dialog()!))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  setUpPage()
})
afterEach(async () => {
  await closePage()
  vi.useRealTimers()
})

describe('the speech providers of this computer', () => {
  it('connects one, and neither shows the key again nor carries it to another choice', async () => {
    await openPage()
    await click(button('Connect provider', page))
    expect(button('Connect', dialog()!)!.disabled).toBe(true)
    await click(choice('Groq'))
    expect(field().type).toBe('password')
    await type(field(), 'fixture-key-for-groq')
    await click(choice('ElevenLabs'))
    expect(field().value).toBe('')
    await type(field(), `  ${KEY} `)
    await click(button('Connect', dialog()!))
    expect(keyCalls()).toEqual([{ node: '', method: 'providers.setSpeechKey', params: { providerId: 'speech-elevenlabs', apiKey: KEY, replace: false } }])
    expect(dialog()).toBeNull()
    expect(said('ElevenLabs')).toBe('Connected')
    expect(document.documentElement.outerHTML).not.toContain('fixture-key')
    await act(async () => vi.advanceTimersByTimeAsync(3_000))
    expect(said('ElevenLabs')).toBe('Listening and speaking')
    await click(button('Connect provider', page))
    expect(choice('ElevenLabs')).toBeUndefined()
  })

  it('keeps the dialog, with what was typed, when the key could not be saved', async () => {
    fakes.providers = async ({ method }) => { if (method === 'providers.setSpeechKey') throw Object.assign(new Error('Enter a valid API key.'), { code: 'invalid_params' }) }
    await openPage()
    await connect('Groq', KEY)
    expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe('Enter a valid API key.')
    expect(field().value).toBe(KEY)
    expect(row('Groq')).toBeUndefined()
  })

  it('replaces a key in its row, and disconnects only after asking, with what uses it now', async () => {
    fakes.connections[''] = [...connected('speech-elevenlabs', 'speech-groq'), { id: 'openrouter', label: 'OpenRouter', use: 'both' }]
    await openPage({ dictation: ELEVEN_HERE, readAloud: { ...ELEVEN_HERE, modelId: 'eleven_v3', label: 'ElevenLabs · Eleven v3' } })
    // One set up in Settings, Providers is only named.
    expect(row('OpenRouter')!.querySelector('button')).toBeNull()
    await click(button('Replace the ElevenLabs key'))
    await type(row('ElevenLabs')!.querySelector('input')!, KEY)
    await press('Enter')
    expect(keyCalls()).toMatchObject([{ params: { providerId: 'speech-elevenlabs', apiKey: KEY, replace: true } }])
    expect(row('ElevenLabs')!.querySelector('input')).toBeNull()

    await click(button('Disconnect Groq'))
    expect(said('Groq')).toBe('Listening and speaking')
    await click(button('Cancel', row('Groq')!))
    await click(button('Disconnect ElevenLabs'))
    expect(said('ElevenLabs')).toBe('Listening and Speaking use it now')
    expect(keyCalls()).toHaveLength(1)
    await click(button('Disconnect', row('ElevenLabs')!))
    expect(keyCalls().at(-1)).toMatchObject({ node: '', params: { providerId: 'speech-elevenlabs', apiKey: null } })
    expect(row('ElevenLabs')).toBeUndefined()
    expect(said('Listening')).toBe('ElevenLabs is not connected. Choose another model.')
  })

  it('connects one from Browse while there is none, for that kind only, and comes back to its models', async () => {
    fakes.providers = async ({ method }) => { if (method === 'providers.setSpeechKey') fakes.online = [{ ...TTS, can: { speak: { voices: [] } } }] }
    await openPage()
    await pick('Speaking', 'Browse all models')
    await click(place('Connect provider'))
    expect([choice('Inworld') !== undefined, choice('Soniox')]).toEqual([true, undefined])
    await click(button('Cancel', dialog()!))
    expect(dialog()!.querySelector('h3')!.textContent).toBe('Speaking models for this device')
    await click(place('Connect provider'))
    await click(choice('ElevenLabs'))
    await type(field(), KEY)
    await press('Enter')
    await act(async () => fakes.providersChanged('eleven'))
    await act(async () => vi.advanceTimersByTimeAsync(300))
    expect(place('ElevenLabs')!.getAttribute('aria-current')).toBe('true')
    expect(models().map((entry) => cells(entry)[0])).toEqual(['Eleven v3'])
    expect(place('Connect provider')).toBeUndefined()
  })
})

describe('the speech providers and models of another computer', () => {
  /** Studio's own choices and downloads, as it keeps them. */
  let studio: { dictation: Record<string, unknown> | null; readAloud: Record<string, unknown> | null; providers: unknown[]; runsElsewhere?: boolean; calls: RemoteCall[] }
  let ownBefore: string
  const openThere = async (start: Parameters<typeof openPage>[0] = {}): Promise<void> => {
    await openPage({ studio: 'open', ...start })
    await openStudio()
    ownBefore = own()
  }
  beforeEach(() => {
    studio = { dictation: null, readAloud: { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' }, providers: [], calls: [] }
    fakes.studio = (call) => {
      const { method, params } = call
      const kind = params.kind as 'dictation' | 'readAloud'
      if (method !== 'speech.options') studio.calls.push(call)
      if (method === 'speech.choose') return { ok: true, selection: (studio[kind] = { ...(params.selection as object), label: 'Chosen' }) }
      if (method === 'speech.download') return { ok: true, state: { status: 'downloaded' } }
      if (method === 'speech.delete') return { ok: true, state: { status: 'not-downloaded' }, selection: (studio[kind] = null) }
      return studioOffer({ kind, selection: studio[kind], providers: studio.providers, ...(studio.runsElsewhere ? { runsElsewhere: true } : {}), ...(kind === 'dictation' ? { local: [theirs('moonshine-base', 'Moonshine Base', 'not-downloaded')] } : {}) })
    }
  })
  afterEach(() => {
    // Nothing done on Studio's page changes what this computer uses.
    expect(own()).toBe(ownBefore)
  })

  it('connects, warns about and disconnects one there, and nothing here', async () => {
    fakes.connections[STUDIO] = connected('speech-elevenlabs')
    studio.providers = [TTS]
    studio.readAloud = { source: 'provider', providerId: 'speech-elevenlabs', modelId: 'eleven_v3', label: 'ElevenLabs · Eleven v3' }
    await openThere({ preferences: { dictationNode: STUDIO, remoteModels: { [STUDIO]: { dictation: { model: { source: 'provider', providerId: 'speech-elevenlabs', modelId: 'scribe' }, label: 'ElevenLabs · Scribe' } } } } })
    await click(button('Connect provider', page))
    expect(dialog()!.textContent).toContain('The key is saved on Studio and used only for speech.')
    await click(choice('Groq'))
    await type(field(), KEY)
    await click(button('Connect', dialog()!))
    expect(row('Groq')).toBeDefined()
    await click(button('Disconnect ElevenLabs'))
    expect(said('ElevenLabs')).toBe('Speaking uses it now, and so does this device')
    await click(button('Disconnect', row('ElevenLabs')!))
    expect(row('ElevenLabs')).toBeUndefined()
    expect(keyCalls().map(({ node, params }) => [node, params.providerId, params.apiKey])).toEqual([[STUDIO, 'speech-groq', KEY], [STUDIO, 'speech-elevenlabs', null]])
  })

  it.each([
    ['computer_outdated', 'Update Mousse on Studio to see and connect its speech providers here.'],
    ['computer_forbidden', "Studio doesn't let this computer change its speech providers. Allow it there in Settings, Devices."]
  ])('offers no way to enter a key while that computer answers %s, and still browses its models', async (code, text) => {
    fakes.providers = async ({ node }) => { if (node === STUDIO) throw Object.assign(new Error('No.'), { code }) }
    await openThere()
    expect(page.textContent).toContain(text)
    expect(button('Connect provider', page)).toBeUndefined()
    await pick('Speaking', 'Browse all models')
    expect(place('Connect provider')).toBeUndefined()
    expect(model('Kokoro 82M')).toBeDefined()
    expect(keyCalls()).toEqual([])
  })

  it('browses what that computer can use, and downloads, picks and deletes there', async () => {
    fakes.connections[STUDIO] = connected('speech-elevenlabs')
    studio.providers = [TTS]
    await openThere()
    expect(await openMenu('Speaking')).toEqual(['Studio', '  Kokoro 82M', '  Browse all models'])
    await click([...document.querySelectorAll('[role=option]')].at(-1))
    expect(dialog()!.querySelector('h3')!.textContent).toBe('Speaking models for Studio')
    expect([...document.querySelectorAll('.sp-rail-name')].map((entry) => entry.textContent)).toEqual(['Studio', 'ElevenLabs'])
    // Its own model may go too, on its own page.
    await click(button('Delete Kokoro 82M'))
    expect(menu('Speaking')!.textContent).toBe('Choose a model')
    await click(place('ElevenLabs'))
    await pickModel('Eleven v3')
    expect(dialog()).toBeNull()
    // The first model it has for a kind is used once it is there.
    await pick('Listening', 'Browse all models')
    await pickModel('Moonshine Base')
    expect(studio.calls.map(({ method, params }) => [method, params.modelId ?? (params.selection as { modelId: string }).modelId])).toEqual([
      ['speech.delete', 'kokoro-82m'], ['speech.choose', 'eleven_v3'], ['speech.download', 'moonshine-base'], ['speech.choose', 'moonshine-base']
    ])
    expect(fakes.download).not.toHaveBeenCalled()
  })

  it('warns about what was chosen on that computer after its page was read here', async () => {
    fakes.connections[STUDIO] = connected('speech-elevenlabs')
    studio.providers = [TTS]
    await openThere()
    studio.readAloud = { source: 'provider', providerId: 'speech-elevenlabs', modelId: 'eleven_v3', label: 'ElevenLabs · Eleven v3' }
    await click(button('Disconnect ElevenLabs'))
    expect(said('ElevenLabs')).toBe('Speaking uses it now')
  })

  it('asks about no disconnect while that computer does not say what it uses', async () => {
    fakes.connections[STUDIO] = connected('speech-elevenlabs')
    await openThere()
    const answer = fakes.studio
    fakes.studio = (call) => (call.method === 'speech.options' ? { ok: false, code: 'failed', error: 'No.' } : answer(call))
    await click(button('Disconnect ElevenLabs'))
    expect(said('ElevenLabs')).toBe('Could not check what uses it on Studio. Try again.')
    expect(button('Disconnect', row('ElevenLabs')!)).toBeUndefined()
    fakes.studio = answer
    await click(button('Disconnect ElevenLabs'))
    expect(button('Disconnect', row('ElevenLabs')!)).toBeDefined()
  })

  it.each([
    ['another model', () => { studio.dictation = { source: 'local', modelId: 'whisper-small', label: 'Whisper Small' } }],
    ['another computer', () => { studio.runsElsewhere = true }]
  ])('leaves %s chosen on that computer while its first download ran', async (_what, chooseThere) => {
    const downloaded = Promise.withResolvers<unknown>()
    const answer = fakes.studio
    fakes.studio = (call) => (call.method === 'speech.download' ? downloaded.promise : answer(call))
    await openThere()
    await pick('Listening', 'Browse all models')
    await pickModel('Moonshine Base')
    chooseThere()
    await act(async () => downloaded.resolve({ ok: true, state: { status: 'downloaded' } }))
    expect(studio.calls.filter(({ method }) => method === 'speech.choose')).toEqual([])
  })

  it('shows its providers also when each answer takes longer than the time between two looks', async () => {
    fakes.connections[STUDIO] = connected('speech-groq')
    fakes.providers = () => new Promise((resolve) => setTimeout(resolve, 6_000))
    await openThere()
    await act(async () => vi.advanceTimersByTimeAsync(6_100))
    expect(row('Groq')).toBeDefined()
  })

  it('shows a provider connected or taken away on that computer by itself', async () => {
    await openThere()
    expect(row('Groq')).toBeUndefined()
    fakes.connections[STUDIO] = connected('speech-groq')
    studio.providers = [{ ...TTS, providerId: 'speech-groq', providerLabel: 'Groq' }]
    await act(async () => vi.advanceTimersByTimeAsync(5_100))
    expect(row('Groq')).toBeDefined()
    await pick('Speaking', 'Browse all models')
    expect(place('Groq')).toBeDefined()
  })
})
