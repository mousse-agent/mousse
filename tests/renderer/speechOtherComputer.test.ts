// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDictationStore } from '../../src/renderer/dictation/dictationStore'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'
import { useSpeechPreferences } from '../../src/renderer/speech/speechPreferences'
import { click, closePage, fakes, menu, openPage, page, pick, row, setUpPage, studioOffer, STUDIO, theirs, type RemoteCall } from './speechPage'

/** Settings, Speech of another computer. "Studio" and "Laptop" keep their own settings here, as the real ones do. */

const LAPTOP = 'node_laptop'
type Call = RemoteCall & { node: string }
type Settings = { runsElsewhere?: true; dictation: string; readAloud: string; speed: number; voices: Record<string, string> }

const LABELS: Record<string, string> = { 'moonshine-base': 'Moonshine Base', 'parakeet-tdt-0.6b-v3': 'Parakeet', 'kokoro-82m': 'Kokoro 82M', 'kitten-tts-nano': 'Kitten TTS Nano' }
let saved: Record<string, Settings>
let calls: Call[]
/** Runs before a call is answered: a test holds or refuses it here. */
let before: (call: Call) => unknown

const answer = ({ node, method, params }: Call): unknown => {
  const there = saved[node]!
  const kind = params.kind as 'dictation' | 'readAloud'
  if (method === 'speech.options') {
    const id = there[kind]
    const ids = kind === 'dictation' ? ['moonshine-base', 'parakeet-tdt-0.6b-v3'] : ['kokoro-82m', 'kitten-tts-nano']
    const voice = there.voices[id]
    return studioOffer({ kind, ...(there.runsElsewhere ? { runsElsewhere: true } : {}), selection: { source: 'local', modelId: id, label: LABELS[id] }, local: ids.map((entry) => theirs(entry, LABELS[entry]!, 'downloaded')), ...(kind === 'readAloud' ? { speed: there.speed, voices: {}, ...(voice ? { voice } : {}) } : {}) })
  }
  if (method === 'speech.choose') {
    const { modelId } = params.selection as { modelId: string }
    there[kind] = modelId
    delete there.runsElsewhere
    return { ok: true, selection: { source: 'local', modelId, label: LABELS[modelId] } }
  }
  if (method === 'speech.configure') {
    if (params.speed) there.speed = params.speed as number
    const voice = params.voice as { selection: { modelId: string }; voice: string } | undefined
    if (voice) there.voices[voice.selection.modelId] = voice.voice
    return { ok: true }
  }
  return { ok: true }
}

const computers = (states: Record<string, 'open' | 'closed'>) => act(async () => {
  const names: Record<string, string> = { [STUDIO]: 'Studio', [LAPTOP]: 'Laptop' }
  useComputersStore.setState({ devices: Object.entries(states).map(([node, state]) => ({ node, name: names[node], kind: 'computer', state })) as never })
})
const control = (name: string) => page.querySelector<HTMLElement>(`[role=combobox][aria-label="${name}"]`)
async function set(name: string, option: string): Promise<void> {
  await click(control(name))
  await click([...document.querySelectorAll('[role=option]')].find((entry) => entry.textContent === option))
}
const changes = () => calls.filter(({ method }) => method !== 'speech.options').map(({ node, method, params }) => ({ node, method, params }))
const own = () => JSON.stringify([useSpeechPreferences.getState().preferences, useDictationStore.getState().selection, useReadAloudStore.getState().selection, { ...localStorage }])
const held = () => {
  let release!: (value?: unknown) => void
  const promise = new Promise((resolve) => (release = resolve))
  return { promise, release: (value?: unknown) => act(async () => release(value)) }
}

let ownBefore: string
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  setUpPage()
  const start = (): Settings => ({ dictation: 'moonshine-base', readAloud: 'kokoro-82m', speed: 1, voices: { 'kokoro-82m': 'af_heart' } })
  saved = { [STUDIO]: start(), [LAPTOP]: { ...start(), readAloud: 'kitten-tts-nano', speed: 2 } }
  calls = []
  before = () => undefined
  fakes.studio = async (call) => {
    calls.push(call as Call)
    await before(call as Call)
    return answer(call as Call)
  }
  fakes.ready = ['kokoro-82m', 'moonshine-base']
  await openPage({ readAloud: { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' }, dictation: { source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' } })
  await computers({ [STUDIO]: 'open', [LAPTOP]: 'open' })
  ownBefore = own()
})
afterEach(async () => {
  // Whatever happened on another computer's page, this computer's own settings never changed.
  const after = own()
  await closePage()
  vi.useRealTimers()
  expect(after).toBe(ownBefore)
})

