import { useCallback, useEffect, useRef, useState } from 'react'
import { dismissToast, showToast } from '../components/ui/Toast'
import { hearAgain, type MissingSpeech } from '../dictation/missingSpeech'
import { ipcErrorMessage, normalizeTranscriptionError } from '../utils/voiceErrors'
import type { VoiceSession, VoiceSessionSnapshot } from './VoiceSession'
import type { VoiceTarget } from './voiceTarget'

/** Where an Esc closes something of its own instead of ending voice chat. */
const ESCAPE_OWNERS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'

/** The conversation a composer offers voice chat for. */
export interface VoiceChatSource {
  /** The thread or bot on screen. Voice chat ends when it changes, so it never listens for one that is not shown. */
  key: string
  /** Made when voice chat starts, from the conversation's own Send path (rule 6). */
  target: () => VoiceTarget | Promise<VoiceTarget>
  /** Words that were not sent wait in that conversation's composer, shown or not, `instead` of the ones kept before. */
  keep: (text: string, instead?: string) => void
}

/** What was heard of a turn waits in the composer; Retry puts the whole turn there in its place. */
function keepMissing(missing: MissingSpeech, keep: VoiceChatSource['keep']): void {
  const { heard } = missing
  showToast({
    tone: 'error',
    title: 'Not sent',
    message: normalizeTranscriptionError(missing).message,
    durationMs: Infinity,
    action: {
      label: 'Retry',
      run: () => {
        const busy = showToast({ message: 'Transcribing…', durationMs: Infinity })
        void hearAgain(missing).then(({ text, still }) => {
          dismissToast(busy)
          if (text !== heard) keep(text, heard)
          if (still) keepMissing(still, keep)
        })
      }
    }
  })
}

export interface VoiceChat {
  /** What the running session shows; null when voice chat is not running. */
  snapshot: VoiceSessionSnapshot | null
  /** Why voice chat stopped or a turn failed, until dismissed. */
  error: string | null
  start: () => void
  end: () => void
  setMuted: (muted: boolean) => void
  learnVoice: (on: boolean) => void
  sendNow: () => void
  interrupt: () => void
  dismissError: () => void
}

/**
 * One voice chat for one composer. The session's code loads on the first start, so a composer that never starts voice
 * chat costs nothing (rule 11). It ends on End, Esc, a change of conversation and unmount.
 */
export function useVoiceChat(source: VoiceChatSource | undefined): VoiceChat {
  const [snapshot, setSnapshot] = useState<VoiceSessionSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sessionRef = useRef<VoiceSession | null>(null)
  // Bumped by every start and end: a start that finishes loading after an end, or after a newer start, does nothing.
  const generationRef = useRef(0)
  const shownErrorRef = useRef<string | undefined>(undefined)
  const sourceRef = useRef(source)
  sourceRef.current = source

  const end = useCallback(() => {
    generationRef.current++
    const session = sessionRef.current
    sessionRef.current = null
    session?.end()
    setSnapshot(null)
  }, [])

  const start = useCallback(() => {
    const current = sourceRef.current
    if (!current || sessionRef.current) return
    const generation = ++generationRef.current
    shownErrorRef.current = undefined
    setError(null)
    setSnapshot({ state: 'starting', words: null, levels: null })
    void (async () => {
      try {
        const [{ VoiceSession }, target, settings] = await Promise.all([
          import('./VoiceSession'),
          current.target(),
          window.mousse.settings.get().catch(() => undefined)
        ])
        if (generation !== generationRef.current) return
        const session: VoiceSession = new VoiceSession({
          target,
          ...(settings?.pill?.voice ? { settings: settings.pill.voice } : {}),
          onUnsentAfterEnd: (reason) => { if (!sessionRef.current) setError(reason) },
          onMissing: (missing) => {
            if (missing.heard) current.keep(missing.heard)
            keepMissing(missing, current.keep)
          },
          onChange: (next) => {
            if (sessionRef.current !== session) return
            if (next.error !== shownErrorRef.current) {
              shownErrorRef.current = next.error
              setError(next.error ?? null)
            }
            if (next.state === 'ended') {
              sessionRef.current = null
              setSnapshot(null)
            } else setSnapshot(next)
          }
        })
        sessionRef.current = session
        await session.start()
      } catch (cause) {
        if (generation !== generationRef.current) return
        sessionRef.current?.end()
        sessionRef.current = null
        setSnapshot(null)
        setError(ipcErrorMessage(cause) || 'Voice chat could not start')
      }
    })()
  }, [])

  // A different conversation, or none: the old one's voice chat ends.
  const key = source?.key
  useEffect(() => end, [key, end])

  const active = snapshot !== null
  useEffect(() => {
    if (!active) return
    // Esc that closes a dialog or a menu belongs to it, even when it does not say so with preventDefault.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const from = event.target instanceof Element ? event.target : null
      if (from?.closest(ESCAPE_OWNERS) || document.querySelector('[aria-modal="true"]')) return
      end()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, end])

  return {
    snapshot,
    error,
    start,
    end,
    setMuted: useCallback((muted: boolean) => sessionRef.current?.setMuted(muted), []),
    learnVoice: useCallback((on: boolean) => sessionRef.current?.learnVoice(on), []),
    sendNow: useCallback(() => sessionRef.current?.sendNow(), []),
    interrupt: useCallback(() => sessionRef.current?.interrupt(), []),
    dismissError: useCallback(() => setError(null), [])
  }
}
