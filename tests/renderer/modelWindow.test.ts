// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDictationStore } from '../../src/renderer/dictation/dictationStore'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'
import { useSpeechPreferences } from '../../src/renderer/speech/speechPreferences'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { priceText } from '../../src/renderer/speechModels/modelColumns'
import { SPEECH_PROVIDERS } from '../../src/shared/speechProviders'
import type { VoiceModel } from '../../src/shared/voiceModels'
import { cells, click, closePage, dialog, fakes, model, models, openPage, pickModel, place, press, setUpPage, studioOffer, STUDIO, theirs, type, type RemoteCall } from './speechPage'

const BASE = { source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' } as const
const heard = (modelId: string, label: string, listen?: number | 'varies'): VoiceModel => ({ providerId: 'openrouter', providerLabel: 'OpenRouter', modelId, label, can: { listen: true }, ...(listen === undefined ? {} : { price: { listen } }) })
const ONLINE = [heard('el/scribe', 'ElevenLabs: Scribe', 0.2), heard('qwen/asr', 'Qwen: ASR Flash', 'varies'), heard('nv/parakeet', 'NVIDIA: Parakeet Cloud', 0.012), heard('fish/pro:free', 'Fish Audio: Pro (free)', 0), heard('new/one', 'New: One')]
const opened = (kind: 'dictation' | 'readAloud' = 'dictation') => act(async () => (kind === 'dictation' ? useDictationStore : useReadAloudStore).getState().openPicker())
const names = () => models().map((row) => row.querySelector('.sp-pick')!.textContent)
const search = () => dialog()!.querySelector<HTMLInputElement>('input')!
const heads = () => [...dialog()!.querySelectorAll('[role=columnheader]')].map((head) => head.textContent)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  setUpPage()
})
afterEach(async () => {
  await closePage()
  vi.useRealTimers()
})

