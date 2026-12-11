import { create } from 'zustand'
import type { LocalTtsModelId, LocalTtsModelStatus, ReadAloudSelection } from '../../shared/readAloud'
import { useAppStore } from '../stores/appStore'
import { ipcErrorMessage } from '../utils/voiceErrors'
import type { AudioLevels } from '../speech/audioLevels'
import { currentSpeechPreferences, voiceFor } from '../speech/speechPreferences'
import { speakOnRemoteComputer } from '../speech/remoteSpeechClient'
import { speechRoute, type ReadAloudRoute } from '../speech/speechRoute'
import { disposeLocalEngine, speakWithLocalModel } from './localEngine'
import { PauseGate, type SpeakOptions } from './playback'
import { speakWithProvider } from './providerEngine'
import { loadReadAloudSelection, saveReadAloudSelection } from './selection'
import { markdownToSpeechText } from './speechText'

export type ReadAloudStatus = 'idle' | 'loading' | 'playing' | 'paused'

interface PendingRead {
  key: string
  text: string
  threadId: string | null
  botId: string | null
}

export interface ReadAloudOptions {
  /** False for audio that belongs to no thread, like the sample in Settings. Defaults to true. */
  inThread?: boolean
  /**
   * Explicit computer to synthesize on (`null` forces this computer; a node id routes to that
   * computer). When omitted, uses the saved `readAloudNode` preference.
   */
  node?: string | null
  /**
   * The bot whose chat the text is in. Its reading shows beside that bot in the Chats sidebar, and beside no thread:
   * a bot's chat leaves the thread chosen last selected.
   */
  botId?: string
}

export interface StreamingReadOptions {
  botId?: string
  onPlaying?: () => void
  onError?: (message: string) => void
}

interface ReadAloudState {
  /** Message that is loading or playing; only one message speaks at a time. */
  activeKey: string | null
  /** Thread the speaking message belongs to, for the indicator in the threads sidebar. */
  threadId: string | null
  /** Bot whose chat the speaking message is in, for the same indicator in the Chats sidebar. */
  botId: string | null
  status: ReadAloudStatus
  /** Loudness of the audio that is playing, for the sound wave. */
  levels: AudioLevels | null
  error: { key: string; message: string } | null
  selection: ReadAloudSelection | null
  selectionProfileId: string | null
  pickerOpen: boolean
  /** The message to read once the user confirms a model in the picker. */
  pending: PendingRead | null
  syncProfile: (profileId: string) => void
  toggle: (key: string, markdown: string, options?: ReadAloudOptions) => void
  startStreaming: (
    key: string,
    threadId: string | null,
    speak: (route: ReadAloudRoute, options: SpeakOptions) => Promise<void>,
    lifecycle?: StreamingReadOptions
  ) => StreamingRead | null
  stop: () => void
  /** Pauses or resumes the message that is playing. */
  togglePause: () => void
  openPicker: () => void
  closePicker: () => void
  confirmPicker: (selection: ReadAloudSelection) => void
  setSelection: (selection: ReadAloudSelection | null) => void
  deleteLocalModel: (modelId: LocalTtsModelId) => Promise<LocalTtsModelStatus>
}

interface StreamingRead {
  signal: AbortSignal
  abort: () => void
  /** Holds or lets out the audio without ending the read. */
  setPaused: (paused: boolean) => void
  done: Promise<void>
}

const ERROR_VISIBLE_MS = 6000

let session: { id: number; controller: AbortController; pause: PauseGate } | null = null
let lastSessionId = 0
let errorTimer: ReturnType<typeof setTimeout> | null = null

