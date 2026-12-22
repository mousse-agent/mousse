import { create } from 'zustand'
import { showChatOnly } from '../../shared/chatOnly'
import { providerTtsMaxChars, type LocalTtsModelId, type LocalTtsModelStatus, type ReadAloudSelection } from '../../shared/readAloud'
import type { AudioLevels } from '../speech/audioLevels'
import { speakOnRemoteComputer } from '../speech/remoteSpeechClient'
import { currentSpeechPreferences, voiceFor } from '../speech/speechPreferences'
import { speechRoute, type ReadAloudRoute } from '../speech/speechRoute'
import { useAppStore } from '../stores/appStore'
import { ipcErrorMessage } from '../utils/voiceErrors'
import { disposeLocalEngine, speakWithLocalModel } from './localEngine'
import { PauseGate, transitionReadAloud, type ReadAloudEvent, type ReadAloudStatus, type SpeakOptions } from './playback'
import { speakWithProvider } from './providerEngine'
import { loadReadAloudSelection, saveReadAloudSelection } from './selection'
import {
  hasSpeechAttachments,
  markdownToSpeechChunks,
  markdownToSpeechText,
  speechCapabilitiesFor,
  unmentionedAttachmentReferences,
  type SpeechAttachments,
  type SpeechHighlightCue,
  type SpeechSurface
} from './speechText'

export type { ReadAloudStatus } from './playback'

interface PendingRead {
  key: string
  text: string
  threadId: string | null
  botId: string | null
  surface?: SpeechSurface
  attachments?: SpeechAttachments
}

export interface ReadAloudOptions {
  inThread?: boolean
  node?: string | null
  botId?: string
  surface?: SpeechSurface
  attachments?: SpeechAttachments
  /** Overrides this window's saved speed (e.g. previewing another computer's configured speed). */
  speed?: number
}

export interface StreamingReadOptions {
  botId?: string
  highlightKey?: string
  onPlaying?: () => void
  onError?: (message: string) => void
}

interface ReadAloudState {
  activeKey: string | null
  highlightKey: string | null
  activeCue: SpeechHighlightCue | null
  threadId: string | null
  botId: string | null
  status: ReadAloudStatus
  levels: AudioLevels | null
  error: { key: string; message: string } | null
  selection: ReadAloudSelection | null
  selectionProfileId: string | null
  pickerOpen: boolean
  pending: PendingRead | null
  syncProfile: (profileId: string) => void
  setHighlightKey: (key: string | null) => void
  toggle: (key: string, markdown: string, options?: ReadAloudOptions) => void
  startStreaming: (
    key: string,
    threadId: string | null,
    speak: (route: ReadAloudRoute, options: SpeakOptions) => Promise<void>,
    lifecycle?: StreamingReadOptions
  ) => StreamingRead | null
  stop: () => void
  togglePause: () => void
  openPicker: () => void
  closePicker: () => void
  confirmPicker: (selection: ReadAloudSelection) => void
  setSelection: (selection: ReadAloudSelection | null) => void
  deleteLocalModel: (modelId: LocalTtsModelId) => Promise<LocalTtsModelStatus>
}

interface StreamingRead {
  route: ReadAloudRoute
  signal: AbortSignal
  abort: () => void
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

  const transition = (event: ReadAloudEvent, owner = session): void => {
    if (owner !== session) return
    const next = transitionReadAloud(get().status, event)
    if (next === 'idle') {
      session = null
      set({ activeKey: null, highlightKey: null, activeCue: null, threadId: null, botId: null, status: 'idle', levels: null })
    } else if (next !== get().status) {
      set({ status: next })
    }
  }

  const endSession = (): void => {
    const previous = session
    session = null
    previous?.controller.abort()
    if (get().status !== 'idle' || get().activeKey !== null || get().activeCue !== null || get().highlightKey !== null) {
      set({ activeKey: null, highlightKey: null, activeCue: null, threadId: null, botId: null, status: 'idle', levels: null })
    }
  }

  const beginSession = (
    key: string,
    threadId: string | null,
    botId: string | null,
    route: ReadAloudRoute,
    run: (options: SpeakOptions) => Promise<void>,
    lifecycle?: StreamingReadOptions,
    speedOverride?: number
  ) => {
    endSession()
    const mine = { id: ++lastSessionId, controller: new AbortController(), pause: new PauseGate() }
    session = mine
    set({
      activeKey: key,
      highlightKey: lifecycle?.highlightKey ?? key,
      activeCue: null,
      threadId,
      botId,
      status: transitionReadAloud('idle', 'start'),
      error: null
    })
    const options: SpeakOptions = {
      signal: mine.controller.signal,
      voice: route.source === 'remote' ? undefined : voiceFor(currentSpeechPreferences(), route),
      speed: speedOverride !== undefined ? () => speedOverride : () => currentSpeechPreferences().speed,
      pause: mine.pause,
      onPlaying: () => {
        if (session !== mine) return
        transition(mine.pause.paused ? 'pause' : 'ready', mine)
        lifecycle?.onPlaying?.()
      },
      onLevels: (levels) => {
        if (session === mine) set({ levels })
      },
      onActiveCue: (cue) => {
        if (session !== mine) return
        const prev = get().activeCue
        if (prev?.id === cue?.id && prev?.text === cue?.text && prev?.targetKey === cue?.targetKey) return
        set({ activeCue: cue })
      }
    }
    const done = Promise.resolve()
      .then(() => {
        if (!mine.controller.signal.aborted) return run(options)
      })
      .catch((error: unknown) => {
        console.warn('[read aloud] could not read aloud', error)
        if (session !== mine) return
        const message = ipcErrorMessage(error) || 'Read aloud failed'
        if (lifecycle?.onError) lifecycle.onError(message)
        else showError(key, message)
        transition('fail', mine)
      })
      .finally(() => {
        if (session === mine) transition('end', mine)
      })
    return { mine, done }
  }

