// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KOKORO_82M, LOCAL_TTS_MODELS } from '../../src/shared/readAloud'
import { LOCAL_STT_MODELS } from '../../src/shared/dictation'
import { localModelBytes, type LocalModelState } from '../../src/shared/localModels'
import type { PhoneSpeechOptions, SpeechRemoteProgressEvent } from '../../src/shared/speechRelay'
import type { Device } from '../../src/renderer/lib/netDevices'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useDictationStore } from '../../src/renderer/dictation/dictationStore'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'
import { DEFAULT_SPEECH_PREFERENCES, useSpeechPreferences } from '../../src/renderer/speech/speechPreferences'
import { SpeechSettings } from '../../src/renderer/speech/SpeechSettings'
import {
  ClipAssembler,
  normalizeRemoteAudioMime,
  splitRemoteSpeechText,
  transcribeOnRemoteComputer
} from '../../src/renderer/speech/remoteSpeechClient'
import { bytesToBase64 } from '../../src/renderer/speechRelay/audioEncoding'
import { loadDictationSelection, saveDictationSelection } from '../../src/renderer/dictation/selection'
import { profilePreferenceKey } from '../../src/renderer/lib/profilePreferences'

function device(overrides: Partial<Device> & { node: Device['node']; name: string }): Device {
  return {
    caps: ['read', 'write', 'chat', 'settings'],
    keyEpoch: 1,
    expiresAt: Date.now() + 86_400_000,
    kind: 'computer',
    self: false,
    revoked: false,
    state: 'open',
    ...overrides
  }
}

function remoteOptions(
  kind: 'readAloud' | 'dictation',
  overrides: Partial<PhoneSpeechOptions> = {}
): PhoneSpeechOptions {
  const manifests = kind === 'readAloud' ? LOCAL_TTS_MODELS : LOCAL_STT_MODELS
  return {
    ok: true,
    kind,
    selection:
      kind === 'readAloud'
        ? { source: 'local', modelId: KOKORO_82M.id, label: KOKORO_82M.label }
        : { source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet TDT 110M' },
    ...(kind === 'readAloud'
      ? {
          voice: 'af_heart',
          speed: 1,
          voices: { [`local:${KOKORO_82M.id}`]: 'af_heart' }
        }
      : { reduceNoise: true }),
    serveRemoteSpeech: true,
    providers:
      kind === 'readAloud'
        ? [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'tts-1', label: 'TTS 1' }]
        : [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'whisper-1', label: 'Whisper' }],
    local: manifests.map((m) => ({
      id: m.id,
      label: m.label,
      description: m.description,
      parameters: m.parameters,
      license: m.license,
      homepage: m.homepage,
      bytes: localModelBytes(m),
      state:
        m.id === KOKORO_82M.id || m.id === 'parakeet-tdt-110m'
          ? ({ status: 'downloaded' } as LocalModelState)
          : ({ status: 'not-downloaded' } as LocalModelState)
    })),
    ...overrides
  }
}