describe('Settings, Speech for another computer', () => {
  it('shows and changes the models, the voice and the speed that computer uses, on it alone', async () => {
    await set('Computer', 'Studio')
    expect([menu('Listening')!.textContent, menu('Speaking')!.textContent, control('Speed')!.textContent]).toEqual(['Moonshine BaseStudio', 'Kokoro 82MStudio', '1×'])
    expect(row('Pause before sending')).toBeUndefined()
    await set('Speed', '1.5×')
    await click(control('Voice'))
    const other = [...document.querySelectorAll<HTMLElement>('[role=option]')].find((option) => option.getAttribute('aria-selected') !== 'true')!
    const voice = other.textContent
    await click(other)
    expect(control('Voice')!.textContent).toBe(voice)
    await pick('Listening', 'Parakeet')
    await pick('Speaking', 'Kitten TTS Nano')
    expect(saved[STUDIO]).toMatchObject({ dictation: 'parakeet-tdt-0.6b-v3', readAloud: 'kitten-tts-nano', speed: 1.5 })
    expect(saved[STUDIO]!.voices['kokoro-82m']).toMatch(/^(?!af_heart$).+/)
    expect(changes()).toHaveLength(4)
    expect(changes().every(({ node }) => node === STUDIO)).toBe(true)
    expect([menu('Listening')!.textContent, menu('Speaking')!.textContent, control('Speed')!.textContent]).toEqual(['ParakeetStudio', 'Kitten TTS NanoStudio', '1.5×'])
  })

  it('makes that computer listen in another language of TinyASR, downloaded there first', async () => {
    const there = new Set(['tinyasr-en'])
    saved[STUDIO]!.dictation = 'tinyasr-en'
    fakes.studio = async (call) => {
      calls.push(call as Call)
      await before(call as Call)
      if (call.method === 'speech.download') return there.add(call.params.modelId as string), { ok: true, state: { status: 'downloaded' } }
      const offer = answer(call as Call) as Record<string, unknown>
      if (call.method !== 'speech.options' || call.params.kind !== 'dictation') return offer
      const language = (id: string, name: string) => ({ id, language: name, bytes: 34e6, ...(there.has(id) ? { state: { status: 'downloaded' } } : {}) })
      return { ...offer, local: [{ ...theirs(saved[STUDIO]!.dictation, 'TinyASR', 'downloaded'), languages: [language('tinyasr-en', 'English'), language('tinyasr-hi', 'Hindi'), language('tinyasr-ta', 'Tamil'), language('tinyasr-te', 'Telugu')] }] }
    }
    await set('Computer', 'Studio')
    expect([menu('Listening')!.textContent, menu('Language')!.textContent]).toEqual(['TinyASRStudio', 'English'])
    const language = async (name: string) => {
      await click(menu('Language'))
      await click([...document.querySelectorAll('[role=option]')].find((option) => option.textContent!.startsWith(name)))
    }
    await language('Hindi')
    expect(changes().map(({ method, params }) => [method, params.modelId ?? params.selection])).toEqual([['speech.download', 'tinyasr-hi'], ['speech.choose', { source: 'local', modelId: 'tinyasr-hi' }]])
    expect(menu('Language')!.textContent).toBe('Hindi')

    // Another one picked while that computer is asked what it uses now: the one picked last is used.
    const read = held()
    const tamil = held()
    let downloaded = false
    before = ({ method }) => {
      if (method === 'speech.download') downloaded = true
      else if (method === 'speech.options' && downloaded) return read.promise
      return undefined
    }
    await language('Telugu')
    before = ({ method }) => (method === 'speech.download' ? tamil.promise : undefined)
    await language('Tamil')
    await read.release()
    await tamil.release()
    expect(saved[STUDIO]!.dictation).toBe('tinyasr-ta')
    expect(menu('Language')!.textContent).toBe('Tamil')
  })

  it('never shows one computer the answer of another, nor sends it its changes, when switching while calls are out', async () => {
    const read = held()
    before = ({ node, method }) => (node === STUDIO && method === 'speech.options' ? read.promise : undefined)
    // Forget what the page of this computer read already.
    const { useModelStates } = await import('../../src/renderer/speechModels/modelStates')
    await act(async () => useModelStates.setState({ computers: {} }))
    await set('Computer', 'Studio')
    expect(menu('Speaking')).toBeUndefined()
    await set('Computer', 'Laptop')
    await read.release()
    expect([menu('Speaking')!.textContent, control('Speed')!.textContent]).toEqual(['Kitten TTS NanoLaptop', '2×'])

    const write = held()
    before = ({ method }) => (method === 'speech.configure' ? write.promise : undefined)
    await set('Speed', '3×')
    await set('Computer', 'Studio')
    await write.release()
    expect(control('Speed')!.textContent).toBe('1×')
    expect(changes()).toEqual([{ node: LAPTOP, method: 'speech.configure', params: { speed: 3 } }])
    // The page opens on what was saved, before it has read that computer again.
    before = () => new Promise(() => undefined)
    await set('Computer', 'Laptop')
    expect(control('Speed')!.textContent).toBe('3×')
  })

  it('keeps the voices this computer read for the model it asks for, when a change of that computer\'s own model ends late', async () => {
    const { theirsNow, useModelStates } = await import('../../src/renderer/speechModels/modelStates')
    const named = { computers: { [`readAloud|${STUDIO}`]: { model: 'provider:openrouter:a', offer: { ...studioOffer(), voice: 'one', modelVoices: ['one', 'two'] } } } }
    await act(async () => useModelStates.setState(named as never))
    await act(async () => theirsNow('readAloud', STUDIO, { speed: 3, voice: undefined, modelVoices: undefined }))
    expect(useModelStates.getState().computers[`readAloud|${STUDIO}`]!.offer).toMatchObject({ speed: 3, voice: 'one', modelVoices: ['one', 'two'] })
  })

  it('says that another computer runs speech for that one rather than show its idle model, and choosing one there takes over', async () => {
    saved[STUDIO]!.runsElsewhere = true
    await set('Computer', 'Studio')
    expect(menu('Speaking')!.textContent).toBe('Runs on another computer')
    expect(control('Voice')).toBeNull()
    // Also the one it had before.
    await pick('Speaking', 'Kokoro 82M')
    expect(changes()).toMatchObject([{ node: STUDIO, method: 'speech.choose', params: { selection: { modelId: 'kokoro-82m' } } }])
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MStudio')
    expect(control('Voice')).not.toBeNull()
  })

  it('drops an answer from before a change', async () => {
    // Visit Studio first so the next visit has a cached answer before the new read ends.
    await set('Computer', 'Studio')
    await set('Computer', 'Laptop')
    const read = held()
    let old: unknown
    // The page opens on what was read a moment ago; its own read is still out as the speed is changed.
    before = (call) => {
      if (call.method !== 'speech.options' || call.params.kind !== 'readAloud' || old) return undefined
      old = answer(call)
      return read.promise
    }
    fakes.studio = async (call) => {
      calls.push(call as Call)
      const wait = before(call as Call)
      if (wait) return (await wait, old)
      return answer(call as Call)
    }
    await set('Computer', 'Studio')
    expect(old).toBeTruthy()
    await set('Speed', '2.5×')
    await read.release()
    expect(control('Speed')!.textContent).toBe('2.5×')
  })

  it('says why a change was refused, keeps showing what that computer has, and saves once it may again', async () => {
    await set('Computer', 'Studio')
    before = ({ method }) => {
      if (method !== 'speech.options') throw Object.assign(new Error("Studio doesn't let this computer use its speech."), { code: 'computer_forbidden' })
    }
    await pick('Speaking', 'Kitten TTS Nano')
    expect(page.querySelector('[role=alert]')!.textContent).toContain('Allow it there in Settings, Devices.')
    expect(menu('Speaking')!.textContent).toBe('Kokoro 82MStudio')
    expect(saved[STUDIO]!.readAloud).toBe('kokoro-82m')
    before = () => undefined
    await pick('Speaking', 'Kitten TTS Nano')
    expect(page.querySelector('[role=alert]')).toBeNull()
    expect(menu('Speaking')!.textContent).toBe('Kitten TTS NanoStudio')
  })

  it('shows what was saved when only the answer to a change was lost', async () => {
    await set('Computer', 'Studio')
    fakes.studio = async (call) => {
      const said = answer(call as Call)
      if (call.method === 'speech.configure') throw new Error('The link broke.')
      return said
    }
    await set('Speed', '2×')
    expect(page.querySelector('[role=alert]')).not.toBeNull()
    expect(control('Speed')!.textContent).toBe('2×')
  })

  it('offers nothing to change while that computer cannot be read, and reads it again by itself', async () => {
    before = () => { throw Object.assign(new Error('No access.'), { code: 'computer_forbidden' }) }
    await set('Computer', 'Studio')
    expect(page.textContent).toContain('Could not read the speech settings of Studio.')
    expect(menu('Listening')).toBeUndefined()
    before = () => undefined
    await act(async () => vi.advanceTimersByTimeAsync(3_000))
    expect(menu('Listening')!.textContent).toBe('Moonshine BaseStudio')
  })

  it('never turns into the page of this computer when that one goes offline or is unpaired, and comes back with it', async () => {
    await set('Computer', 'Studio')
    await computers({ [STUDIO]: 'closed', [LAPTOP]: 'open' })
    expect(page.textContent).toContain('Studio is offline.')
    expect(menu('Listening')).toBeUndefined()
    // Changed there meanwhile.
    saved[STUDIO]!.speed = 2.75
    await computers({ [STUDIO]: 'open', [LAPTOP]: 'open' })
    expect(control('Speed')!.textContent).toBe('2.75×')
    await computers({})
    expect(page.textContent).toContain('Studio is no longer connected.')
    expect(control('Computer')!.textContent).toBe('Studio (not connected)')
    expect(menu('Listening')).toBeUndefined()
    await set('Computer', 'This device')
    expect(menu('Listening')!.textContent).toBe('Moonshine BaseThis computer')
    expect(control('Computer')).toBeNull()
  })
})