  return {
    activeKey: null,
    highlightKey: null,
    activeCue: null,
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

    setHighlightKey: (key) => {
      if (get().highlightKey === key) return
      set({ highlightKey: key })
    },

    toggle: (key, written, options) => {
      // The person asked for the whole message: its `chat-only` text is read as the rest is, on another computer too.
      const markdown = showChatOnly(written)
      const state = get()
      if (state.activeKey === key && state.status !== 'idle') {
        endSession()
        return
      }
      get().syncProfile(useAppStore.getState().profileId)
      const surface = options?.surface
      const attachments = options?.attachments
      const botId = options?.botId ?? null
      const threadId = botId || options?.inThread === false ? null : useAppStore.getState().activeThreadId
      const targetNode = options?.node !== undefined ? options.node : currentSpeechPreferences().readAloudNode
      const { selection } = get()
      const capabilities = speechCapabilitiesFor(targetNode ? { source: 'remote', node: targetNode } : selection)
      const text = markdownToSpeechText(markdown, { surface, attachments, capabilities })
      if (!text) {
        endSession()
        showError(key, 'There is nothing to read aloud in this message')
        return
      }
      if (targetNode) {
        const route: ReadAloudRoute = { source: 'remote', node: targetNode }
        let remoteMarkdown = markdown
        if (surface === 'document') {
          remoteMarkdown = markdownToSpeechText(markdown, { surface: 'document', attachments, capabilities })
        } else if (hasSpeechAttachments(attachments)) {
          const refText = unmentionedAttachmentReferences(markdown, attachments, 'chat')
          if (refText) remoteMarkdown = markdown.trim() ? `${markdown}\n\n${refText}` : refText
        }
        beginSession(key, threadId, botId, route, (speakOpts) => speakOnRemoteComputer(targetNode, remoteMarkdown, speakOpts), undefined, options?.speed)
        return
      }
      if (!selection) {
        endSession()
        set({ pickerOpen: true, pending: { key, text: markdown, threadId, botId, surface, attachments } })
        return
      }
      beginSession(key, threadId, botId, selection, (speakOpts) => {
        if (selection.source === 'local') {
          return speakWithLocalModel(selection.modelId, markdown, speakOpts, { surface, attachments })
        }
        const chunks = markdownToSpeechChunks(markdown, {
          surface,
          attachments,
          capabilities,
          maxChars: providerTtsMaxChars(selection.providerId, selection.modelId),
          fastStart: false,
          packAcrossBlocks: true
        })
        return speakWithProvider(selection.providerId, selection.modelId, chunks, speakOpts)
      }, undefined, options?.speed)
    },

    startStreaming: (key, threadId, speak, lifecycle) => {
      get().syncProfile(useAppStore.getState().profileId)
      endSession()
      const route = speechRoute(currentSpeechPreferences().readAloudNode, get().selection)
      if (!route) {
        get().openPicker()
        return null
      }
      const { mine, done } = beginSession(key, threadId, lifecycle?.botId ?? null, route, (opts) => speak(route, opts), lifecycle)
      return {
        route,
        signal: mine.controller.signal,
        abort: () => {
          if (session === mine) endSession()
        },
        setPaused: (paused: boolean) => {
          if (mine.controller.signal.aborted || session !== mine) return
          mine.pause.set(paused)
          const status = get().status
          if (status === 'playing' || status === 'paused') transition(paused ? 'pause' : 'resume', mine)
        },
        done
      }
    },

    stop: endSession,

    togglePause: () => {
      const { status } = get()
      if (!session || (status !== 'playing' && status !== 'paused')) return
      const pause = status === 'playing'
      session.pause.set(pause)
      transition(pause ? 'pause' : 'resume')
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
      if (!pending) return
      const capabilities = speechCapabilitiesFor(selection)
      beginSession(pending.key, pending.threadId, pending.botId, selection, (speakOpts) => {
        if (selection.source === 'local') {
          return speakWithLocalModel(selection.modelId, pending.text, speakOpts, { surface: pending.surface, attachments: pending.attachments })
        }
        const chunks = markdownToSpeechChunks(pending.text, {
          surface: pending.surface,
          attachments: pending.attachments,
          capabilities,
          maxChars: providerTtsMaxChars(selection.providerId, selection.modelId),
          fastStart: false,
          packAcrossBlocks: true
        })
        return speakWithProvider(selection.providerId, selection.modelId, chunks, speakOpts)
      })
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
      if (usesModel || get().status !== 'idle') endSession()
      disposeLocalEngine()
      const status = await window.mousse.readAloud.deleteLocalModel(modelId)
      if (usesModel && useAppStore.getState().profileId === profileId) get().setSelection(null)
      return status
    }
  }
})
