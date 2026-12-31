import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { vi } from 'vitest'
import { useDictationStore } from '../../src/renderer/dictation/dictationStore'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'
import { DEFAULT_SPEECH_PREFERENCES, useSpeechPreferences, type SpeechPreferences } from '../../src/renderer/speech/speechPreferences'
import { SpeechSettings } from '../../src/renderer/speech/SpeechSettings'
import { useModelStates } from '../../src/renderer/speechModels/modelStates'
import { SpeechHost } from '../../src/renderer/speechModels/SpeechHost'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { DictationSelection } from '../../src/shared/dictation'
import type { ProviderSnapshotsEvent } from '../../src/shared/harness/status'
import type { LocalModelState, LocalModelStatus } from '../../src/shared/localModels'
import type { ReadAloudSelection } from '../../src/shared/readAloud'
import { SPEECH_PROVIDERS, speechUse, type SpeechConnection, type SpeechProviderId } from '../../src/shared/speechProviders'
import type { VoiceModel } from '../../src/shared/voiceModels'

/** Settings, Speech and the model window in one page, with this computer's downloads, its providers and "Studio" faked. */

export const STUDIO = 'node_studio'

/** Any IPC path not named answers undefined, and any `on…` returns its unsubscribe. */
function bridge(named: Record<string, unknown>): unknown {
  const make = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => (typeof key === 'string' ? (named[`${path}${key}`] ?? make(`${path}${key}.`)) : undefined),
      apply: () => (path.split('.').at(-2)?.startsWith('on') ? () => undefined : Promise.resolve(undefined))
    })
  return make('')
}

export type RemoteCall = { method: string; params: Record<string, unknown>; requestId: string }

export type ProvidersCall = { node: string; method: string; params: Record<string, unknown> }

export const fakes = {
  options: vi.fn(async (): Promise<{ llmProviders: never[]; voiceModels: VoiceModel[] }> => ({ llmProviders: [], voiceModels: fakes.online })),
  /** What Studio answers; a promise that never settles is an answer still on its way. */
  studio: (_call: RemoteCall): unknown => undefined,
  /** The speech providers of this computer (`''`) and of others by node; what is connected and changed lands here. */
  connections: {} as Record<string, SpeechConnection[]>,
  /** Runs before a call about speech providers is answered: a test holds or refuses it here. */
  providers: async (_call: ProvidersCall): Promise<unknown> => undefined,
  providerCalls: [] as ProvidersCall[],
  /** Ready models of this computer; the others are not downloaded. */
  ready: [] as string[],
  online: [] as VoiceModel[],
  /** How a download here ends; the test decides when. */
  download: vi.fn((_modelId: string): Promise<LocalModelStatus> => new Promise(() => undefined)),
  cancel: vi.fn(async (_modelId: string) => undefined),
  refresh: vi.fn(async (_providerId: string) => undefined),
  remove: vi.fn(async (modelId: string): Promise<LocalModelStatus> => ({ modelId, state: { status: 'not-downloaded' } })),
  progress: (_event: { requestId: string; node: string; data: unknown }): void => undefined,
  status: (_status: LocalModelStatus): void => undefined,
  /** Tells every open list that the providers changed; `voices` stands for their voice models. */
  providersChanged: (_voices: string): void => undefined
}

export const studioOffer = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: true,
  takesModel: true,
  serveRemoteSpeech: true,
  selection: { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' },
  providers: [],
  local: [theirs('kokoro-82m', 'Kokoro 82M', 'downloaded'), theirs('kitten-tts-nano', 'Kitten TTS Nano', 'not-downloaded')],
  ...over
})
export const theirs = (id: string, label: string, status: LocalModelState['status']) => ({ id, label, bytes: 90e6, state: { status, ...(status === 'downloading' ? { receivedBytes: 0, totalBytes: 1 } : {}) } })

let root: Root
export let page: HTMLElement

export async function openPage(start: { preferences?: Partial<SpeechPreferences>; dictation?: DictationSelection; readAloud?: ReadAloudSelection; studio?: 'open' | 'closed' } = {}): Promise<void> {
  useSpeechPreferences.setState({ profileId: 'default', preferences: { ...DEFAULT_SPEECH_PREFERENCES, ...start.preferences } })
  useDictationStore.setState({ selection: start.dictation ?? null, selectionProfileId: 'default', pickerOpen: false, onConfirmed: null })
  useReadAloudStore.setState({ selection: start.readAloud ?? null, selectionProfileId: 'default', pickerOpen: false, pending: null })
  if (start.studio) studioIs(start.studio)
  await act(async () => root.render(createElement('div', null, createElement(SpeechSettings, { settings: {} as never, onUpdate: update }), createElement(SpeechHost))))
}

export const update = vi.fn(async (_patch: unknown) => undefined)
export const studioIs = (state: 'open' | 'closed'): void => useComputersStore.setState({ devices: [{ node: STUDIO, name: 'Studio', kind: 'computer', state }] as never })

const own = (id: string): SpeechConnection => ({ id, label: SPEECH_PROVIDERS[id as SpeechProviderId], use: speechUse(id as SpeechProviderId), own: true })
export const connected = (...ids: SpeechProviderId[]): SpeechConnection[] => ids.map(own)

