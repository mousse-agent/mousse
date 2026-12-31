import { useEffect } from 'react'
import { create } from 'zustand'
import type { LocalModelState, LocalModelStatus } from '../../shared/localModels'
import type { PhoneSpeechChoice, PhoneSpeechKind, PhoneSpeechOptions } from '../../shared/speechRelay'
import { errorText } from '../lib/errorText'
import { cancelRemoteSpeechDownload, deleteRemoteSpeechModel, downloadRemoteSpeechModel, fetchRemoteSpeechOptions, RemoteSpeechError } from '../speech/remoteSpeechClient'
import { SPEECH_KINDS } from './speechKinds'

/**
 * Which speech models are where: this computer's downloads, and what each other computer answers. Kept for the whole
 * window, so the Speech page and the model window show the same, and a download goes on when the window closes.
 */

/** What another computer answered last. */
export interface ComputerAnswer {
  offer?: PhoneSpeechOptions
  /** The model the voices in `offer` belong to; empty for that computer's own choice. */
  model?: string
  /** Why it did not answer the last time: no window open there, or anything else. */
  failed?: 'closed' | 'failed'
}

interface ModelStates {
  /** This computer's models; a kind is missing until it was read. */
  here: Partial<Record<PhoneSpeechKind, Record<string, LocalModelState>>>
  /** By `placeKey`. */
  computers: Record<string, ComputerAnswer>
  /** Downloads on other computers asked for from this window, by `placeKey` and model: newer than the answer. */
  asked: Record<string, LocalModelState>
  /** How many times each computer was asked to say its models again, by its node id. */
  again: Record<string, number>
}

export const useModelStates = create<ModelStates>(() => ({ here: {}, computers: {}, asked: {}, again: {} }))

export const placeKey = (kind: PhoneSpeechKind, node: string): string => `${kind}|${node}`
export const askedKey = (kind: PhoneSpeechKind, node: string, modelId: string): string => `${kind}|${node}|${modelId}`
export const modelKey = (model: PhoneSpeechChoice): string => (model.source === 'local' ? `local:${model.modelId}` : `provider:${model.providerId}:${model.modelId}`)

function setHere(kind: PhoneSpeechKind, statuses: readonly LocalModelStatus[]): void {
  useModelStates.setState(({ here }) => ({ here: { ...here, [kind]: { ...here[kind], ...Object.fromEntries(statuses.map(({ modelId, state }) => [modelId, state])) } } }))
}

function setComputer(kind: PhoneSpeechKind, node: string, change: ComputerAnswer): void {
  const key = placeKey(kind, node)
  useModelStates.setState(({ computers }) => ({ computers: { ...computers, [key]: { ...computers[key], ...change } } }))
}

function setAsked(key: string, state: LocalModelState | null): void {
  useModelStates.setState(({ asked }) => {
    const { [key]: _before, ...rest } = asked
    return { asked: state ? { ...rest, [key]: state } : rest }
  })
}

