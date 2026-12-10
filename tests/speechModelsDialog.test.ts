// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { LOCAL_STT_MODELS, RECOMMENDED_STT_MODEL_ID, type LocalSttModel } from '../src/shared/dictation'
import { LOCAL_TTS_MODELS, RECOMMENDED_TTS_MODEL_ID } from '../src/shared/readAloud'
import type { LocalModelManifest, LocalModelState, LocalModelStatus } from '../src/shared/localModels'
import type { LocalModelApi } from '../src/renderer/speechModels/SpeechModelPicker'
import { SpeechModelsDialog } from '../src/renderer/speechModels/SpeechModelSetting'
import { dictationComparison, readAloudComparison } from '../src/renderer/speechModels/modelComparison'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
let api: { [K in keyof LocalModelApi]: ReturnType<typeof vi.fn> }
let onUse: Mock<(model: LocalModelManifest) => void>
let onStatus: ReturnType<typeof vi.fn>

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  api = {
    list: vi.fn(async () => []),
    download: vi.fn(async (modelId: string) => ({ modelId, state: { status: 'downloaded' } })),
    cancelDownload: vi.fn(async () => undefined),
    remove: vi.fn(async (modelId: string) => ({ modelId, state: { status: 'not-downloaded' } })),
    onStatus: vi.fn(() => () => undefined)
  }
  onUse = vi.fn<(model: LocalModelManifest) => void>()
  onStatus = vi.fn()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

function renderDictation(states: Record<string, LocalModelState>, inUseId: string | null = null): void {
  act(() =>
    root.render(
      createElement(SpeechModelsDialog<LocalSttModel>, {
        title: 'Dictation models',
        localModels: LOCAL_STT_MODELS,
        comparison: dictationComparison(RECOMMENDED_STT_MODEL_ID),
        states,
        api: api as unknown as LocalModelApi,
        onStatus: onStatus as (status: LocalModelStatus) => void,
        inUseId,
        onUse,
        onClose: () => undefined
      })
    )
  )
}

const columnNames = (): string[] =>
  [...host.querySelectorAll('[role="columnheader"] .speech-compare-name')].map((item) => item.textContent ?? '')
const button = (name: string): HTMLButtonElement => {
  const found = [...host.querySelectorAll('button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name)
  if (!found) throw new Error(`No button "${name}"`)
  return found
}
const click = async (name: string): Promise<void> => {
  await act(async () => button(name).click())
}

it('compares three models: the recommended one, European languages and the most languages', () => {
  renderDictation({})
  expect(columnNames()).toEqual(['Parakeet Unified English', 'Parakeet TDT 0.6B v3', 'Whisper Small'])
  const tags = [...host.querySelectorAll('.speech-compare-head .speech-models-tag')].map((item) => item.textContent)
  expect(tags).toEqual(['Recommended', 'European languages', 'Most languages'])
  const rows = [...host.querySelectorAll('[role="rowheader"]')].map((item) => item.textContent)
  expect(rows).toContain('Wrong words')
  expect(rows).toContain('Languages')
  // Waits of 136 ms, 216 ms and about 5 s; word error rates of 5.91% and 6.32%, none for Whisper Small.
  const cells = [...host.querySelectorAll('[role="cell"]')].map((item) => item.textContent)
  expect(cells.slice(0, 6)).toEqual(['No wait', 'Under 1 s', '5 s', '1 in 17', '1 in 16', '—'])
  expect(host.querySelector('.speech-compare-cell.best')?.textContent).toBeTruthy()
})

it('opens every model from "more models" and goes back', async () => {
  renderDictation({})
  await click(`${LOCAL_STT_MODELS.length - 3} more models`)
  expect(host.querySelector('h3')?.textContent).toBe('All dictation models')
  const titles = [...host.querySelectorAll('.settings-item-title')].map((item) => item.textContent)
  expect(titles).toEqual([
    'Moonshine Tiny',
    'Moonshine Base',
    'Parakeet TDT 110M',
    'Parakeet Unified English',
    'Parakeet TDT 0.6B v2',
    'Whisper Base',
    'Parakeet TDT 0.6B v3',
    'Whisper Small',
    'Cohere Transcribe 2 Nano'
  ])
  expect(host.textContent).toContain('No wait · 1 in 8 words wrong · 32 MB')
  await click('Back')
  expect(columnNames()).toHaveLength(3)
})

it('marks the model in use and uses a downloaded one', async () => {
  renderDictation(
    { 'parakeet-unified-en-0.6b': { status: 'downloaded' }, 'whisper-small': { status: 'downloaded' } },
    'parakeet-unified-en-0.6b'
  )
  expect(host.querySelector('.speech-models-in-use')?.textContent).toBe('In use')
  await click('Use Whisper Small')
  expect(onUse).toHaveBeenCalledWith(expect.objectContaining({ id: 'whisper-small' }))
})

it('downloads from the comparison and deletes from the list', async () => {
  renderDictation({ 'moonshine-tiny': { status: 'downloaded' } })
  await click('Download Parakeet TDT 0.6B v3')
  expect(api.download).toHaveBeenCalledWith('parakeet-tdt-0.6b-v3')
  expect(onStatus).toHaveBeenCalledWith({ modelId: 'parakeet-tdt-0.6b-v3', state: { status: 'downloaded' } })

  await click(`${LOCAL_STT_MODELS.length - 3} more models`)
  await click('Delete Moonshine Tiny')
  expect(api.remove).toHaveBeenCalledWith('moonshine-tiny')
})

it('shows download progress with cancel, and a retry after a failure', async () => {
  renderDictation({
    'parakeet-unified-en-0.6b': { status: 'downloading', receivedBytes: 50, totalBytes: 100 },
    'whisper-small': { status: 'error', message: 'Network error' }
  })
  expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50')
  await click('Cancel downloading Parakeet Unified English')
  expect(api.cancelDownload).toHaveBeenCalledWith('parakeet-unified-en-0.6b')
  await click('Retry downloading Whisper Small')
  expect(api.download).toHaveBeenCalledWith('whisper-small')
})

it('compares read aloud models by languages and voices, with Phonon second for its voices', () => {
  act(() =>
    root.render(
      createElement(SpeechModelsDialog<(typeof LOCAL_TTS_MODELS)[number]>, {
        title: 'Read aloud models',
        localModels: LOCAL_TTS_MODELS,
        comparison: readAloudComparison(RECOMMENDED_TTS_MODEL_ID),
        states: {},
        api: api as unknown as LocalModelApi,
        onStatus: () => undefined,
        inUseId: null,
        onUse,
        onClose: () => undefined
      })
    )
  )
  expect(columnNames()).toEqual(['Kokoro 82M', 'Phonon 31M', 'Kitten TTS Nano'])
  const tags = [...host.querySelectorAll('.speech-compare-head .speech-models-tag')].map((item) => item.textContent)
  expect(tags).toEqual(['Recommended', 'Most voices', 'Smallest download'])
  const rows = [...host.querySelectorAll('[role="rowheader"]')].map((item) => item.textContent).filter(Boolean)
  expect(rows).toEqual(['Languages', 'Voices', 'Download'])
  expect(host.textContent).toContain(`${LOCAL_TTS_MODELS.length - 3} more models`)
})
