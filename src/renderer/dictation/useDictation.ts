import { useEffect, useRef, useState } from 'react'
import type { DictationSelection } from '../../shared/dictation'
import type { AppErrorShape } from '../../shared/errors'
import { useAppStore } from '../stores/appStore'
import { normalizeTranscriptionError, normalizeVoiceError } from '../utils/voiceErrors'
import { currentSpeechPreferences } from '../speech/speechPreferences'
import { claimMicrophone } from '../speech/microphoneClaim'
import { speechRoute } from '../speech/speechRoute'
import { useDictationStore } from './dictationStore'
import { cancelFirstDictationModel, firstDictationModel } from './firstModel'
import { finishMicrophone, openMicrophone, type Microphone } from './microphone'
import type { AudioLevels } from '../speech/audioLevels'
import { listenLive, prepareToListen } from './listen'
import type { LiveTranscription } from './liveTranscription'
import type { LiveWords } from './liveWords'
import { postProcessDictation, postProcessWords, transcribeRecording, transcribeThere } from './transcribe'

const NOTICE_VISIBLE_MS = 4000
export const NO_SPEECH_MESSAGE = 'No speech was recognized'

export interface UseDictationOptions {
  disabled: boolean
  /** Receives the text of a finished recording, or what was heard of one that failed. */
  onTranscript: (text: string) => void
}

/**
 * The composer's microphone button: records with the microphone and turns the recording into text
 * with the dictation model. The first use picks one (a provider's, else the recommended local model,
 * downloaded first) and records; the model dialog opens only when none can be had.
 */