export const useReadAloudStore = create<ReadAloudState>((set, get) => {
  const showError = (key: string, message: string): void => {
    if (errorTimer) clearTimeout(errorTimer)
    set({ error: { key, message } })
    errorTimer = setTimeout(() => {
      errorTimer = null
      set((state) => (state.error?.key === key ? { error: null } : state))
    }, ERROR_VISIBLE_MS)
  }

  const endSession = (): void => {
    session?.controller.abort()
    session = null
    set({ activeKey: null, threadId: null, botId: null, status: 'idle', levels: null })
  }

  const start = ({ key, text, threadId, botId }: PendingRead, selection: ReadAloudSelection | null, remoteNode?: string | null): void => {
    endSession()
    const mine = { id: ++lastSessionId, controller: new AbortController(), pause: new PauseGate() }
    session = mine
    set({ activeKey: key, threadId, botId, status: 'loading', error: null })
    const options: SpeakOptions = {
      signal: mine.controller.signal,
      onPlaying: () => {
        if (session === mine) set({ status: mine.pause.paused ? 'paused' : 'playing' })
      },
      voice: selection ? voiceFor(currentSpeechPreferences(), selection) : undefined,
      speed: () => currentSpeechPreferences().speed,
      pause: mine.pause,
      onLevels: (levels) => {
        if (session === mine) set({ levels })
      }
    }
    const run = remoteNode
      ? speakOnRemoteComputer(remoteNode, text, options)
      : selection!.source === 'local'
        ? speakWithLocalModel(selection!.modelId, text, options)
        : speakWithProvider(selection!.providerId, selection!.modelId, text, options)
    run
      .catch((error: unknown) => {
        // The reading did not start: the button goes back to idle, with the reason only in its tooltip.
        console.warn('[read aloud] could not read aloud', error)
        if (session === mine) showError(key, ipcErrorMessage(error) || 'Read aloud failed')
      })
      .finally(() => {
        if (session !== mine) return
        session = null
        set({ activeKey: null, threadId: null, botId: null, status: 'idle', levels: null })
      })
  }

  return {
    activeKey: null,
    threadId: null,
    botId: null,
    status: 'idle',
    levels: null,
    error: null,
    selection: null,
    selectionProfileId: null,
    pickerOpen: false,
    pending: null,

    syncProfile: (profileId) => {
      if (get().selectionProfileId === profileId) return
      if (get().selectionProfileId !== null) endSession()
      set({ selectionProfileId: profileId, selection: loadReadAloudSelection(profileId), pickerOpen: false, pending: null })
    },

    toggle: (key, markdown, options) => {
      const state = get()
      if (state.activeKey === key && state.status !== 'idle') {
        endSession()
        return
      }
      get().syncProfile(useAppStore.getState().profileId)
      const text = markdownToSpeechText(markdown)
      if (!text) {
        endSession()
        showError(key, 'There is nothing to read aloud in this message')
        return
      }
      const botId = options?.botId ?? null
      const read: PendingRead = { key, text, threadId: botId || options?.inThread === false ? null : useAppStore.getState().activeThreadId, botId }
      const targetNode = options?.node !== undefined ? options.node : currentSpeechPreferences().readAloudNode
      if (targetNode) {
        start({ ...read, text: markdown }, null, targetNode)
        return
      }
      const { selection } = get()
      if (!selection) {
        endSession()
        set({ pickerOpen: true, pending: read })
        return
      }
      start(read, selection)
    },

    startStreaming: (key, threadId, speak, lifecycle) => {
      get().syncProfile(useAppStore.getState().profileId)
      endSession()
      // A computer chosen to read aloud needs no model here.
      const route = speechRoute(currentSpeechPreferences().readAloudNode, get().selection)
      if (!route) {
        get().openPicker()
        return null
      }

      const mine = { id: ++lastSessionId, controller: new AbortController(), pause: new PauseGate() }
      const signal = mine.controller.signal
      const abort = (): void => {
        if (session === mine) endSession()
      }
      session = mine
      set({ activeKey: key, threadId, botId: lifecycle?.botId ?? null, status: 'loading', error: null })
      const options: SpeakOptions = {
        signal,
        // The other computer reads with the voice chosen there.
        voice: route.source === 'remote' ? undefined : voiceFor(currentSpeechPreferences(), route),
        speed: () => currentSpeechPreferences().speed,
        pause: mine.pause,
        onPlaying: () => {
          if (session === mine) {
            set({ status: mine.pause.paused ? 'paused' : 'playing' })
            lifecycle?.onPlaying?.()
          }
        },
        onLevels: (levels) => {
          if (session === mine) set({ levels })
        }
      }
      const done = Promise.resolve()
        .then(() => {
          if (!signal.aborted) return speak(route, options)
        })
        .catch((error: unknown) => {
          console.warn('[read aloud] could not read aloud', error)
          if (session === mine) {
            const message = ipcErrorMessage(error) || 'Read aloud failed'
            if (lifecycle?.onError) lifecycle.onError(message)
            else showError(key, message)
          }
        })
        .finally(abort)
      const setPaused = (paused: boolean): void => {
        if (signal.aborted) return
        mine.pause.set(paused)
        if (session !== mine) return
        const { status } = get()
        // Audio that has not started yet keeps showing as loading.
        if (status === 'playing' || status === 'paused') set({ status: paused ? 'paused' : 'playing' })
      }
      return { signal, abort, setPaused, done }
    },

    stop: endSession,

    togglePause: () => {
      const { status } = get()
      if (!session || (status !== 'playing' && status !== 'paused')) return
      const paused = status === 'playing'
      session.pause.set(paused)
      set({ status: paused ? 'paused' : 'playing' })
    },

    openPicker: () => {
      get().syncProfile(useAppStore.getState().profileId)
      set({ pickerOpen: true, pending: null })
    },

    closePicker: () => set({ pickerOpen: false, pending: null }),

    confirmPicker: (selection) => {
      const { pending } = get()
      get().setSelection(selection)
      set({ pickerOpen: false, pending: null })
      if (pending) start(pending, selection)
    },

    setSelection: (selection) => {
      const profileId = useAppStore.getState().profileId
      saveReadAloudSelection(profileId, selection)
      set({ selection, selectionProfileId: profileId })
    },

    deleteLocalModel: async (modelId) => {
      const { selection } = get()
      const profileId = useAppStore.getState().profileId
      const usesModel = selection?.source === 'local' && selection.modelId === modelId
      // Playback may be reading from the files that are about to disappear.
      if (usesModel || get().status !== 'idle') endSession()
      disposeLocalEngine()
      const status = await window.mousse.readAloud.deleteLocalModel(modelId)
      // Another profile's choice is its own: clear only the profile the deletion started in.
      if (usesModel && useAppStore.getState().profileId === profileId) get().setSelection(null)
      return status
    }
  }
})
