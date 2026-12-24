// @vitest-environment jsdom
/** The window's choice of computer for speech, while that computer goes and comes back (`speech.remote.where`). */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useDictationStore } from '../../src/renderer/dictation/dictationStore'
import { firstDictationModel } from '../../src/renderer/dictation/firstModel'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { profilePreferenceKey } from '../../src/renderer/lib/profilePreferences'
import { dictationModel } from '../../src/renderer/pill/pillDictationRuntime'
import { missingSpeechModel } from '../../src/renderer/pill/pillVoiceRuntime'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'
import { currentSpeechPreferences, useSpeechPreferences } from '../../src/renderer/speech/speechPreferences'
import { speechRoute } from '../../src/renderer/speech/speechRoute'
import { PhoneSpeechHost } from '../../src/renderer/speechRelay/PhoneSpeechHost'
import { useAppStore } from '../../src/renderer/stores/appStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OLD = 'node_old'
const NEW = 'node_new'
const LAPTOP = 'node_laptop'
const STUDIO = 'cmp_studio'
const TTS1 = { model: { source: 'provider' as const, providerId: 'openai', modelId: 'tts-1' }, label: 'TTS One' }
const KEY = profilePreferenceKey('default', 'speech')

let root: Root
/** Where the service says the computer is now; undefined while it can't tell. */
let now: string | null | undefined
let asked: unknown[]

function bridge(named: Record<string, unknown>): unknown {
  const make = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => (typeof key === 'string' ? (named[`${path}${key}`] ?? make(`${path}${key}.`)) : undefined),
      apply: () => (path.split('.').at(-2)?.startsWith('on') ? () => undefined : Promise.resolve(undefined))
    })
  return make('')
}

/** What the choice is after the window reads its computers again, as a window opened now would load it. */
async function after(place: typeof now) {
  now = place
  await act(async () => useComputersStore.setState({ listed: [] }))
  useSpeechPreferences.setState({ profileId: null })
  const { dictationNode, readAloudNode, remoteModels } = currentSpeechPreferences()
  return { dictationNode, readAloudNode, models: Object.keys(remoteModels) }
}

beforeEach(async () => {
  asked = []
  now = OLD
  localStorage.clear()
  localStorage.setItem(KEY, JSON.stringify({ dictationNode: OLD, readAloudNode: OLD, remoteModels: { [OLD]: { readAloud: TTS1 } } }))
  ;(window as unknown as { mousse: unknown }).mousse = bridge({
    'platformRequest.request': async (method: string, params: { computers: Array<{ node: string }> }) => {
      if (method === 'speech.host.wait') return new Promise(() => undefined)
      if (method !== 'speech.remote.where') return undefined
      asked.push(params.computers)
      return { computers: params.computers.map(({ node }) => (node === LAPTOP ? { node, device: 'cmp_laptop', now: node } : { node, device: STUDIO, ...(now === undefined ? {} : { now }) })) }
    }
  })
  useAppStore.setState({ profileId: 'default' })
  useSpeechPreferences.setState({ profileId: null })
  root = createRoot(document.createElement('div'))
  await act(async () => root.render(createElement(PhoneSpeechHost)))
})
afterEach(async () => act(async () => root.unmount()))

const CHOSEN = { dictationNode: OLD, readAloudNode: OLD, models: [OLD] }

it('stays while the computer is paired, and while the service cannot tell', async () => {
  expect(await after(OLD)).toEqual(CHOSEN)
  expect(await after(undefined)).toEqual(CHOSEN)
})

it('is this computer once the chosen one is gone, and the chosen one again under its new id when it is paired again', async () => {
  expect(await after(null)).toMatchObject({ dictationNode: null, readAloudNode: null })
  // With no model of its own, this computer asks for one, as if nothing was picked.
  useReadAloudStore.setState({ selection: null, selectionProfileId: 'default', pickerOpen: false })
  useReadAloudStore.getState().toggle('message', 'Hello there')
  expect(useReadAloudStore.getState().pickerOpen).toBe(true)

  expect(await after(NEW)).toEqual({ dictationNode: NEW, readAloudNode: NEW, models: [NEW] })
  expect(asked).toContainEqual([{ node: OLD, device: STUDIO }])
})