export function useDictation({ disabled, onTranscript }: UseDictationOptions) {
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  /** A local model's recording, transcribed while the user speaks; providers use the recorder. */
  const liveRef = useRef<LiveTranscription | null>(null)
  /** The model the live recording runs on, so its text is cleaned up for that model even if the choice changes. */
  const liveSelectionRef = useRef<DictationSelection | null>(null)
  /** A local model's recording in its tail after the stop: Cancel or unmount drops it before it is finished. */
  const tailRef = useRef<(() => void) | null>(null)
  const recordingChunksRef = useRef<Blob[]>([])
  const recordingTimerRef = useRef<number | null>(null)
  const recordingStartRef = useRef<number>(0)
  /** When the user asked to stop, for the stop-to-text time in the log. */
  const stopRequestedRef = useRef<number | null>(null)
  const noticeTimerRef = useRef<number | null>(null)
  const captureTicket = useRef(0)
  const capturePending = useRef(false)
  const captureMounted = useRef(true)
  const captureMicrophone = useRef<Microphone | null>(null)
  const transcribeAbortRef = useRef<AbortController | null>(null)
  const onTranscriptRef = useRef(onTranscript)
  const startRef = useRef<() => void>(() => undefined)
  /** The first use is picking its model (and downloading it); Cancel drops that without opening the dialog. */
  const choosing = useRef(false)
  const choiceCancelled = useRef(false)
  onTranscriptRef.current = onTranscript

  /** The words so far, while a local model listens and until its final text is in. */
  const [words, setWords] = useState<LiveWords | null>(null)
  const wordsRef = useRef<LiveWords | null>(null)
  const showWords = (next: LiveWords | null) => {
    wordsRef.current = next
    setWords(next)
  }
  const [isRecording, setIsRecording] = useState(false)
  const [recordingPending, setRecordingPending] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [recordingDuration, setRecordingDuration] = useState(0)
  const [levels, setLevels] = useState<AudioLevels | null>(null)
  const [error, setError] = useState<AppErrorShape>()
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
      const recorder = mediaRecorderRef.current
      if (recorder) {
        recorder.onstop = null
        recorder.onerror = null
        recorder.ondataavailable = null
        if (recorder.state === 'recording') recorder.stop()
      }
      liveRef.current?.cancel()
      liveRef.current = null
      tailRef.current?.()
      tailRef.current = null
      transcribeAbortRef.current?.abort()
      transcribeAbortRef.current = null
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
      showWords(null)
      if (text) onTranscriptRef.current(text)
      else showNotice(NO_SPEECH_MESSAGE)
    } catch (failure) {
      if (!live()) return
      // The words already on screen stay with the person.
      const heard = wordsRef.current
      showWords(null)
      if (heard) onTranscriptRef.current(heard.settled + heard.open)
      setError(normalizeTranscriptionError(failure))
    } finally {
      if (live()) setTranscribing(false)
    }
  }

  /** Turns a finished recorder file into text with the selected local/provider model or remote service computer. */
  const transcribeBlob = async (blob: Blob, remoteNode: string | null): Promise<string> => {
    if (blob.size === 0) return ''
    if (remoteNode) {
      transcribeAbortRef.current?.abort()
      const controller = new AbortController()
      transcribeAbortRef.current = controller
      try {
        return await transcribeThere(remoteNode, blob, { signal: controller.signal })
      } finally {
        if (transcribeAbortRef.current === controller) transcribeAbortRef.current = null
      }
    }
    const selection = useDictationStore.getState().selection
    if (!selection) throw new Error('No dictation model is selected. Choose one under Settings, Speech.')
    return transcribeRecording(blob, selection)
  }

  const begin = async () => {
    if (isRecording || transcribing || disabled || capturePending.current || !captureMounted.current) return
    const ticket = ++captureTicket.current
    capturePending.current = true
    setRecordingPending(true)
    setError(undefined)
    setNotice(null)
    const preferences = currentSpeechPreferences()
    const remoteNode = preferences.dictationNode
    // Load the model while the user speaks rather than after they stop (only when running locally).
    const selection = remoteNode ? null : useDictationStore.getState().selection
    let microphone: Microphone | undefined
    let release: (() => void) | undefined
    const fail = (failure: unknown) => {
      stopRecordingTimer()
      const recorder = mediaRecorderRef.current
      if (recorder) {
        recorder.onstop = null
        recorder.onerror = null
        recorder.ondataavailable = null
        if (recorder.state === 'recording') recorder.stop()
      }
      liveRef.current?.cancel()
      liveRef.current = null
      microphone?.stop()
      release?.()
      captureMicrophone.current = null
      mediaRecorderRef.current = null
      recordingChunksRef.current = []
      if (captureMounted.current && ticket === captureTicket.current) {
        setIsRecording(false)
        setLevels(null)
        setError(normalizeVoiceError(failure))
      }
    }
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new DOMException('Unavailable', 'NotSupportedError')
      release = await claimMicrophone('dictation')
      if (!captureMounted.current || ticket !== captureTicket.current) {
        release()
        return
      }
      if (selection) prepareToListen(selection)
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
      const startTimer = () => {
        setIsRecording(true)
        recordingTimerRef.current = window.setInterval(() => setRecordingDuration(Math.floor((Date.now() - recordingStartRef.current) / 1000)), 200)
      }
      if (selection) {
        const live = await listenLive(selection, microphone.stream, (heard) => {
          if (captureMounted.current && ticket === captureTicket.current) showWords(postProcessWords(heard, selection))
        })
        if (!captureMounted.current || ticket !== captureTicket.current) {
          live?.cancel()
          microphone.stop()
          return
        }
        if (live) {
          liveRef.current = live
          liveSelectionRef.current = selection
          startTimer()
          return
        }
      }
      const recorder = new MediaRecorder(microphone.stream)
      recordingChunksRef.current = []
      mediaRecorderRef.current = recorder
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordingChunksRef.current.push(event.data)
      }
      recorder.onerror = (event) => fail(event)
      recorder.onstop = () => {
        stopRecordingTimer()
        microphone?.stop()
        captureMicrophone.current = null
        mediaRecorderRef.current = null
        if (!captureMounted.current || ticket !== captureTicket.current) return
        setIsRecording(false)
        setLevels(null)
        const blob = new Blob(recordingChunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        void transcribe(() => transcribeBlob(blob, remoteNode), ticket)
      }
      recorder.start()
      startTimer()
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
    if (!speechRoute('dictation', currentSpeechPreferences(), useDictationStore.getState().selection)) {
      setError(undefined)
      void chooseAndStart()
      return
    }
    void begin()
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
    if (live) {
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
        if (tailRef.current === drop) tailRef.current = null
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
      void transcribe(() => finished.then(({ text }) => text).then((text) => postProcessDictation(text, liveSelection)), ticket)
      return
    }
    const recorder = mediaRecorderRef.current
    if (recorder?.state !== 'recording') return
    stopRequestedRef.current = performance.now()
    const microphone = captureMicrophone.current
    // A cancel during the tail detaches the recorder, which ends the tail early and drops the recording.
    void (microphone ? finishMicrophone(microphone, () => recorder.onstop === null) : Promise.resolve()).then(() => {
      if (recorder.state === 'recording') recorder.stop()
    })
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
    const recorder = mediaRecorderRef.current
    if (recorder) {
      recorder.onstop = null
      recorder.onerror = null
      recorder.ondataavailable = null
      if (recorder.state === 'recording') recorder.stop()
    }
    mediaRecorderRef.current = null
    recordingChunksRef.current = []
    liveRef.current?.cancel()
    liveRef.current = null
    captureMicrophone.current?.stop()
    captureMicrophone.current = null
    stopRequestedRef.current = null
    showWords(null)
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
    notice,
    /** The local model the first use is downloading before it records, and how to stop that. */
    downloading,
    cancelDownload,
    start,
    stop,
    cancel
  }
}