describe('Browse all models', () => {
  it('shows this computer’s models: the one in use first, then the ready ones, with what tells them apart', async () => {
    fakes.ready = ['moonshine-base', 'whisper-small']
    await openPage({ dictation: BASE })
    await opened()
    expect(heads()).toEqual(['Model', 'Languages', 'Wrong words', 'Size'])
    expect(cells(models()[0]!)).toEqual(['Moonshine Base', 'English', '1 in 10', 'In use'])
    expect(cells(models()[1]!)).toEqual(['Whisper Small', '99', '—', 'Ready'])
    expect(cells(model('Parakeet Unified English')!)).toEqual(['Parakeet Unified EnglishRecommended', 'English', '1 in 17', expect.stringMatching(/^\d+ MB$/)])
    expect(place('This computer')!.textContent).toBe(`This computer${models().length}`)
  })

  it('fills in the online models that come in while it is open, also when a second list comes late', async () => {
    await openPage()
    await opened()
    const listed = async (voices: string, online: VoiceModel[]) => {
      fakes.online = online
      await act(async () => {
        fakes.providersChanged(voices)
        await vi.advanceTimersByTimeAsync(900)
      })
      return place('OpenRouter')?.textContent
    }
    expect(place('OpenRouter')).toBeFalsy()
    expect(await listed('first list', ONLINE.slice(0, 2))).toBe('OpenRouter2')
    expect(await listed('both lists', ONLINE)).toBe(`OpenRouter${ONLINE.length}`)
  })

  it('uses a ready model with one click, and closes', async () => {
    fakes.ready = ['moonshine-base', 'whisper-small']
    await openPage({ dictation: BASE })
    await opened()
    await pickModel('Whisper Small')
    expect(useDictationStore.getState().selection).toEqual({ source: 'local', modelId: 'whisper-small', label: 'Whisper Small' })
    expect(dialog()).toBeNull()
  })

  it('downloads a model with one click, shows how far it is, and cancels it on that line', async () => {
    fakes.ready = ['moonshine-base']
    await openPage({ dictation: BASE })
    await opened()
    const before = names()
    await pickModel('Whisper Small')
    await pickModel('Whisper Small')
    expect(fakes.download.mock.calls).toEqual([['whisper-small']])
    await act(async () => fakes.status({ modelId: 'whisper-small', state: { status: 'downloading', receivedBytes: 62, totalBytes: 100 } }))
    expect(model('Whisper Small')!.querySelector('[role=progressbar]')!.getAttribute('aria-valuenow')).toBe('62')
    expect(names()).toEqual(before)
    await click(model('Whisper Small')!.querySelector('[aria-label="Cancel the download of Whisper Small"]'))
    expect(fakes.cancel).toHaveBeenCalledWith('whisper-small')
    expect(useDictationStore.getState().selection).toEqual(BASE)
  })

  it('keeps the model in use when another download ends, but uses the first one ever', async () => {
    fakes.download.mockImplementation(async (modelId) => ({ modelId, state: { status: 'downloaded' } }))
    await openPage()
    await opened()
    await pickModel('Whisper Small')
    expect(useDictationStore.getState().selection!.modelId).toBe('whisper-small')
    expect(dialog()).not.toBeNull()
    await pickModel('Moonshine Base')
    expect(cells(model('Moonshine Base')!).at(-1)).toBe('Ready')
    expect(useDictationStore.getState().selection!.modelId).toBe('whisper-small')
  })

  it('goes on with the recording that waited for a first model', async () => {
    fakes.download.mockImplementation(async (modelId) => ({ modelId, state: { status: 'downloaded' } }))
    await openPage()
    const record = vi.fn()
    await act(async () => useDictationStore.getState().openPicker(record))
    await pickModel('Whisper Small')
    expect(record).toHaveBeenCalledOnce()
    expect(dialog()).toBeNull()
  })

  it('says what went wrong with a download, and tries it again', async () => {
    fakes.download.mockImplementation(async (modelId) => ({ modelId, state: { status: 'error', message: 'The disk is full.' } }))
    await openPage()
    await opened()
    await pickModel('Whisper Small')
    expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe('Whisper Small: The disk is full.')
    expect(cells(model('Whisper Small')!).at(-1)).toBe('Try again')
    expect(useDictationStore.getState().selection).toBeNull()
    await pickModel('Whisper Small')
    expect(fakes.download).toHaveBeenCalledTimes(2)
  })

  it('deletes a downloaded model, and leaves it in the list when that fails', async () => {
    fakes.ready = ['moonshine-base', 'whisper-small']
    await openPage({ dictation: BASE })
    await opened()
    fakes.remove.mockRejectedValueOnce(new Error('In use by another program.'))
    await click(model('Whisper Small')!.querySelector('[aria-label="Delete Whisper Small"]'))
    expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe('Could not delete Whisper Small: In use by another program.')
    expect(cells(model('Whisper Small')!).at(-1)).toBe('Ready')
    await click(model('Moonshine Base')!.querySelector('[aria-label="Delete Moonshine Base"]'))
    expect(cells(model('Moonshine Base')!).at(-1)).toMatch(/MB$/)
    expect(useDictationStore.getState().selection).toBeNull()
    expect(document.activeElement).toBe(model('Moonshine Base')!.querySelector('.sp-pick'))
  })

  it('says who gets your voice, and shows makers and prices without guessing one', async () => {
    fakes.online = ONLINE
    await openPage()
    await opened()
    await click(place('OpenRouter'))
    expect(dialog()!.querySelector('.sp-note')!.textContent).toBe('Your voice is sent to OpenRouter and the model’s maker.')
    expect(heads()).toEqual(['Model', 'Maker', 'Per hour'])
    expect(models().map(cells)).toEqual([['Scribe', 'ElevenLabs', '$0.20'], ['ASR Flash', 'Qwen', 'Varies'], ['Parakeet Cloud', 'NVIDIA', '$0.012'], ['Pro', 'Fish Audio', 'Free'], ['One', 'New', '']])
    const price = () => [...dialog()!.querySelectorAll<HTMLElement>('[role=columnheader]')].at(-1)!
    const sort = () => click(price().querySelector('button'))
    await sort()
    expect([price().getAttribute('aria-sort'), ...names()]).toEqual(['ascending', 'Pro', 'Parakeet Cloud', 'Scribe', 'ASR Flash', 'One'])
    await sort()
    expect([price().getAttribute('aria-sort'), ...names()]).toEqual(['descending', 'Scribe', 'Parakeet Cloud', 'Pro', 'ASR Flash', 'One'])
    await sort()
    expect([price().getAttribute('aria-sort'), names()[0]]).toEqual(['none', 'Scribe'])
  })

  it('leaves out the columns a provider fills with nothing', async () => {
    fakes.online = [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'whisper-1', label: 'Whisper', can: { listen: true } }]
    await openPage()
    await opened()
    await click(place('OpenAI'))
    expect(heads()).toEqual(['Model', ''])
    expect(dialog()!.querySelector('.sp-note')!.textContent).toBe('Your voice is sent to OpenAI.')
  })

  it('searches every place at once', async () => {
    fakes.online = ONLINE
    await openPage()
    await opened()
    await type(search(), 'parakeet')
    expect([...dialog()!.querySelectorAll('.sp-g')].map((title) => title.textContent)).toEqual(['This computer', 'OpenRouter'])
    expect(names()).toEqual(expect.arrayContaining(['Parakeet Unified English', 'Parakeet Cloud']))
    expect(dialog()!.querySelector('.sp-rail .on')).toBeNull()
    await type(search(), 'nothing like this')
    expect(dialog()!.querySelector('.sp-empty')!.textContent).toBe('No models match.')
  })

  it('works from the keyboard alone', async () => {
    fakes.ready = ['moonshine-base', 'whisper-small']
    await openPage({ dictation: BASE })
    await opened()
    expect(document.activeElement).toBe(search())
    await press('ArrowDown')
    await press('ArrowDown')
    expect(document.activeElement!.textContent).toBe('Whisper Small')
    // One tab stop: the row in focus, and what it offers.
    expect([...dialog()!.querySelectorAll<HTMLElement>('.sp-scroll button')].filter((button) => button.tabIndex === 0).map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['Whisper Small', 'Delete Whisper Small'])
    await press('ArrowUp')
    await press('ArrowUp')
    expect(document.activeElement).toBe(search())
  })

  it('downloads a model onto another computer and uses it there, with its progress', async () => {
    let finish = (_answer: unknown): void => undefined
    const calls: RemoteCall[] = []
    let there = false
    fakes.studio = (call) => {
      if (call.method === 'speech.options') return studioOffer(there ? { local: [theirs('kokoro-82m', 'Kokoro 82M', 'downloaded'), theirs('kitten-tts-nano', 'Kitten TTS Nano', 'downloaded')] } : {})
      calls.push(call)
      return new Promise((resolve) => (finish = resolve))
    }
    await openPage({ studio: 'open' })
    await opened('readAloud')
    await click(place('Studio'))
    expect(cells(model('Kitten TTS Nano')!).at(-1)).toBe('90 MB')
    await pickModel('Kitten TTS Nano')
    expect(calls.map(({ method, params }) => [method, params])).toEqual([['speech.download', { kind: 'readAloud', modelId: 'kitten-tts-nano' }]])
    await act(async () => fakes.progress({ requestId: calls[0]!.requestId, node: STUDIO, data: { type: 'status', state: { status: 'downloading', receivedBytes: 40, totalBytes: 100 } } }))
    expect(cells(model('Kitten TTS Nano')!).at(-1)).toBe('40%')
    there = true
    await act(async () => finish({ ok: true, state: { status: 'downloaded' } }))
    // The first model ever is used, where it is.
    expect(useSpeechPreferences.getState().preferences.readAloudNode).toBe(STUDIO)
    expect(useSpeechPreferences.getState().preferences.remoteModels[STUDIO]!.readAloud!.model).toEqual({ source: 'local', modelId: 'kitten-tts-nano' })
    expect(cells(model('Kitten TTS Nano')!).at(-1)).toBe('In use')
    // That computer reads with Kokoro itself: it is not deleted from here.
    expect(model('Kokoro 82M')!.querySelector('[aria-label^=Delete]')).toBeNull()
    expect(model('Kitten TTS Nano')!.querySelector('[aria-label^=Delete]')).not.toBeNull()
  })

  it('follows a download that computer started by itself', async () => {
    let done = false
    fakes.studio = () => studioOffer({ local: [theirs('kitten-tts-nano', 'Kitten TTS Nano', done ? 'downloaded' : 'downloading')] })
    await openPage({ studio: 'open' })
    await opened('readAloud')
    await click(place('Studio'))
    expect(cells(model('Kitten TTS Nano')!).at(-1)).toBe('0%')
    done = true
    await act(async () => vi.advanceTimersByTimeAsync(3_000))
    expect(cells(model('Kitten TTS Nano')!).at(-1)).toBe('Ready')
  })

  it('offers what another computer is signed in to, and says who gets the text', async () => {
    fakes.studio = () => studioOffer({ providers: [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'tts-1', label: 'TTS One' }, { providerId: 'openrouter', providerLabel: 'OpenRouter', modelId: 'el/flash', label: 'ElevenLabs: Flash' }] })
    fakes.online = [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'tts-1', label: 'TTS One', can: { speak: { voices: [] } } }]
    await openPage({ studio: 'open' })
    await opened('readAloud')
    await click(place('Studio'))
    // OpenAI is connected here too, so its models are under OpenAI.
    expect(names()).not.toContain('TTS One')
    expect([...dialog()!.querySelectorAll('.sp-g')].map((title) => title.textContent)).toEqual(['OpenRouter, signed in on Studio. The text of replies is sent to OpenRouter and the model’s maker.'])
    await pickModel('Flash')
    expect(useSpeechPreferences.getState().preferences.remoteModels[STUDIO]!.readAloud).toEqual({ model: { source: 'provider', providerId: 'openrouter', modelId: 'el/flash' }, label: 'OpenRouter · ElevenLabs: Flash' })
  })

  it('lists the own server of another computer, though this one has a server with the same id', async () => {
    const server = { providerId: 'local-server', providerLabel: 'My server', modelId: 'speaker', label: 'speaker' }
    fakes.studio = () => studioOffer({ providers: [server] })
    fakes.online = [{ ...server, can: { speak: { voices: [] } } }]
    await openPage({ studio: 'open' })
    await opened('readAloud')
    await click(place('Studio'))
    expect(names()).toContain('speaker')
  })

  it('takes a cancelled download off its line though that computer still says it is downloading', async () => {
    let state: 'downloading' | 'not-downloaded' = 'downloading'
    let started = false
    fakes.studio = (call) => {
      if (call.method === 'speech.options') return studioOffer({ local: [theirs('kitten-tts-nano', 'Kitten TTS Nano', started ? state : 'not-downloaded')] })
      if (call.method === 'speech.download') return (started = true, new Promise(() => undefined))
      // Its answer to the cancel comes while it is still stopping.
      return { ok: true, state: { status: 'downloading', receivedBytes: 15, totalBytes: 100 } }
    }
    await openPage({ studio: 'open' })
    await opened('readAloud')
    await click(place('Studio'))
    await pickModel('Kitten TTS Nano')
    expect(cells(model('Kitten TTS Nano')!).at(-1)).toBe('0%')
    await click(model('Kitten TTS Nano')!.querySelector('[aria-label="Cancel the download of Kitten TTS Nano"]'))
    expect(cells(model('Kitten TTS Nano')!).at(-1)).toBe('90 MB')
    await act(async () => vi.advanceTimersByTimeAsync(2_500))
    state = 'not-downloaded'
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    expect(cells(model('Kitten TTS Nano')!).at(-1)).toBe('90 MB')
  })

  it('says that it is reading the models of a computer that has yet to answer', async () => {
    fakes.studio = () => new Promise(() => undefined)
    await openPage({ studio: 'open' })
    await opened('readAloud')
    await click(place('Studio'))
    expect(dialog()!.querySelector('[role=status]')!.textContent).toBe('Reading the models on Studio')
  })

  it('never shows a price as nothing', () => {
    expect([0, 0.0001, 0.0005, 0.012, 0.36].map((price) => priceText('dictation', price))).toEqual(['Free', 'under $0.001', '$0.001', '$0.012', '$0.36'])
  })

  it('says why a computer that is away or shares nothing cannot be used, and does nothing on a click', async () => {
    await openPage({ studio: 'closed' })
    await opened('readAloud')
    await click(place('Studio'))
    expect([place('Studio')!.className, dialog()!.querySelector('.sp-note')!.textContent]).toEqual(['on offline', 'Studio is offline.'])
    await closePage()
    setUpPage()
    const asked: string[] = []
    fakes.studio = ({ method }) => (asked.push(method), studioOffer({ serveRemoteSpeech: false }))
    await openPage({ studio: 'open' })
    await opened('readAloud')
    await click(place('Studio'))
    await pickModel('Kitten TTS Nano')
    await pickModel('Kokoro 82M')
    expect(new Set(asked)).toEqual(new Set(['speech.options']))
    expect(useSpeechPreferences.getState().preferences.readAloudNode).toBeNull()
  })

  it('deletes every language of Pocket TTS, shown as one model', async () => {
    fakes.ready = ['pocket-tts-en', 'pocket-tts-de']
    await openPage()
    await opened('readAloud')
    expect(cells(model('Pocket TTS')!)).toEqual(['Pocket TTS', '7', '8', 'Ready'])
    expect(names().filter((name) => name === 'Pocket TTS')).toHaveLength(1)
    await click(model('Pocket TTS')!.querySelector('[aria-label="Delete Pocket TTS"]'))
    expect(fakes.remove.mock.calls.map(([id]) => id).sort()).toEqual(['pocket-tts-de', 'pocket-tts-en'])
  })

  it('keeps tooltips off the rows, where one would block the row above', async () => {
    await openPage()
    await opened()
    const titled = [...dialog()!.querySelectorAll<HTMLElement>('.sp-rail [title], .sp-main [title]')]
    expect(titled.length).toBeGreaterThan(models().length)
    expect(titled.filter((entry) => !entry.closest('[data-tooltip-placement]'))).toEqual([])
  })

  it('shows each provider’s own logo, by its models and where it is connected, and a plain mark for one without', async () => {
    const online = (providerId: string, providerLabel: string): VoiceModel => ({ providerId, providerLabel, modelId: 'one', label: 'One', can: { listen: true } })
    fakes.online = [online('speech-elevenlabs', 'ElevenLabs'), online('speech-groq', 'Groq'), online('openrouter', 'OpenRouter'), online('local-studio', 'My server'), online('newcomer', 'Newcomer')]
    await openPage({ studio: 'open' })
    await opened()
    const logo = (entry?: Element | null) => entry?.querySelector('[data-provider-icon]')?.getAttribute('data-provider-icon')
    expect(['ElevenLabs', 'Groq', 'OpenRouter', 'Newcomer'].map((name) => logo(place(name)))).toEqual(['elevenlabs', 'groq', 'openrouter', 'generic'])
    // A computer is no provider.
    expect(['This computer', 'Studio', 'My server'].map((name) => logo(place(name)))).toEqual([undefined, undefined, undefined])
    await click(place('Connect provider'))
    const offered = [...dialog()!.querySelectorAll('.sp-connect')]
    expect(offered.map((entry) => entry.textContent)).toEqual(Object.values(SPEECH_PROVIDERS).filter((name) => !['ElevenLabs', 'Groq', 'Inworld'].includes(name)))
    expect(offered.map(logo)).toEqual(['cartesia', 'deepgram', 'mistral', 'openai', 'openrouter', 'sarvam', 'soniox', 'together', 'vercel', 'xai'])
  })

  it('refreshes a provider’s models on a click, once at a time, and says what went wrong', async () => {
    const eleven = (list?: VoiceModel['list']): VoiceModel => ({ providerId: 'speech-elevenlabs', providerLabel: 'ElevenLabs', modelId: 'scribe', label: 'Scribe', can: { listen: true }, ...(list ? { list } : {}) })
    const groq: VoiceModel = { ...eleven(), providerId: 'speech-groq', providerLabel: 'Groq' }
    fakes.online = [eleven('ok'), groq]
    await openPage()
    await opened()
    const button = () => dialog()!.querySelector('[aria-label^="Refresh the models"]')
    const notes = () => [...dialog()!.querySelectorAll('p.sp-note')].map((note) => note.textContent)
    await click(place('Groq'))
    expect(button()).toBeNull()
    await click(place('ElevenLabs'))
    expect(notes()).toEqual([])
    let fail!: (error: Error) => void
    fakes.refresh.mockImplementationOnce(() => new Promise((_done, reject) => { fail = reject }))
    await click(button())
    await click(button())
    expect(fakes.refresh.mock.calls).toEqual([['speech-elevenlabs']])
    expect(button()!.getAttribute('aria-busy')).toBe('true')
    await act(async () => fail(new Error('The service is not running.')))
    expect(button()!.getAttribute('aria-busy')).toBeNull()
    expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe('Could not refresh the models of ElevenLabs: The service is not running.')
    for (const [list, said] of [['denied', /does not let this key/], ['failed', /Could not read/]] as const) {
      fakes.online = [eleven(list), groq]
      await act(async () => {
        fakes.providersChanged(list)
        await vi.advanceTimersByTimeAsync(900)
      })
      expect(notes().some((note) => said.test(note!))).toBe(true)
      expect(names()).toEqual(['Scribe'])
    }
  })

  it.each(['dictation', 'readAloud'] as const)('never carries a key typed for one %s provider to another', async (kind) => {
    await openPage()
    await opened(kind)
    const picker = dialog()
    const choose = (name: string) => click([...picker!.querySelectorAll('button')].find((button) => button.textContent === name))
    await click(place('Connect provider'))
    await choose('ElevenLabs')
    await type(search(), 'fixture-eleven-key')
    await click(place('Connect provider'))
    await choose('Vercel AI Gateway')
    expect(dialog()).toBe(picker)
    expect(search().type).toBe('password')
    expect(search().value).toBe('')
    expect(useAppStore.getState().settingsOpen).toBe(false)
  })
})
