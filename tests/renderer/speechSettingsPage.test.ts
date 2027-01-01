// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDictationStore } from '../../src/renderer/dictation/dictationStore'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'
import { useSpeechPreferences, type RemoteSpeechModel } from '../../src/renderer/speech/speechPreferences'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { SETTINGS_SEARCH_INDEX } from '../../src/renderer/lib/settingsSearch'
import { closePage, dialog, fakes, menu, openMenu, openPage, page, pick, press, row, setUpPage, studioIs, studioOffer, STUDIO, theirs, update, type, type RemoteCall } from './speechPage'

const TTS1: RemoteSpeechModel = { model: { source: 'provider', providerId: 'openai', modelId: 'tts-1' }, label: 'TTS One', voice: 'onyx' }
const KOKORO = { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' } as const
const SCRIBE = { providerId: 'openrouter', providerLabel: 'OpenRouter', modelId: 'elevenlabs/scribe', label: 'ElevenLabs: Scribe', can: { listen: true } } as never
const preferences = () => useSpeechPreferences.getState().preferences

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  setUpPage()
})
afterEach(async () => {
  await closePage()
  vi.useRealTimers()
})

describe('Settings, Speech', () => {
  it('has one line per setting, with nothing chosen yet', async () => {
    await openPage()
    expect([...page.querySelectorAll('.settings-item-title')].map((title) => title.textContent)).toEqual([
      'Listening', 'Speaking',
      'Pause before sending', 'Leave out “um” and “uh”', 'Ignore other voices', 'Names to spell right',
      'Play a sound while you wait', 'Share this computer’s models with your devices'
    ])
    // Every row sits in a card, those under Advanced too.
    expect([...page.querySelectorAll('.settings-item-title')].filter((title) => !title.closest('.settings-group'))).toEqual([])
    expect(menu('Listening')!.textContent).toBe('Choose a model')
    expect(await openMenu('Listening')).toEqual(['  Browse all models'])
    expect([...page.querySelectorAll('.settings-item-desc')].map((text) => text.textContent)).toEqual(['None connected. Downloaded models work without one.'])
  })

  it('reads one voice list and leaves other computers idle until a menu needs them', async () => {
    const studio = vi.fn(() => studioOffer())
    fakes.studio = studio
    await openPage({ studio: 'open' })
    expect(studio).not.toHaveBeenCalled()
    expect(fakes.options).toHaveBeenCalledTimes(1)
    menu('Speaking')!.focus()
    expect(await openMenu('Speaking')).toContain('Studio')
    expect(studio).toHaveBeenCalledTimes(1)
    // Browse was highlighted before the computer's answer inserted a row above it.
    await press('Enter')
    expect(preferences().readAloudNode).toBeNull()
    expect(dialog()?.textContent).toContain('Speaking models')
  })

  it('lists only models that are ready, by where they run, and picking one picks where it runs', async () => {
    fakes.ready = ['kitten-tts-nano', 'kokoro-82m']
    fakes.online = [SCRIBE]
    await openPage({ readAloud: KOKORO, studio: 'open' })
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MThis computer')
    const [here, ...rest] = await openMenu('Speaking')
    expect([here, ...rest.filter((entry) => !entry.startsWith('  '))]).toEqual(['This computer', 'Studio'])
    expect(rest.slice(-3)).toEqual(['Studio', '  Kokoro 82M', '  Browse all models'])
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')].at(-2)!.click())
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MStudio')
    expect([preferences().readAloudNode, preferences().remoteModels[STUDIO]?.readAloud]).toEqual([STUDIO, { model: { source: 'local', modelId: 'kokoro-82m' }, label: 'Kokoro 82M' }])
    // This computer keeps its own model, one click away.
    expect(useReadAloudStore.getState().selection).toEqual(KOKORO)
    await openMenu('Speaking')
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')].find((option) => option.textContent === 'Kokoro 82M')!.click())
    expect(preferences().readAloudNode).toBeNull()
  })

  it('keeps an online model in the menu once it was picked, also after another one took its place', async () => {
    fakes.ready = ['moonshine-base']
    fakes.online = [SCRIBE]
    await openPage({ dictation: { source: 'provider', providerId: 'openrouter', modelId: 'elevenlabs/scribe', label: 'OpenRouter · ElevenLabs: Scribe' } })
    expect(menu('Listening')!.textContent).toBe('ScribeOpenRouter')
    await pick('Listening', 'Moonshine Base')
    expect(await openMenu('Listening')).toEqual(['This computer', '  Moonshine Base', 'OpenRouter', '  Scribe', '  Browse all models'])
  })

  it.each([
    ['is offline', 'closed', () => undefined, 'Studio is offline.'],
    ['has no window open', 'open', () => ({ ok: false, code: 'no_host', error: 'No window' }), 'Mousse is not open on Studio. Open it there to use its models.'],
    ['does not answer', 'open', () => Promise.reject(new Error('lost')), 'Could not read the models on Studio. Trying again.'],
    ['is on an older version', 'open', () => studioOffer({ takesModel: undefined }), 'Studio uses the model chosen there. Update Mousse there to pick another one here.'],
    ['shares nothing', 'open', () => studioOffer({ serveRemoteSpeech: false }), 'Studio does not share its models. Turn it on there in Settings, Speech.'],
    ['no longer has it', 'open', () => studioOffer(), 'TTS One is not ready on Studio.']
  ] as const)('keeps a model picked on another computer in sight, says why it is not used, and lets it be undone, while that computer %s', async (_case, state, answer, reason) => {
    fakes.ready = ['kokoro-82m']
    fakes.studio = answer
    await openPage({ studio: state, readAloud: KOKORO, preferences: { readAloudNode: STUDIO, remoteModels: { [STUDIO]: { readAloud: TTS1 } } } })
    expect(menu('Speaking')!.textContent).toBe('TTS OneStudio')
    expect(row('Speaking')!.querySelector('.settings-item-desc')!.textContent).toBe(reason)
    expect(await openMenu('Speaking')).toEqual(expect.arrayContaining(['Studio', '  TTS One']))
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')][0]!.click())
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MThis computer')
    expect(row('Speaking')!.querySelector('.settings-item-desc')).toBeNull()
  })

  it('says nothing is wrong while that computer has yet to answer, and lists its models by itself once it can', async () => {
    fakes.studio = () => new Promise(() => undefined)
    await openPage({ studio: 'open', preferences: { readAloudNode: STUDIO, remoteModels: { [STUDIO]: { readAloud: TTS1 } } } })
    expect(menu('Speaking')!.textContent).toBe('TTS OneStudio')
    expect(row('Speaking')!.querySelector('.settings-item-desc')).toBeNull()
    await closePage()
    setUpPage()
    fakes.studio = () => ({ ok: false, code: 'no_host', error: 'No window' })
    await openPage({ studio: 'open' })
    expect(await openMenu('Speaking')).toEqual(['  Browse all models'])
    fakes.studio = () => studioOffer()
    await act(async () => vi.advanceTimersByTimeAsync(3_000))
    expect([...document.querySelectorAll('[role=option]')].map((option) => option.textContent)).toEqual(['Kokoro 82M', 'Browse all models'])
  })

  it('keeps this computer\'s own online model in the menu while another computer runs speech, also one picked in an older version', async () => {
    fakes.online = [SCRIBE]
    fakes.studio = () => studioOffer({ selection: { source: 'local', modelId: 'whisper-small', label: 'Whisper Small' }, local: [theirs('whisper-small', 'Whisper Small', 'downloaded')] })
    await openPage({ studio: 'open', dictation: { source: 'provider', providerId: 'openrouter', modelId: 'elevenlabs/scribe', label: 'OpenRouter · ElevenLabs: Scribe' }, preferences: { dictationNode: STUDIO } })
    expect(await openMenu('Listening')).toEqual(['Studio', '  Whisper Small', 'OpenRouter', '  Scribe', '  Browse all models'])
  })

  it('says that the computer in use is gone rather than show or use an online model from before it, and goes on with the next pick', async () => {
    fakes.online = [SCRIBE, { providerId: 'openrouter', providerLabel: 'OpenRouter', modelId: 'hexgrad/kokoro', label: 'hexgrad: Kokoro Online', can: { speak: { voices: [] } } } as never]
    const synthesize = vi.fn()
    ;(window.mousse.readAloud as { synthesizeWithProvider?: unknown }).synthesizeWithProvider = synthesize
    const there = { model: { source: 'local' as const, modelId: 'kokoro-82m' }, label: 'Kokoro 82M' }
    await openPage({
      dictation: { source: 'provider', providerId: 'openrouter', modelId: 'elevenlabs/scribe', label: 'OpenRouter · ElevenLabs: Scribe' },
      readAloud: { source: 'provider', providerId: 'openrouter', modelId: 'hexgrad/kokoro', label: 'OpenRouter · hexgrad: Kokoro Online' },
      preferences: { gone: { dictation: STUDIO, readAloud: STUDIO }, names: { [STUDIO]: 'Studio' }, remoteModels: { [STUDIO]: { readAloud: there } } }
    })
    const reason = (title: string) => row(title)!.querySelector('.settings-item-desc')?.textContent
    expect([menu('Listening')!.textContent, menu('Speaking')!.textContent]).toEqual(['Its own choiceStudio', 'Kokoro 82MStudio'])
    expect([reason('Listening'), reason('Speaking')]).toEqual(Array(2).fill('Studio is no longer connected. Choose another model.'))
    await act(async () => page.querySelector<HTMLElement>('[aria-label="Play sample"]')!.click())
    expect(dialog()).not.toBeNull()
    expect(synthesize).not.toHaveBeenCalled()
    await act(async () => useReadAloudStore.getState().closePicker())
    // The one from before is one click away.
    await pick('Speaking', 'Kokoro Online')
    expect([menu('Speaking')!.textContent, reason('Speaking'), preferences().gone.readAloud]).toEqual(['Kokoro OnlineOpenRouter', undefined, undefined])
  })

  it('goes on with the local model of this computer once the one in use is gone, and shows it', async () => {
    fakes.ready = ['kokoro-82m']
    await openPage({ readAloud: KOKORO, preferences: { gone: { readAloud: STUDIO }, names: { [STUDIO]: 'Studio' } } })
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MThis computer')
    expect(row('Speaking')!.querySelector('.settings-item-desc')).toBeNull()
  })

  it('keeps an online model picked on another computer once this one has the same provider', async () => {
    fakes.online = [SCRIBE]
    const theirs = (modelId: string, label: string) => ({ providerId: 'openrouter', providerLabel: 'OpenRouter', modelId, label })
    fakes.studio = () => studioOffer({ providers: [theirs('elevenlabs/scribe', 'ElevenLabs: Scribe'), theirs('nova/three', 'Nova: Three')] })
    const picked = { model: { source: 'provider' as const, providerId: 'openrouter', modelId: 'elevenlabs/scribe' }, label: 'ElevenLabs: Scribe' }
    await openPage({ studio: 'open', preferences: { dictationNode: STUDIO, remoteModels: { [STUDIO]: { dictation: picked } } } })
    expect(menu('Listening')!.textContent).toBe('ScribeOpenRouter, Studio')
    expect(row('Listening')!.querySelector('.settings-item-desc')).toBeNull()
    // It stays there to be picked again after another one; what was not picked is listed once, under this computer's provider.
    expect(await openMenu('Listening')).toEqual(['Studio', '  Kokoro 82M', '  Scribe · OpenRouter', '  Browse all models'])
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')][0]!.click())
    expect(await openMenu('Listening')).toEqual(['Studio', '  Kokoro 82M', '  Scribe · OpenRouter', '  Browse all models'])
  })

  it('names the provider of an online model on another computer, where a model that runs there has the same name', async () => {
    fakes.studio = () => studioOffer({ providers: [{ providerId: 'openrouter', providerLabel: 'OpenRouter', modelId: 'hexgrad/kokoro-82m', label: 'hexgrad: Kokoro 82M' }] })
    await openPage({ studio: 'open', preferences: { readAloudNode: STUDIO, pickedOnline: { readAloud: [{ providerId: 'openrouter', modelId: 'hexgrad/kokoro-82m', node: STUDIO }] } } })
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MStudio')
    expect(await openMenu('Speaking')).toEqual(['Studio', '  Kokoro 82M', '  Kokoro 82M · OpenRouter', '  Browse all models'])
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')][1]!.click())
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MOpenRouter, Studio')
    // Also while that computer can't say what it has.
    await act(async () => studioIs('closed'))
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MOpenRouter, Studio')
    expect(await openMenu('Speaking')).toContain('  Kokoro 82M · OpenRouter')
  })

  it('uses a computer that may do nothing on this one, and never calls it disconnected', async () => {
    fakes.studio = () => studioOffer()
    await openPage({ preferences: { dictationNode: STUDIO, names: { [STUDIO]: 'Studio' } } })
    await act(async () => useComputersStore.setState({ devices: [{ node: STUDIO, name: 'Studio', kind: 'computer', state: 'open', policy: { blocked: true } }] as never }))
    expect(row('Listening')!.querySelector('.settings-item-desc')).toBeNull()
    expect(await openMenu('Listening')).toContain('Studio')
  })

  it('says what is missing when that computer has no model of its own, and when a provider stopped listing the one in use', async () => {
    fakes.online = [SCRIBE]
    fakes.studio = () => studioOffer({ selection: null })
    await openPage({ studio: 'open', preferences: { readAloudNode: STUDIO }, dictation: { source: 'provider', providerId: 'openrouter', modelId: 'elevenlabs/old', label: 'OpenRouter · ElevenLabs: Old' } })
    const reason = (title: string) => row(title)!.querySelector('.settings-item-desc')?.textContent
    expect([reason('Speaking'), reason('Listening')]).toEqual(['No model is chosen on Studio.', 'OpenRouter no longer lists this model. Choose another model.'])
  })

  it.each([
    ['a computer whose own model was used', { preferences: { readAloudNode: STUDIO } }, 'Kokoro 82MStudio', undefined],
    ['a computer that is gone', { preferences: { readAloudNode: 'node_gone' } }, 'Its own choiceUnavailable computer', 'That computer is no longer connected. Choose another model.'],
    ['a provider that is signed out', { readAloud: { source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS-1' } }, 'TTS-1OpenAI', 'OpenAI is not connected. Choose another model.'],
    ['a model that was deleted', { readAloud: KOKORO }, 'Kokoro 82MThis computer', 'Not on this computer any more. Download it again or choose another model.']
  ] as const)('still shows a choice saved before: %s', async (_case, start, shown, reason) => {
    await openPage({ studio: 'open', ...start } as never)
    expect(menu('Speaking')!.textContent).toBe(shown)
    expect(row('Speaking')!.querySelector('.settings-item-desc')?.textContent).toBe(reason)
  })

  it("offers an older computer's own choice, the one model it runs for others", async () => {
    fakes.studio = () => studioOffer({ takesModel: undefined })
    await openPage({ studio: 'open', preferences: { remoteModels: { [STUDIO]: { readAloud: TTS1 } } } })
    await pick('Speaking', 'Kokoro 82M')
    expect(preferences().readAloudNode).toBe(STUDIO)
    expect(preferences().remoteModels[STUDIO]?.readAloud).toBeUndefined()
    expect(row('Speaking')!.querySelector('.settings-item-desc')).toBeNull()
  })

  it('keeps a manually chosen ElevenLabs ID until its account name arrives', async () => {
    const model = { providerId: 'speech-elevenlabs', providerLabel: 'ElevenLabs', modelId: 'eleven_multilingual_v2', label: 'Multilingual v2' }
    const george = { id: 'george', label: 'George' }
    fakes.online = [{ ...model, can: { speak: { voices: [george], defaultVoice: george.id } } }]
    await openPage({ readAloud: { source: 'provider', ...model } })
    const input = row('Voice ID')!.querySelector('input')!
    await type(input, 'my_clone')
    await act(async () => row('Voice ID')!.querySelector('button')!.click())
    expect(preferences().voices['provider:speech-elevenlabs:eleven_multilingual_v2']).toBe('my_clone')
    const selected = () => page.querySelector('[aria-label="Voice"]')?.textContent
    expect(selected()).toBe('my_clone')
    fakes.online = [{ ...model, can: { speak: { voices: [george, { id: 'my_clone', label: 'Studio clone' }], defaultVoice: george.id } } }]
    await act(async () => {
      fakes.providersChanged('new voices')
      await vi.runOnlyPendingTimersAsync()
    })
    expect(selected()).toBe('Studio clone')
  })

  it('picks a voice for the model in use, here and on another computer', async () => {
    fakes.ready = ['kokoro-82m']
    await openPage({ readAloud: KOKORO })
    const voices = () => page.querySelector<HTMLElement>('[aria-label="Voice"]')
    await act(async () => voices()!.click())
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')].at(-1)!.click())
    expect(Object.keys(preferences().voices)).toHaveLength(1)
    await closePage()
    setUpPage()
    fakes.studio = ({ params }: RemoteCall) => studioOffer({ providers: [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'tts-1', label: 'TTS One' }], ...(params.model ? { voice: 'nova', modelVoices: ['nova', 'onyx'] } : {}) })
    await openPage({ studio: 'open', preferences: { readAloudNode: STUDIO, remoteModels: { [STUDIO]: { readAloud: TTS1 } } } })
    expect(voices()!.textContent).toBe('Onyx')
    await act(async () => voices()!.click())
    await act(async () => document.querySelector<HTMLElement>('[role=option]')!.click())
    expect(preferences().remoteModels[STUDIO]!.readAloud!.voice).toBe('nova')
  })

  it('never shows the voices of the model before for the one just picked on another computer', async () => {
    fakes.studio = ({ params }: RemoteCall) => (JSON.stringify(params.model ?? '').includes('kokoro') ? new Promise(() => undefined) : studioOffer({ voice: 'nova', modelVoices: ['nova', 'onyx'] }))
    await openPage({ studio: 'open', preferences: { readAloudNode: STUDIO, remoteModels: { [STUDIO]: { readAloud: TTS1 } } } })
    expect(page.querySelector('[aria-label="Voice"]')).not.toBeNull()
    await pick('Speaking', 'Kokoro 82M')
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MStudio')
    expect(page.querySelector('[aria-label="Voice"]')).toBeNull()
  })

  it('keeps a model chosen while a language was still downloading', async () => {
    fakes.ready = ['pocket-tts-en', 'kokoro-82m']
    let done = (_: { modelId: string; state: { status: 'downloaded' } }): void => undefined
    fakes.download.mockImplementation(() => new Promise((resolve) => (done = resolve)))
    await openPage({ readAloud: { source: 'local', modelId: 'pocket-tts-en', label: 'Pocket TTS English' } })
    await openMenu('Language')
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')].find((option) => option.textContent!.startsWith('German'))!.click())
    await pick('Speaking', 'Kokoro 82M')
    await act(async () => done({ modelId: 'pocket-tts-de', state: { status: 'downloaded' } }))
    expect(useReadAloudStore.getState().selection!.modelId).toBe('kokoro-82m')
  })

  it('downloads a language of Pocket TTS when it is chosen, and then speaks it', async () => {
    fakes.ready = ['pocket-tts-en']
    let done = (_: { modelId: string; state: { status: 'downloaded' } }): void => undefined
    fakes.download.mockImplementation(() => new Promise((resolve) => (done = resolve)))
    await openPage({ readAloud: { source: 'local', modelId: 'pocket-tts-en', label: 'Pocket TTS English' } })
    expect(menu('Speaking')!.textContent).toBe('Pocket TTSThis computer')
    await openMenu('Language')
    const german = [...document.querySelectorAll<HTMLElement>('[role=option]')].find((option) => option.textContent!.startsWith('German'))!
    expect(german.textContent).toMatch(/^GermanDownloads \d+ MB$/)
    await act(async () => german.click())
    expect(fakes.download).toHaveBeenCalledWith('pocket-tts-de')
    expect(row('Language')!.textContent).toContain('Downloading German, 0%')
    expect(useReadAloudStore.getState().selection!.modelId).toBe('pocket-tts-en')
    await act(async () => done({ modelId: 'pocket-tts-de', state: { status: 'downloaded' } }))
    expect(useReadAloudStore.getState().selection!.modelId).toBe('pocket-tts-de')
    expect(menu('Language')!.textContent).toBe('German')
  })

  it('listens in another language of TinyASR, and asks for no download when the same file has it', async () => {
    fakes.ready = ['tinyasr-en']
    fakes.download.mockImplementation(async (modelId: string) => ({ modelId, state: { status: 'downloaded' } }))
    await openPage({ dictation: { source: 'local', modelId: 'tinyasr-en', label: 'TinyASR English' } })
    expect(menu('Listening')!.textContent).toBe('TinyASRThis computer')
    const listed = await openMenu('Language')
    expect(listed.find((option) => option.startsWith('  Hindi'))).toMatch(/Downloads \d+ MB$/)
    expect(listed).toContain('  Russian')
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')].find((option) => option.textContent!.startsWith('Hindi'))!.click())
    expect(useDictationStore.getState().selection).toEqual({ source: 'local', modelId: 'tinyasr-hi', label: 'TinyASR Hindi' })
    expect(menu('Language')!.textContent).toBe('Hindi')
  })

  it('asks for the language you speak only with a model that takes one', async () => {
    fakes.ready = ['whisper-small', 'moonshine-base']
    await openPage({ dictation: { source: 'local', modelId: 'whisper-small', label: 'Whisper Small' } })
    expect(menu('Language')!.textContent).toBe('Auto-detect')
    await pick('Listening', 'Moonshine Base')
    expect(row('Language')).toBeUndefined()
  })

  it("saves voice chat's settings, and says when one was not saved", async () => {
    await openPage()
    await act(async () => page.querySelector<HTMLElement>('[aria-label="Pause before sending"]')!.click())
    await act(async () => document.querySelector<HTMLElement>('[role=option]')!.click())
    expect(update).toHaveBeenLastCalledWith({ pill: { voice: { endOfTurnMs: 500 } } })
    update.mockRejectedValueOnce(new Error('full disk'))
    await act(async () => row('Play a sound while you wait')!.querySelector<HTMLElement>('[role=switch]')!.click())
    expect(update).toHaveBeenLastCalledWith({ pill: { voice: { processingCues: false } } })
    expect(page.querySelector('[role=alert]')!.textContent).toBe('Could not save the setting. Try again.')
  })

  it('opens the model window from the last line of a menu', async () => {
    await openPage()
    await pick('Listening', 'Browse all models')
    expect(dialog()!.querySelector('h3')!.textContent).toBe('Listening models for this device')
    expect(useDictationStore.getState().selection).toBeNull()
  })

  it('has every row the settings search names', async () => {
    fakes.ready = ['pocket-tts-en', 'whisper-small']
    await openPage({ dictation: { source: 'local', modelId: 'whisper-small', label: 'Whisper Small' }, readAloud: { source: 'local', modelId: 'pocket-tts-en', label: 'Pocket TTS English' } })
    const entries = SETTINGS_SEARCH_INDEX.filter((entry) => entry.section === 'speech')
    expect(entries.filter((entry) => !page.querySelector(`[data-settings-anchor="${entry.anchor}"]`)).map((entry) => entry.title)).toEqual([])
    const words = entries.flatMap((entry) => [entry.title, ...(entry.keywords ?? [])]).map((word) => word.toLowerCase())
    for (const old of ['Read aloud', 'Dictation', 'Run on', 'Vocabulary', 'Remove filler words', 'Serve speech to other devices', 'Speech service', 'Language', 'Speed'])
      expect(words, old).toContain(old.toLowerCase())
  })
})
