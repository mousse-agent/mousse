// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SpeechRemoteProgressEvent } from '../../src/shared/speechRelay'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useDictationStore } from '../../src/renderer/dictation/dictationStore'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'
import { DEFAULT_SPEECH_PREFERENCES, useSpeechPreferences } from '../../src/renderer/speech/speechPreferences'
import { ClipAssembler, sendRecording, splitRemoteSpeechText } from '../../src/renderer/speech/remoteSpeechClient'
import { bytesToBase64 } from '../../src/renderer/speechRelay/audioEncoding'
import { loadDictationSelection, saveDictationSelection } from '../../src/renderer/dictation/selection'

describe('Multi-computer Speech Settings and remote TTS/STT routing', () => {
  let container: HTMLDivElement
  let root: Root
  let progressListeners: Set<(event: SpeechRemoteProgressEvent) => void>
  let platformRequest: ReturnType<typeof vi.fn>

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    localStorage.clear()
    progressListeners = new Set()
    platformRequest = vi.fn(async () => ({ ok: true }))
    ;(window as unknown as { mousse: unknown }).mousse = {
      settings: { getOptions: vi.fn(async () => ({ llmProviders: [] })) },
      providers: {
        onSnapshots: vi.fn(() => () => undefined)
      },
      readAloud: {
        localModels: vi.fn(async () => []),
        downloadLocalModel: vi.fn(async (modelId: string) => ({ modelId, state: { status: 'downloaded' } })),
        cancelLocalModelDownload: vi.fn(async () => undefined),
        deleteLocalModel: vi.fn(async (modelId: string) => ({ modelId, state: { status: 'not-downloaded' } })),
        onLocalModelStatus: vi.fn(() => () => undefined)
      },
      dictation: {
        localModels: vi.fn(async () => []),
        downloadLocalModel: vi.fn(async (modelId: string) => ({ modelId, state: { status: 'downloaded' } })),
        cancelLocalModelDownload: vi.fn(async () => undefined),
        deleteLocalModel: vi.fn(async (modelId: string) => ({ modelId, state: { status: 'not-downloaded' } })),
        onLocalModelStatus: vi.fn(() => () => undefined)
      },
      platformRequest: { request: platformRequest },
      speech: {
        onRemoteProgress: (cb: (event: SpeechRemoteProgressEvent) => void) => {
          progressListeners.add(cb)
          return () => progressListeners.delete(cb)
        }
      }
    }
    useAppStore.setState({ profileId: 'default', profileReady: false })
    useComputersStore.setState(NO_COMPUTERS)
    useReadAloudStore.setState({
      selection: null,
      selectionProfileId: 'default',
      activeKey: null,
      status: 'idle',
      error: null,
      pickerOpen: false,
      pending: null
    })
    useDictationStore.setState({
      selection: null,
      selectionProfileId: 'default',
      pickerOpen: false,
      onConfirmed: null
    })
    useSpeechPreferences.setState({
      profileId: 'default',
      preferences: { ...DEFAULT_SPEECH_PREFERENCES }
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    useReadAloudStore.getState().stop()
    vi.restoreAllMocks()
  })

  const emitProgress = (event: SpeechRemoteProgressEvent) => {
    for (const listener of [...progressListeners]) listener(event)
  }

  it("keeps another profile's dictation model when the profile switches during a deletion", async () => {
    const parakeet = { source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet TDT 110M' } as const
    const moonshine = { source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' } as const
    saveDictationSelection('other', moonshine)
    useDictationStore.getState().setSelection(parakeet)
    let finish: () => void = () => undefined
    ;(window as unknown as { mousse: { dictation: { deleteLocalModel: unknown } } }).mousse.dictation.deleteLocalModel =
      vi.fn(
        (modelId: string) =>
          new Promise((resolve) => {
            finish = () => resolve({ modelId, state: { status: 'not-downloaded' } })
          })
      )
    const deletion = useDictationStore.getState().deleteLocalModel('parakeet-tdt-110m')
    useAppStore.setState({ profileId: 'other' })
    finish()
    await deletion
    expect(loadDictationSelection('other')).toEqual(moonshine)
  })

  it.each([
    ['is not let in any more', () => { throw Object.assign(new Error('Not let in'), { code: 'computer_forbidden' }) }, false],
    ['is no longer paired', () => { throw Object.assign(new Error('Not paired'), { code: 'unknown_computer' }) }, false],
    ['changed hands', () => ({ ok: false, code: 'failed', error: 'Has changed', stopped: true }), false],
    ['found it busy', () => ({ ok: false, code: 'busy', error: 'Busy' }), true]
  ])('a recording this computer sends, which %s while it was made, goes out again only when that can help', async (_why, refuse, again) => {
    platformRequest.mockImplementation(async () => refuse())
    const recording = sendRecording('nod_studio', { mimeType: 'audio/webm' }, () => undefined)
    recording.add(new Uint8Array([1]))
    await vi.waitFor(() => expect(platformRequest).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Let in again, by then as somebody else.
    platformRequest.mockReset().mockImplementation(async (_method: string, { method }: { method: string }) => (method === 'speech.listen' ? { ok: true, text: 'heard' } : { ok: true, bytes: 1 }))
    if (again) expect(await recording.finish()).toBe('heard')
    else {
      await expect(recording.finish()).rejects.toThrow()
      expect(platformRequest.mock.calls.filter(([method]) => method === 'speech.remote.call')).toEqual([])
    }
  })

  it.each([[true, true], [false, undefined]])('no access any more, once that computer took sound (%s), is told apart from one that never took any', async (took, stopped) => {
    const forbidden = () => { throw Object.assign(new Error('Not let in'), { code: 'computer_forbidden' }) }
    let open = took
    platformRequest.mockImplementation(async (_method: string, { method }: { method: string }) => (!open ? forbidden() : method === 'speech.upload' ? { ok: true, bytes: 1 } : new Promise(() => undefined)))
    const recording = sendRecording('nod_studio', { mimeType: 'audio/webm' }, () => undefined)
    recording.add(new Uint8Array([1]))
    await vi.waitFor(() => expect(platformRequest.mock.calls.length).toBeGreaterThan(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    open = false
    recording.add(new Uint8Array([2]))
    const error = await recording.finish().then(() => undefined, (reason: unknown) => reason)
    expect((error as { stopped?: true }).stopped).toBe(stopped)
  })

  it('reassembles out-of-order audio parts and splits oversized text cleanly', () => {
    const assembler = new ClipAssembler()
    const p1 = assembler.push({
      type: 'audio',
      clip: 0,
      part: 1,
      last: true,
      mimeType: 'audio/wav',
      rate: 1.25,
      data: bytesToBase64(new Uint8Array([3, 4]))
    })
    expect(p1).toEqual([])
    const p0 = assembler.push({
      type: 'audio',
      clip: 0,
      part: 0,
      last: false,
      mimeType: 'audio/wav',
      rate: 1.25,
      data: bytesToBase64(new Uint8Array([1, 2]))
    })
    expect(p0).toHaveLength(1)
    expect([...p0[0].audio]).toEqual([1, 2, 3, 4])
    expect(p0[0].rate).toBe(1.25)

    const chunks = splitRemoteSpeechText('para one\n\npara two\n\npara three', 16)
    expect(chunks).toEqual(['para one', 'para two', 'para three'])
  })
})
