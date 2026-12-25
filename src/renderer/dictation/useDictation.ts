import { useEffect, useRef, useState } from 'react'
import type { AppErrorShape } from '../../shared/errors'
import { useAppStore } from '../stores/appStore'
import { normalizeTranscriptionError, normalizeVoiceError } from '../utils/voiceErrors'
import { currentSpeechPreferences } from '../speech/speechPreferences'
import { claimMicrophone } from '../speech/microphoneClaim'
import { speechRoute, type DictationRoute } from '../speech/speechRoute'
import { useDictationStore } from './dictationStore'
import { cancelFirstDictationModel, firstDictationModel } from './firstModel'
import { finishMicrophone, openMicrophone, type Microphone } from './microphone'
import type { AudioLevels } from '../speech/audioLevels'
import { listenLive, prepareToListen } from './listen'
import type { LiveTranscription } from './liveTranscription'
import type { LiveWords } from './liveWords'
import { hearAgain, MissingSpeech } from './missingSpeech'
import { finishedText, postProcessWords } from './transcribe'

const NOTICE_VISIBLE_MS = 4000
export const NO_SPEECH_MESSAGE = 'No speech was recognized'

export interface UseDictationOptions {
  disabled: boolean
  /** The draft the text goes to: what is missing of a recording can be heard again only while its draft shows. */
  draftKey?: string
  /** Receives the text of a finished recording, or what was heard of one that failed. The whole text comes `instead` of that. */
  onTranscript: (text: string, instead?: string) => void
}

/**
 * The composer's microphone button: records with the microphone and turns the recording into text
 * with the dictation model. The first use picks one (a provider's, else the recommended local model,
 * downloaded first) and records; the model dialog opens only when none can be had.
 */