it('keeps the online models picked on a computer in the menu when that computer is paired again', async () => {
  useSpeechPreferences.getState().rememberOnline('readAloud', { providerId: 'openai', modelId: 'tts-1', node: OLD })
  useSpeechPreferences.getState().rememberOnline('dictation', { providerId: 'openai', modelId: 'whisper-1' })
  await after(NEW)
  expect(currentSpeechPreferences().pickedOnline).toEqual({ readAloud: [{ providerId: 'openai', modelId: 'tts-1', node: NEW }], dictation: [{ providerId: 'openai', modelId: 'whisper-1' }] })
})

const ONLINE = { source: 'provider', providerId: 'openrouter', modelId: 'some/model', label: 'OpenRouter · Some model' } as const
const LOCAL = { dictation: { source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' }, readAloud: { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' } } as const
const routes = () => {
  const preferences = currentSpeechPreferences()
  return [speechRoute('dictation', preferences, useDictationStore.getState().selection), speechRoute('readAloud', preferences, useReadAloudStore.getState().selection)]
}

it('never goes on with an online model from before that computer, until the person picks one', async () => {
  useDictationStore.getState().setSelection(ONLINE)
  useReadAloudStore.getState().setSelection(ONLINE)
  await after(null)
  expect(routes()).toEqual([null, null])
  // The pill reads the same choice in its own window.
  expect([dictationModel(), missingSpeechModel()]).toEqual([null, 'dictation'])
  expect(await firstDictationModel(() => undefined)).toBeNull()
  useReadAloudStore.setState({ pickerOpen: false })
  useReadAloudStore.getState().toggle('message', 'Hello there')
  expect(useReadAloudStore.getState()).toMatchObject({ pickerOpen: true, status: 'idle' })

  useSpeechPreferences.getState().setDictationNode(null)
  useSpeechPreferences.getState().setReadAloudNode(null)
  expect(routes()).toEqual([ONLINE, ONLINE])
  expect(missingSpeechModel()).toBeNull()
})

it('picks no online model by itself for someone who only ever chose that computer', async () => {
  const listed = [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'whisper-1', label: 'Whisper', can: { listen: { live: false } } }]
  await after(null)
  ;(window as unknown as { mousse: unknown }).mousse = bridge({ 'settings.getOptions': async () => ({ voiceModels: listed }) })
  expect(await firstDictationModel(() => undefined)).toBeNull()
  // With nothing chosen before, the first recording takes it, as ever.
  useSpeechPreferences.getState().setDictationNode(null)
  expect(await firstDictationModel(() => undefined)).toMatchObject({ providerId: 'openai' })
})

it('goes on with a local model of this computer', async () => {
  useDictationStore.getState().setSelection(LOCAL.dictation)
  useReadAloudStore.getState().setSelection(LOCAL.readAloud)
  await after(null)
  expect(routes()).toEqual([LOCAL.dictation, LOCAL.readAloud])
})

it('remembers what a computer was called once it is not listed any more, also under its new id', async () => {
  const listed = (node: string) => act(async () => useComputersStore.setState({ listed: [{ node, name: 'Studio Mac' }] as never }))
  await listed(OLD)
  await after(null)
  expect(currentSpeechPreferences().names).toEqual({ [OLD]: 'Studio Mac' })
  now = NEW
  await listed(NEW)
  expect(currentSpeechPreferences().names).toEqual({ [NEW]: 'Studio Mac' })
})

it('leaves alone what was picked while the computer was gone', async () => {
  await after(null)
  useSpeechPreferences.getState().setDictationNode(null)
  useSpeechPreferences.getState().setReadAloudNode(LAPTOP)
  expect(await after(undefined)).toMatchObject({ dictationNode: null, readAloudNode: LAPTOP })
  useSpeechPreferences.getState().followComputers([{ node: OLD, device: STUDIO, now: NEW }])
  expect(currentSpeechPreferences()).toMatchObject({ dictationNode: null, readAloudNode: LAPTOP })
})

it('knows a computer from the moment it is chosen, so it is found again', async () => {
  useSpeechPreferences.getState().setDictationNode(null)
  await act(async () => useSpeechPreferences.getState().setDictationNode(LAPTOP))
  expect(currentSpeechPreferences().devices).toMatchObject({ [LAPTOP]: 'cmp_laptop' })
})