/** The Speech page's computer dropdown, its options' names, and picking one by name. */
const computerSelect = () => document.querySelector<HTMLButtonElement>('[data-testid="speech-computer-select"]')
async function computerOptions(): Promise<string[]> {
  await act(async () => computerSelect()!.click())
  const names = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => option.textContent ?? '')
  await act(async () => computerSelect()!.click())
  return names
}
async function pickComputer(name: string): Promise<void> {
  await act(async () => computerSelect()!.click())
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent === name)!
  await act(async () => option.click())
}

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

  it('shows a computer dropdown when other computers exist and renders offline state cleanly', async () => {
    useComputersStore.setState({
      loaded: true,
      routed: true,
      byNode: {},
      devices: [
        device({ node: 'node_self' as Device['node'], name: 'Laptop', self: true }),
        device({ node: 'node_gpu' as Device['node'], name: 'Studio GPU', state: 'open' }),
        device({ node: 'node_off' as Device['node'], name: 'Home Mini', state: 'closed', lastSeenAt: Date.now() - 60_000 })
      ]
    })

    await act(async () => {
      root.render(createElement(SpeechSettings))
    })

    expect(container.querySelector('[role="tab"]')).toBeNull()
    expect(computerSelect()?.textContent).toContain('This computer')
    expect(await computerOptions()).toEqual(['This computer', 'Studio GPU', 'Home Mini'])

    // Pick the offline computer.
    await pickComputer('Home Mini')
    expect(computerSelect()?.textContent).toContain('Home Mini')
    expect(container.textContent).toContain('Home Mini is offline')
    expect(platformRequest).not.toHaveBeenCalled()
  })

  it('loads and manages remote computer speech settings, model downloads and deletion', async () => {
    const remoteNode = 'node_gpu' as Device['node']
    let downloadResolve: ((val: unknown) => void) | null = null
    let downloadReqId = ''

    const remoteTts = remoteOptions('readAloud')
    const remoteStt = remoteOptions('dictation')

    platformRequest.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'speech.remote.cancel') return { ok: true, cancelled: true }
      if (method !== 'speech.remote.call') return { ok: true }
      const inner = params.method as string
      const innerParams = params.params as Record<string, unknown>
      if (inner === 'speech.options') {
        return innerParams.kind === 'readAloud' ? remoteTts : remoteStt
      }
      if (inner === 'speech.configure') {
        return { ok: true }
      }
      if (inner === 'speech.choose') {
        return {
          ok: true,
          selection: { source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' }
        }
      }
      if (inner === 'speech.download') {
        downloadReqId = String(params.requestId)
        return await new Promise((resolve) => {
          downloadResolve = resolve
        })
      }
      if (inner === 'speech.delete') {
        return { ok: true, state: { status: 'not-downloaded' }, selection: null }
      }
      return { ok: true }
    })

    useComputersStore.setState({
      loaded: true,
      routed: true,
      byNode: {},
      devices: [
        device({ node: 'node_self' as Device['node'], name: 'Laptop', self: true }),
        device({ node: remoteNode, name: 'Studio GPU', state: 'open' })
      ]
    })

    await act(async () => {
      root.render(createElement(SpeechSettings))
    })

    await pickComputer('Studio GPU')

    // Wait for remote speech options to render.
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Serve speech to other devices')
    })

    // Verify both readAloud and dictation options were fetched for remoteNode.
    expect(platformRequest).toHaveBeenCalledWith(
      'speech.remote.call',
      expect.objectContaining({ node: remoteNode, method: 'speech.options', params: { kind: 'readAloud' } })
    )
    expect(platformRequest).toHaveBeenCalledWith(
      'speech.remote.call',
      expect.objectContaining({ node: remoteNode, method: 'speech.options', params: { kind: 'dictation' } })
    )

    // Change speed on the remote computer -> sends speech.configure to remoteNode.
    const speedBtn = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (btn) => btn.textContent === '1.5×'
    )!
    await act(async () => {
      speedBtn.click()
    })
    expect(platformRequest).toHaveBeenCalledWith(
      'speech.remote.call',
      expect.objectContaining({ node: remoteNode, method: 'speech.configure', params: { speed: 1.5 } })
    )

    // Whether that computer serves speech is shown, not switched: it changes only on that computer.
    expect(container.textContent).toContain('Change it on Studio GPU.')
    const switches = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
    expect(switches).toHaveLength(0)
    expect(container.textContent).not.toContain('Reduce background noise')

    // Open "Get more models" dialog for Read aloud and trigger a remote model download with live progress.
    const getMoreBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent === 'Get more models'
    )!
    await act(async () => {
      getMoreBtn.click()
    })
    expect(document.body.textContent).toContain('Read aloud models on Studio GPU')

    const downloadBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label^="Download "]')!
    expect(downloadBtn).toBeTruthy()
    await act(async () => {
      downloadBtn.click()
    })

    expect(platformRequest).toHaveBeenCalledWith(
      'speech.remote.call',
      expect.objectContaining({ node: remoteNode, method: 'speech.download' })
    )

    // Stream download progress event into the open dialog.
    await act(async () => {
      emitProgress({
        requestId: downloadReqId,
        node: remoteNode,
        data: { type: 'status', state: { status: 'downloading', receivedBytes: 50, totalBytes: 100 } }
      })
    })
    expect(document.body.textContent).toContain('50%')

    // Finish the remote download.
    await act(async () => {
      downloadResolve?.({ ok: true, state: { status: 'downloaded' } })
    })
    expect(document.body.textContent).toContain('Downloaded')
  })

  it('shows an actionable unavailable state when Mousse is not open on the remote computer', async () => {
    const remoteNode = 'node_headless' as Device['node']
    platformRequest.mockImplementation(async (method: string) => {
      if (method === 'speech.remote.call') {
        return { ok: false, code: 'no_host', error: 'Mousse is not open on this computer.' }
      }
      return { ok: true }
    })

    useComputersStore.setState({
      loaded: true,
      routed: true,
      byNode: {},
      devices: [
        device({ node: 'node_self' as Device['node'], name: 'Laptop', self: true }),
        device({ node: remoteNode, name: 'Build Server', state: 'open' })
      ]
    })

    await act(async () => {
      root.render(createElement(SpeechSettings))
    })
    await pickComputer('Build Server')
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Mousse is not open on Build Server')
    })
  })

  it('routes Read aloud through the configured service computer without requiring a local model', async () => {
    const serviceNode = 'node_gpu' as Device['node']
    useSpeechPreferences.getState().setReadAloudNode(serviceNode)

    // Stub AudioContext and Audio so playback completes cleanly in jsdom.
    const close = vi.fn(async () => undefined)
    ;(globalThis as unknown as { AudioContext: unknown }).AudioContext = class {
      destination = {}
      createAnalyser() {
        return {
          fftSize: 0,
          smoothingTimeConstant: 0,
          frequencyBinCount: 4,
          connect: vi.fn(),
          getByteTimeDomainData: vi.fn()
        }
      }
      createMediaElementSource() {
        return { connect: vi.fn() }
      }
      close = close
    }
    ;(globalThis as unknown as { Audio: unknown }).Audio = class {
      preservesPitch = true
      playbackRate = 1
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      pause = vi.fn()
      removeAttribute = vi.fn()
      load = vi.fn()
      play() {
        setTimeout(() => this.onended?.(), 0)
        return Promise.resolve()
      }
    }
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)

    platformRequest.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'speech.remote.call' && params.method === 'speech.speak') {
        const requestId = String(params.requestId)
        emitProgress({
          requestId,
          node: serviceNode,
          data: {
            type: 'audio',
            clip: 0,
            part: 0,
            last: true,
            mimeType: 'audio/wav',
            rate: 1,
            data: bytesToBase64(new Uint8Array([82, 73, 70, 70]))
          }
        })
        return { ok: true, clips: 1 }
      }
      return { ok: true }
    })

    // Local selection is null, yet Read aloud routes straight to the service computer without opening the picker.
    useReadAloudStore.getState().toggle('msg-1', 'Hello from remote TTS!')
    expect(useReadAloudStore.getState().pickerOpen).toBe(false)

    await vi.waitFor(() => {
      expect(platformRequest).toHaveBeenCalledWith(
        'speech.remote.call',
        expect.objectContaining({
          node: serviceNode,
          method: 'speech.speak',
          params: { text: 'Hello from remote TTS!' }
        })
      )
    })
    await vi.waitFor(() => {
      expect(useReadAloudStore.getState().status).toBe('idle')
      expect(useReadAloudStore.getState().error).toBeNull()
    })
  })

  it('uploads audio chunks and transcribes on the configured STT service computer', async () => {
    const serviceNode = 'node_gpu'
    const partials: string[] = []
    platformRequest.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'speech.remote.call') return { ok: true }
      if (params.method === 'speech.upload') return { ok: true, bytes: 4 }
      if (params.method === 'speech.transcribe') {
        emitProgress({
          requestId: String(params.requestId),
          node: serviceNode,
          data: { type: 'partial', text: 'testing' }
        })
        return { ok: true, text: 'testing remote dictation' }
      }
      return { ok: true }
    })

    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm;codecs=opus' })
    const transcript = await transcribeOnRemoteComputer(serviceNode, blob, {
      onPartial: (text) => partials.push(text)
    })
    expect(transcript).toBe('testing remote dictation')
    expect(partials).toEqual(['testing'])
    expect(platformRequest).toHaveBeenCalledWith(
      'speech.remote.call',
      expect.objectContaining({
        node: serviceNode,
        method: 'speech.upload',
        params: expect.objectContaining({ index: 0, data: bytesToBase64(new Uint8Array([1, 2, 3, 4])) })
      })
    )
    expect(platformRequest).toHaveBeenCalledWith(
      'speech.remote.call',
      expect.objectContaining({
        node: serviceNode,
        method: 'speech.transcribe',
        params: expect.objectContaining({ parts: 1, mimeType: 'audio/webm;codecs=opus' })
      })
    )
  })

  it('lets the user pick a service computer for Read aloud and Dictation and jump straight to it in the computer dropdown', async () => {
    const remoteNode = 'node_gpu' as Device['node']
    platformRequest.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'speech.remote.call' && params.method === 'speech.options') {
        const inner = params.params as { kind: 'readAloud' | 'dictation' }
        return remoteOptions(inner.kind)
      }
      return { ok: true }
    })

    useComputersStore.setState({
      loaded: true,
      routed: true,
      byNode: {},
      devices: [
        device({ node: 'node_self' as Device['node'], name: 'Laptop', self: true }),
        device({ node: remoteNode, name: 'Studio GPU', state: 'open' })
      ]
    })

    // Configure Read aloud and Dictation to run on Studio GPU.
    useSpeechPreferences.getState().setReadAloudNode(remoteNode)
    useSpeechPreferences.getState().setDictationNode(remoteNode)

    await act(async () => {
      root.render(createElement(SpeechSettings))
    })

    expect(container.textContent).toContain("Uses Studio GPU's read aloud model, voice and speed.")
    expect(container.textContent).toContain("Uses Studio GPU's dictation model and vocabulary.")
    // Ignore other voices still stays on this computer for local mic capture; dictation has no noise reduction switch.
    expect(container.textContent).toContain('Ignore other voices')
    expect(container.textContent).not.toContain('Reduce background noise')
    // This computer's own models stay manageable: other devices may still use them.
    expect(container.textContent?.match(/Model on this computer/g)).toHaveLength(2)

    const configureButtons = [...container.querySelectorAll<HTMLButtonElement>('button')].filter(
      (btn) => btn.textContent === 'Configure'
    )
    expect(configureButtons).toHaveLength(2)

    await act(async () => {
      configureButtons[0].click()
    })

    expect(computerSelect()?.textContent).toContain('Studio GPU')
  })

  it("plays the service computer's sample apart from this computer's", async () => {
    const remoteNode = 'node_gpu' as Device['node']
    useComputersStore.setState({
      loaded: true,
      routed: true,
      byNode: {},
      devices: [
        device({ node: 'node_self' as Device['node'], name: 'Laptop', self: true }),
        device({ node: remoteNode, name: 'Studio GPU', state: 'open' })
      ]
    })
    useReadAloudStore.getState().setSelection({ source: 'local', modelId: KOKORO_82M.id, label: KOKORO_82M.label })
    useSpeechPreferences.getState().setReadAloudNode(remoteNode)
    const original = useReadAloudStore.getState().toggle
    const toggle = vi.fn((key: string) => useReadAloudStore.setState({ activeKey: key, status: 'playing' }))
    useReadAloudStore.setState({ toggle })
    try {
      await act(async () => {
        root.render(createElement(SpeechSettings))
      })
      const samples = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label$=" sample"]')]
      expect(samples()).toHaveLength(2)
      await act(async () => {
        samples()[0].click()
      })
      expect(toggle).toHaveBeenCalledWith(expect.any(String), expect.any(String), { inThread: false, node: remoteNode })
      // Only the service computer's sample plays; this computer's still offers to play its own.
      expect(samples().map((button) => button.getAttribute('aria-label'))).toEqual(['Stop sample', 'Play sample'])
    } finally {
      useReadAloudStore.setState({ toggle: original, activeKey: null, status: 'idle' })
    }
  })

  it('shows the speech service switch with no other computer, since it governs phones too', async () => {
    useSpeechPreferences.getState().setServeRemoteSpeech(true)
    await act(async () => {
      root.render(createElement(SpeechSettings))
    })
    expect(computerSelect()).toBeNull()
    expect(container.textContent).toContain('Serve speech to other devices')
  })

  it("takes another window's saved speech preferences at once", () => {
    useSpeechPreferences.getState().setServeRemoteSpeech(true)
    const key = profilePreferenceKey('default', 'speech')
    // Another window turns the service off: only storage changes there, and this window hears it.
    localStorage.setItem(key, JSON.stringify({ ...DEFAULT_SPEECH_PREFERENCES, serveRemoteSpeech: false }))
    window.dispatchEvent(new StorageEvent('storage', { key }))
    expect(useSpeechPreferences.getState().preferences.serveRemoteSpeech).toBe(false)
  })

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

    expect(normalizeRemoteAudioMime('audio/webm;codecs=opus')).toBe('audio/webm;codecs=opus')
    expect(normalizeRemoteAudioMime('audio/ogg; codecs=opus; weird=1')).toBe('audio/ogg')
    expect(normalizeRemoteAudioMime('')).toBe('audio/webm')

    const chunks = splitRemoteSpeechText('para one\n\npara two\n\npara three', 16)
    expect(chunks).toEqual(['para one', 'para two', 'para three'])
  })
})