export function useDictation({ disabled, draftKey, onTranscript }: UseDictationOptions) {
  /** The recording, transcribed while the user speaks. */
  const liveRef = useRef<LiveTranscription | null>(null)
  /** The model the recording runs on, so its text is cleaned up for that model even if the choice changes. */
  const liveSelectionRef = useRef<DictationRoute | null>(null)
  /** Drops a recording between its stop and its text: Cancel or unmount ends the work on it. */
  const tailRef = useRef<(() => void) | null>(null)
  const recordingTimerRef = useRef<number | null>(null)
  const recordingStartRef = useRef<number>(0)
  /** When the user asked to stop, for the stop-to-text time in the log. */
  const stopRequestedRef = useRef<number | null>(null)
  const noticeTimerRef = useRef<number | null>(null)
  const captureTicket = useRef(0)
  const capturePending = useRef(false)
  const captureMounted = useRef(true)
  const captureMicrophone = useRef<Microphone | null>(null)
  const onTranscriptRef = useRef(onTranscript)
  const startRef = useRef<() => void>(() => undefined)
  /** The first use is picking its model (and downloading it); Cancel drops that without opening the dialog. */
  const choosing = useRef(false)
  const choiceCancelled = useRef(false)
  onTranscriptRef.current = onTranscript

  /** The words so far, while the user speaks and until the final text is in. */
  const [words, setWords] = useState<LiveWords | null>(null)
  const [isRecording, setIsRecording] = useState(false)
  const [recordingPending, setRecordingPending] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [recordingDuration, setRecordingDuration] = useState(0)
  const [levels, setLevels] = useState<AudioLevels | null>(null)
  const [error, setError] = useState<AppErrorShape>()
  /** Recordings with a part that could not be heard, kept until it is heard or dismissed. */
  const [missing, setMissing] = useState<Array<{ draftKey: string | undefined; speech: MissingSpeech }>>([])
  const draftKeyRef = useRef(draftKey)
  draftKeyRef.current = draftKey
  const [notice, setNotice] = useState<string | null>(null)
  /** The local model the first use is downloading before it records. */
  const [downloading, setDownloading] = useState<string | null>(null)

  useEffect(() => {
    captureMounted.current = true
    return () => {
      captureMounted.current = false
      captureTicket.current += 1
      if (recordingTimerRef.current) window.clearInterval(recordingTimerRef.current)
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current)
      liveRef.current?.cancel()
      liveRef.current = null
      tailRef.current?.()
      tailRef.current = null
      captureMicrophone.current?.stop()
    }
  }, [])

  const stopRecordingTimer = () => {
    if (recordingTimerRef.current) {
      window.clearInterval(recordingTimerRef.current)
      recordingTimerRef.current = null
    }
  }

  const showNotice = (message: string) => {
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current)
    setNotice(message)
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null
      setNotice(null)
    }, NOTICE_VISIBLE_MS)
  }

  /** Shows the text `work` produces for the recording that just stopped. */
  const transcribe = async (work: () => Promise<string>, ticket: number) => {
    const live = () => captureMounted.current && ticket === captureTicket.current
    const stopRequested = stopRequestedRef.current ?? performance.now()
    const recordingReady = performance.now()
    stopRequestedRef.current = null
    setTranscribing(true)
    try {
      const text = (await work()).trim()
      console.info(
        `[dictation] stop to text ${Math.round(performance.now() - stopRequested)} ms ` +
          `(recording ready after ${Math.round(recordingReady - stopRequested)} ms)`
      )
      if (!live()) return
      setWords(null)
      if (text) onTranscriptRef.current(text)
      else showNotice(NO_SPEECH_MESSAGE)
    } catch (failure) {
      if (!live()) return
      setWords(null)
      if (failure instanceof MissingSpeech) {
        if (failure.heard) onTranscriptRef.current(failure.heard)
        setMissing((all) => [...all, { draftKey: draftKeyRef.current, speech: failure }])
      } else setError(normalizeTranscriptionError(failure))
    } finally {
      if (live()) setTranscribing(false)
    }
  }

  const missingHere = missing.filter((entry) => entry.draftKey === draftKey)

  const hearMissing = async () => {
    setTranscribing(true)
    for (const entry of missingHere) {
      const { text, still } = await hearAgain(entry.speech)
      if (!captureMounted.current) return
      // Another draft shows by now: this one gets its words when it shows again.
      if (draftKeyRef.current !== entry.draftKey) continue
      if (text !== entry.speech.heard) onTranscriptRef.current(text, entry.speech.heard)
      setMissing((all) => all.flatMap((other) => other !== entry ? [other] : still ? [{ ...entry, speech: still }] : []))
    }
    setTranscribing(false)
  }

  const begin = async (selection: DictationRoute) => {
    if (isRecording || transcribing || disabled || capturePending.current || !captureMounted.current) return
    const ticket = ++captureTicket.current
    capturePending.current = true
    setRecordingPending(true)
    setError(undefined)
    setNotice(null)
    let microphone: Microphone | undefined
    let release: (() => void) | undefined
    const fail = (failure: unknown) => {
      stopRecordingTimer()
      liveRef.current?.cancel()
      liveRef.current = null
      microphone?.stop()
      release?.()
      captureMicrophone.current = null
      if (captureMounted.current && ticket === captureTicket.current) {
        setIsRecording(false)
        setLevels(null)
        setError(normalizeVoiceError(failure))
      }
    }
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('Unavailable', 'NotSupportedError')
      release = await claimMicrophone('dictation')
      if (!captureMounted.current || ticket !== captureTicket.current) {
        release()
        return
      }
      // Load the model while the user speaks rather than after they stop.
      prepareToListen(selection)
      const { dictationIsolateVoice } = currentSpeechPreferences()
      const device = await openMicrophone({ reduceNoise: false, isolateVoice: dictationIsolateVoice })
      const releaseClaim = release
      release = undefined
      let stopped = false
      microphone = { ...device, stop: () => {
        if (stopped) return
        stopped = true
        try { device.stop() } finally { releaseClaim() }
      } }
      if (!captureMounted.current || ticket !== captureTicket.current) {
        microphone.stop()
        return
      }
      captureMicrophone.current = microphone
      const { levels: recordingLevels } = microphone
      setLevels(() => recordingLevels)
      recordingStartRef.current = Date.now()
      setRecordingDuration(0)
      const live = await listenLive(selection, microphone.stream, (heard) => {
        if (captureMounted.current && ticket === captureTicket.current) setWords(postProcessWords(heard, selection))
      })
      if (!captureMounted.current || ticket !== captureTicket.current) {
        live.cancel()
        microphone.stop()
        return
      }
      liveRef.current = live
      liveSelectionRef.current = selection
      setIsRecording(true)
      recordingTimerRef.current = window.setInterval(() => setRecordingDuration(Math.floor((Date.now() - recordingStartRef.current) / 1000)), 200)
    } catch (failure) {
      fail(failure)
    } finally {
      if (ticket === captureTicket.current) {
        capturePending.current = false
        if (captureMounted.current) setRecordingPending(false)
      }
    }
  }

  /** No model chosen yet: picks one and records, or opens the model dialog when none can be had. */
  const chooseAndStart = async () => {
    choosing.current = true
    choiceCancelled.current = false
    let picked: Awaited<ReturnType<typeof firstDictationModel>> = null
    try {
      picked = await firstDictationModel((label) => { if (captureMounted.current) setDownloading(label) })
    } finally {
      choosing.current = false
      if (captureMounted.current) setDownloading(null)
    }
    if (!captureMounted.current || choiceCancelled.current) return
    const dictation = useDictationStore.getState()
    if (!picked) {
      dictation.openPicker(() => startRef.current())
      return
    }
    dictation.setSelection(picked)
    startRef.current()
  }

  /** Starts recording; with no dictation model or service computer chosen yet, picks a model first and then records. */
  const start = () => {
    if (isRecording || transcribing || disabled || capturePending.current || choosing.current) return
    const dictation = useDictationStore.getState()
    dictation.syncProfile(useAppStore.getState().profileId)
    const route = speechRoute('dictation', currentSpeechPreferences(), useDictationStore.getState().selection)
    if (!route) {
      setError(undefined)
      void chooseAndStart()
      return
    }
    void begin(route)
  }
  startRef.current = start

  /** Stops the first use's model download: nothing records and no dialog opens. */
  const cancelDownload = () => {
    if (!choosing.current) return
    choiceCancelled.current = true
    setDownloading(null)
    cancelFirstDictationModel()
  }

  const stop = () => {
    const live = liveRef.current
    const liveSelection = liveSelectionRef.current
    if (!live) return
    liveRef.current = null
    live.ending()
    stopRequestedRef.current = performance.now()
    const ticket = captureTicket.current
    const microphone = captureMicrophone.current
    // The tail after the stop and the audio still inside the microphone's processing come in first, then the
    // recording ends.
    let dropped = false
    const drop = () => {
      dropped = true
      live.cancel()
    }
    tailRef.current = drop
    const finished = (microphone ? finishMicrophone(microphone, () => dropped) : Promise.resolve()).then(() => {
      // Cancelled during the tail: the live capture is already dropped, and nothing is transcribed.
      return dropped ? { captured: Promise.resolve(), text: Promise.resolve('') } : live.finish()
    })
    // The microphone stays open until the audio up to the stop has been captured.
    void finished.then(({ captured }) => captured).finally(() => {
      microphone?.stop()
      if (captureMicrophone.current === microphone) captureMicrophone.current = null
    })
    stopRecordingTimer()
    setIsRecording(false)
    setLevels(null)
    const text = finished.then(({ text }) => text)
    // Until the text is here, leaving the composer ends the work on it.
    const settled = () => { if (tailRef.current === drop) tailRef.current = null }
    void text.then(settled, settled)
    void transcribe(() => finishedText(text, liveSelection), ticket)
  }

  /** Ends the recording and throws it away: no text, no notice. */
  const cancel = () => {
    const tail = tailRef.current
    if (!isRecording && !tail) return
    // A new ticket makes any transcription of this recording land nowhere.
    captureTicket.current += 1
    tailRef.current = null
    tail?.()
    if (tail) setTranscribing(false)
    stopRecordingTimer()
    liveRef.current?.cancel()
    liveRef.current = null
    captureMicrophone.current?.stop()
    captureMicrophone.current = null
    stopRequestedRef.current = null
    setWords(null)
    setIsRecording(false)
    setLevels(null)
  }

  return {
    words,
    isRecording,
    recordingPending,
    transcribing,
    recordingDuration,
    /** Loudness of the recording while it runs, for the sound wave. */
    levels,
    error,
    dismissError: () => setError(undefined),
    /** Why part of a recording for this draft is missing. */
    missing: missingHere.length ? normalizeTranscriptionError(missingHere.at(-1)!.speech) : undefined,
    hearMissing: () => void hearMissing(),
    dismissMissing: () => setMissing((all) => all.filter((entry) => !missingHere.includes(entry))),
    notice,
    /** The local model the first use is downloading before it records, and how to stop that. */
    downloading,
    cancelDownload,
    start,
    stop,
    cancel
  }
}