/** Keeps this computer's downloads of `kind` current while shown. */
export function useLocalModels(kind: PhoneSpeechKind): void {
  useEffect(() => {
    let disposed = false
    const { api } = SPEECH_KINDS[kind]
    const unsubscribe = api.onStatus((status) => setHere(kind, [status]))
    api.list().then((statuses) => { if (!disposed) setHere(kind, statuses) }, () => undefined)
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [kind])
}

/** Reads the models of `node` again where they are shown: its providers changed. */
export function readComputerAgain(node: string): void {
  useModelStates.setState(({ again }) => ({ again: { ...again, [node]: (again[node] ?? 0) + 1 } }))
}

/** What `node` uses and has right now, also when that changed there since it was last read; undefined when it does not answer. */
export async function readComputerNow(kind: PhoneSpeechKind, node: string): Promise<PhoneSpeechOptions | undefined> {
  const offer = await fetchRemoteSpeechOptions(node, kind).catch(() => undefined)
  // An answer about the model this computer asks for has that model's voices: it is left as it is.
  if (offer && !useModelStates.getState().computers[placeKey(kind, node)]?.model) setComputer(kind, node, { offer, failed: undefined })
  return offer
}

/** Waits before each new try to list the models of a computer that is online but did not answer. */
const RETRY_DELAYS_MS = [3_000, 6_000, 12_000, 30_000]
/** How often a download that computer started by itself is looked at again. */
const WATCH_MS = 3_000

export interface AskedComputer {
  node: string
  online: boolean
  /** The model this computer asks it for: its voices come with the answer. */
  model?: PhoneSpeechChoice
}

/** Asks each of `computers` that is online for its models of `kind`, again until it answers, while shown. */
export function useComputerModels(kind: PhoneSpeechKind, computers: readonly AskedComputer[]): void {
  const again = useModelStates((state) => state.again)
  const key = JSON.stringify(computers.filter((computer) => computer.online).map(({ node, model }) => ({ node, model, again: again[node] })))
  useEffect(() => {
    const controller = new AbortController()
    const timers = new Set<number>()
    const later = (run: () => void, ms: number): void => void timers.add(window.setTimeout(run, ms))
    const load = ({ node, model }: AskedComputer, attempt: number): void => {
      fetchRemoteSpeechOptions(node, kind, controller.signal, model).then(
        (offer) => {
          if (controller.signal.aborted) return
          setComputer(kind, node, { offer, model: model ? modelKey(model) : '', failed: undefined })
          const { asked } = useModelStates.getState()
          if (offer.local.some(({ id, state }) => state.status === 'downloading' && !asked[askedKey(kind, node, id)])) later(() => load({ node, model, online: true }, 0), WATCH_MS)
        },
        (error: unknown) => {
          if (controller.signal.aborted) return
          setComputer(kind, node, { offer: undefined, failed: error instanceof RemoteSpeechError && error.code === 'no_host' ? 'closed' : 'failed' })
          later(() => load({ node, model, online: true }, attempt + 1), RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]!)
        }
      )
    }
    for (const computer of JSON.parse(key) as AskedComputer[]) load(computer, 0)
    return () => {
      controller.abort()
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [kind, key])
}

const failure = (error: unknown): LocalModelState => ({ status: 'error', message: errorText(error) })

/** That computer's model, as the last answer has it from now on. */
function answered(kind: PhoneSpeechKind, node: string, modelId: string, state: LocalModelState, selection?: PhoneSpeechOptions['selection']): void {
  const { offer } = useModelStates.getState().computers[placeKey(kind, node)] ?? {}
  if (offer) setComputer(kind, node, { offer: { ...offer, ...(selection === undefined ? {} : { selection }), local: offer.local.map((model) => (model.id === modelId ? { ...model, state } : model)) } })
}

/** What `node` just saved for itself, as its last answer has it from now on. */
export function theirsNow(kind: PhoneSpeechKind, node: string, change: Partial<PhoneSpeechOptions>): void {
  const { offer, model } = useModelStates.getState().computers[placeKey(kind, node)] ?? {}
  if (!offer) return
  // The voices in an answer about the model this computer asks for are that model's: what `node` uses itself says nothing about them.
  setComputer(kind, node, { offer: { ...offer, ...change, ...(model ? { voice: offer.voice, modelVoices: offer.modelVoices, modelVoiceLabels: offer.modelVoiceLabels } : {}) } })
}

const running = new Map<string, AbortController>()

/** Downloads a model here, or on the computer `node`; resolves with how it ended, and never rejects. */
export async function downloadModel(kind: PhoneSpeechKind, node: string | null, modelId: string, totalBytes: number): Promise<LocalModelState> {
  const started: LocalModelState = { status: 'downloading', receivedBytes: 0, totalBytes }
  if (!node) {
    setHere(kind, [{ modelId, state: started }])
    const state = await SPEECH_KINDS[kind].api.download(modelId).then((status) => status.state, failure)
    setHere(kind, [{ modelId, state }])
    return state
  }
  const key = askedKey(kind, node, modelId)
  const controller = new AbortController()
  running.get(key)?.abort()
  running.set(key, controller)
  const current = (): boolean => running.get(key) === controller
  setAsked(key, started)
  const state = await downloadRemoteSpeechModel(node, kind, modelId, {
    signal: controller.signal,
    onStatus: (next) => { if (current()) setAsked(key, next) }
  }).catch((error: unknown): LocalModelState => (controller.signal.aborted ? { status: 'not-downloaded' } : failure(error)))
  if (!current()) return state
  running.delete(key)
  // A failure is known only here; everything else that computer says itself from now on.
  setAsked(key, state.status === 'error' ? state : null)
  if (state.status !== 'error') answered(kind, node, modelId, state)
  return state
}

const STOPPING_MS = 1_000
const STOPPING_TRIES = 10

export async function cancelDownload(kind: PhoneSpeechKind, node: string | null, modelId: string): Promise<void> {
  if (!node) return void (await SPEECH_KINDS[kind].api.cancelDownload(modelId).catch(() => undefined))
  const key = askedKey(kind, node, modelId)
  running.get(key)?.abort()
  running.delete(key)
  setAsked(key, null)
  answered(kind, node, modelId, { status: 'not-downloaded' })
  let state = await cancelRemoteSpeechDownload(node, kind, modelId).catch(() => undefined)
  // While it is still stopping, that computer says "downloading": it is asked again until it has stopped.
  for (let tries = 0; state?.status === 'downloading' && tries < STOPPING_TRIES; tries++) {
    await new Promise((resolve) => setTimeout(resolve, STOPPING_MS))
    state = await fetchRemoteSpeechOptions(node, kind).then(({ local }) => local.find((model) => model.id === modelId)?.state, () => undefined)
  }
  // Started again meanwhile: that download says how it goes.
  if (state && !running.has(key)) answered(kind, node, modelId, state)
}

/** Deletes a downloaded model; a failure throws, and the model stays as it was. */
export async function deleteModel(kind: PhoneSpeechKind, node: string | null, modelId: string): Promise<void> {
  if (!node) return setHere(kind, [await SPEECH_KINDS[kind].api.remove(modelId)])
  const { state, selection } = await deleteRemoteSpeechModel(node, kind, modelId)
  answered(kind, node, modelId, state, selection)
}