/** What the service of `node` answers about its speech providers. */
async function answerProviders(node: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const call = { node, method, params }
  fakes.providerCalls.push(call)
  await fakes.providers(call)
  const there = fakes.connections[node] ?? []
  if (method === 'providers.speechConnections') return { connections: there, version: JSON.stringify(there) }
  if (method === 'providers.setSpeechKey') {
    const rest = there.filter(({ id }) => id !== params.providerId)
    fakes.connections[node] = params.apiKey === null ? rest : params.replace ? there : [...rest, own(params.providerId as string)]
  }
  return undefined
}

export function setUpPage(): void {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
  Element.prototype.scrollIntoView = () => undefined
  // jsdom lays nothing out; the dialog looks for what is on screen.
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList
  Object.assign(fakes, { studio: () => studioOffer(), ready: [], online: [], connections: {}, providers: async () => undefined, providerCalls: [] })
  for (const fake of [fakes.options, fakes.download, fakes.cancel, fakes.refresh, fakes.remove, update]) fake.mockClear()
  fakes.download.mockImplementation(() => new Promise(() => undefined))
  const listeners = new Set<(status: LocalModelStatus) => void>()
  fakes.status = (status) => listeners.forEach((listener) => listener(status))
  const watching = new Set<(event: ProviderSnapshotsEvent) => void>()
  fakes.providersChanged = (voices) => watching.forEach((listener) => listener({ scope: { kind: 'device' }, snapshots: [], voices }))
  const list = async () => fakes.ready.map((modelId) => ({ modelId, state: { status: 'downloaded' } }))
  const onStatus = (listener: (status: LocalModelStatus) => void) => (listeners.add(listener), () => listeners.delete(listener))
  ;(window as unknown as { mousse: unknown }).mousse = bridge({
    'platformRequest.request': async (method: string, call: RemoteCall) => (method === 'speech.remote.call' ? fakes.studio(call) : undefined),
    'speech.onRemoteProgress': (listener: typeof fakes.progress) => ((fakes.progress = listener), () => undefined),
    'providers.onSnapshots': (listener: (event: ProviderSnapshotsEvent) => void) => (watching.add(listener), () => watching.delete(listener)),
    'providers.refreshSpeechModels': fakes.refresh,
    'providers.speechConnections': () => answerProviders('', 'providers.speechConnections'),
    'providers.setSpeechKey': (providerId: string, apiKey: string | null, replace: boolean) => answerProviders('', 'providers.setSpeechKey', { providerId, apiKey, replace }),
    'providers.remote': answerProviders,
    'settings.getOptions': fakes.options,
    ...Object.fromEntries(['dictation', 'readAloud'].flatMap((kind) => [
      [`${kind}.localModels`, list],
      [`${kind}.downloadLocalModel`, fakes.download],
      [`${kind}.cancelLocalModelDownload`, fakes.cancel],
      [`${kind}.deleteLocalModel`, fakes.remove],
      [`${kind}.onLocalModelStatus`, onStatus]
    ]))
  })
  useAppStore.setState({ profileId: 'default', profileReady: false })
  useComputersStore.setState({ devices: [] })
  useModelStates.setState({ here: {}, computers: {}, asked: {}, again: {} })
  page = document.body.appendChild(document.createElement('div'))
  root = createRoot(page)
}

export async function closePage(): Promise<void> {
  await act(async () => root.unmount())
  page.remove()
}

export const click = (element: Element | null | undefined): Promise<void> => {
  if (!element) throw new Error('Nothing there to click')
  return act(async () => (element as HTMLElement).click())
}
export const press = (key: string): Promise<void> => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
export async function type(input: HTMLInputElement, text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** The page's row called `title`, and its menu. */
export const row = (title: string) => [...page.querySelectorAll('.settings-item')].find((entry) => entry.querySelector('.settings-item-title')?.textContent === title)
export const menu = (title: string) => row(title)?.querySelector<HTMLElement>('[role=combobox]')
/** Opens a row's menu and reads it: each option under its group. */
export async function openMenu(title: string): Promise<string[]> {
  await click(menu(title))
  return [...document.querySelectorAll('.ui-select-group, [role=option]')].map((entry) => (entry.matches('[role=option]') ? '  ' : '') + entry.textContent)
}
export const pick = async (title: string, option: string): Promise<void> => {
  await openMenu(title)
  await click([...document.querySelectorAll('[role=option]')].find((entry) => entry.textContent === option))
}

export const dialog = () => document.querySelector<HTMLElement>('[role=dialog]')
export const place = (name: string) => [...document.querySelectorAll('.sp-rail button')].find((entry) => entry.querySelector('.sp-rail-name')?.textContent === name)
export const models = () => [...document.querySelectorAll<HTMLElement>('.sp-scroll .sp-tr')]
/** Each model of the window as its cells read. */
export const cells = (entry: Element) => [...entry.querySelectorAll('[role=cell]')].map((cell) => cell.textContent)
export const model = (name: string) => models().find((entry) => entry.querySelector('.sp-pick')?.textContent === name)
export const pickModel = (name: string) => click(model(name)?.querySelector('.sp-pick'))
