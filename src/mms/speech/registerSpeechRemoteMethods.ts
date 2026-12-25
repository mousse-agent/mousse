import { randomUUID } from 'node:crypto'
import { NetError, newId, type NodeId, type RpcId } from '../../shared/net'
import { NET_LOCAL_CAPABILITY } from '../../shared/net/local'
import {
  PHONE_SPEECH_METHODS,
  SPEECH_REMOTE_METHODS,
  SPEECH_REMOTE_PROGRESS_EVENT,
  SPEECH_WHERE_MAX,
  type PhoneSpeechMethod,
  type PhoneSpeechOptions,
  type SavedSpeechComputer,
  type SpeechComputerNow,
  type SpeechRemoteMethod
} from '../../shared/speechRelay'
import { PHONE_SPEECH_CAPABILITIES, validatePhoneSpeechParams } from '../bridge/remote/speech'
import {
  computerNeedsUpdate,
  computerOffline,
  translateNetError,
  type ComputerRef
} from '../bridge/routed/computerErrors'
import type { BridgeClient, PeerDirectory } from '../bridge/peers'
import { DomainHandlerRegistry, DomainRpcError, domainObject } from '../protocol/domainRegistry'
import { refusal } from './SpeechRelay'

const REQUEST_ID = /^[A-Za-z0-9_-]{4,64}$/
const ALLOWED_SPEECH_METHODS = new Set<string>(Object.values(PHONE_SPEECH_METHODS))

/** Per-method RPC deadlines for remote speech calls. */
const DOWNLOAD_DEADLINE_MS = 15 * 60_000
const MEDIA_DEADLINE_MS = 10 * 60_000
const DEFAULT_DEADLINE_MS = 60_000
/** Longer than anyone speaks: a recording has no limit, and one asked for again goes on where it was. */
const LISTEN_DEADLINE_MS = 12 * 60 * 60_000
/** A piece of a recording is small and is sent again: a link that went quiet shows soon. */
const UPLOAD_DEADLINE_MS = 15_000

function deadlineFor(method: PhoneSpeechMethod): number {
  if (method === PHONE_SPEECH_METHODS.download) return DOWNLOAD_DEADLINE_MS
  if (method === PHONE_SPEECH_METHODS.speak) return MEDIA_DEADLINE_MS
  if (method === PHONE_SPEECH_METHODS.listen) return LISTEN_DEADLINE_MS
  if (method === PHONE_SPEECH_METHODS.upload) return UPLOAD_DEADLINE_MS
  return DEFAULT_DEADLINE_MS
}

/** How long one progress event keeps trying while the window's event slots are all taken. */
export const PROGRESS_RETRY_MS = 15_000
const PROGRESS_RETRY_STEP_MS = 20

type EmitProgress = (data: unknown) => Promise<void>

/**
 * Sends a call's progress to the window one event at a time, in order. The server takes only a few
 * events per window at once (other features, such as a bot's browser view, use the same slots) and
 * refuses the rest, so an event that is refused for that reason waits and is sent again.
 *
 * `lossless` keeps every event (read aloud audio, where a lost part loses the rest of the reading);
 * otherwise only the newest one waiting is kept (download status, the words so far). `settled`
 * resolves once everything was sent, with the first error that lost an event, if any.
 */
export function createProgressForwarder(emit: EmitProgress, signal: AbortSignal, lossless: boolean, retryMs = PROGRESS_RETRY_MS) {
  const waiting: unknown[] = []
  let running: Promise<void> | null = null
  let lost: unknown = null

  const sendOne = async (data: unknown): Promise<void> => {
    const deadline = Date.now() + retryMs
    for (;;) {
      if (signal.aborted) return
      try {
        await emit(data)
        return
      } catch (error) {
        const full = error instanceof DomainRpcError && error.code === 'resource_limit'
        if (!full || Date.now() >= deadline || signal.aborted) throw error
        await new Promise((resolve) => setTimeout(resolve, PROGRESS_RETRY_STEP_MS))
      }
    }
  }

  const pump = async (): Promise<void> => {
    await Promise.resolve()
    while (waiting.length > 0 && !signal.aborted) {
      const data = waiting.shift()
      try {
        await sendOne(data)
      } catch (error) {
        lost ??= error
        if (lossless) waiting.length = 0
      }
    }
    waiting.length = 0
    running = null
  }

  return {
    push(data: unknown): void {
      if (signal.aborted || (lossless && lost)) return
      if (!lossless) waiting.length = 0
      waiting.push(data)
      running ??= pump()
    },
    async settled(): Promise<unknown> {
      while (running) await running
      return lost
    }
  }
}

export interface SpeechRemotePeersPort {
  client(node: NodeId): BridgeClient
  name(node: NodeId, fallback?: string): string
  cutOff(node: NodeId): 'there' | 'here' | undefined
  whereNow(node: NodeId, device?: string): { now?: NodeId | null; device?: string }
}

const CHANGE_IT = 'choose another model in Settings, Speech'
/** Refusals about the access to threads there, which speech on that computer needs too. */
const THREAD_ACCESS = new Set(['capability', 'off', 'read_only', 'blocked', 'not_connected'])

/** The computer is not one of the owner's devices any more. */
function noLongerPaired(node: NodeId): DomainRpcError {
  return new DomainRpcError('unknown_computer', `The computer that runs speech is no longer paired with this one. Pair it again, or ${CHANGE_IT}.`, { node })
}

/**
 * Why speech did not run on `computer`, in words about speech: the shared words of a call to another computer
 * (`translateNetError`) are about its threads. `sent`: that computer answered the call.
 */
function speechError(error: unknown, computer: ComputerRef, method: PhoneSpeechMethod, sent: boolean): DomainRpcError | undefined {
  const said = translateNetError(error, computer, method)
  if (!said) return undefined
  const { name } = computer
  const reason = (said.details as { reason?: unknown } | undefined)?.reason
  const words =
    error instanceof NetError && error.code === 'disabled'
      ? sent
        ? `${name} doesn't run speech for this computer right now. Try again later, or ${CHANGE_IT}.`
        : `The computer that runs speech can't be reached. Check that networking is on in Settings, Devices, or ${CHANGE_IT}.`
      : said.code === 'computer_offline'
        ? `${name} is offline. Reconnect it, or ${CHANGE_IT}.`
        : said.code === 'computer_forbidden' && typeof reason === 'string' && THREAD_ACCESS.has(reason)
          ? `${name} doesn't let this computer use its speech. Allow it there in Settings, Devices, or ${CHANGE_IT}.`
          : undefined
  return words ? new DomainRpcError(said.code, words, said.details) : said
}

/** Whether a computer's options say a dictation warm-up leaves a running dictation alone. */
function warmKeepsListening(answer: unknown): boolean {
  const offer = answer as Partial<PhoneSpeechOptions> | null
  return offer?.ok === true && offer.kind === 'dictation' && offer.warmKeepsListening === true
}

interface ActiveCall {
  controller: AbortController
  client: BridgeClient
  rpcId: RpcId
  method: PhoneSpeechMethod
}

export function validateSpeechRemoteParams(
  method: SpeechRemoteMethod,
  value: unknown
): Record<string, unknown> {
  if (method === 'speech.remote.cancel') {
    const params = domainObject(value ?? {}, ['profileId', 'requestId'])
    if (typeof params.requestId !== 'string' || !REQUEST_ID.test(params.requestId))
      throw new DomainRpcError('invalid_params', 'A speech request id is required')
    return params
  }
  if (method === 'speech.remote.where') {
    const params = domainObject(value ?? {}, ['profileId', 'computers'])
    const { computers } = params
    const saved = (row: unknown): boolean => {
      const { node, device } = domainObject(row, ['node', 'device'])
      return typeof node === 'string' && !!node.trim() && node.length <= 128 && (device === undefined || (typeof device === 'string' && device.length <= 128))
    }
    if (!Array.isArray(computers) || computers.length > SPEECH_WHERE_MAX || !computers.every(saved))
      throw new DomainRpcError('invalid_params', 'Name the computers to look for')
    return params
  }
  const params = domainObject(value ?? {}, ['profileId', 'node', 'method', 'params', 'requestId', 'asksFirst'])
  if (typeof params.node !== 'string' || !params.node.trim() || params.node.length > 128)
    throw new DomainRpcError('invalid_params', 'Choose a computer')
  if (typeof params.method !== 'string' || !ALLOWED_SPEECH_METHODS.has(params.method))
    throw new DomainRpcError('invalid_params', 'Not a supported remote speech method')
  if (params.requestId !== undefined && (typeof params.requestId !== 'string' || !REQUEST_ID.test(params.requestId)))
    throw new DomainRpcError('invalid_params', 'Invalid speech request id')
  // Says nothing here: a window sends it so that a service from before `warmKeepsListening` refuses the call.
  if (params.asksFirst !== undefined && params.asksFirst !== true)
    throw new DomainRpcError('invalid_params', 'Invalid speech request')
  let validatedParams: Record<string, unknown>
  try {
    validatedParams = validatePhoneSpeechParams(params.method, params.params ?? {})
  } catch {
    throw new DomainRpcError('invalid_params', `Invalid parameters for ${params.method}`)
  }
  return { ...params, params: validatedParams }
}

/**
 * Local GUI methods for calling another connected computer's speech API (`speech.*`) over Net
 * (both v1 and engine pairings), forwarding live progress back on the calling window's connection.
 */
export function registerSpeechRemoteMethods(
  registry: DomainHandlerRegistry,
  forProfile: (profileId: string) => SpeechRemotePeersPort | PeerDirectory | Promise<SpeechRemotePeersPort | PeerDirectory>
): () => void {
  const activeCalls = new Map<string, ActiveCall>()
  const callKey = (connectionId: string, requestId: string): string => `${connectionId}\u0000${requestId}`

  const abortCall = (key: string): boolean => {
    const entry = activeCalls.get(key)
    if (!entry) return false
    activeCalls.delete(key)
    entry.controller.abort()
    void entry.client.rpcCancel(entry.rpcId).catch(() => undefined)
    return true
  }

  const unsubscribe = registry.onConnectionClosed((connectionId) => {
    const prefix = `${connectionId}\u0000`
    for (const key of [...activeCalls.keys()]) {
      if (key.startsWith(prefix)) abortCall(key)
    }
  })

  for (const method of SPEECH_REMOTE_METHODS) {
    registry.register({
      method, refs: 'none',
      scope: 'profile',
      capability: NET_LOCAL_CAPABILITY,
      requiredCapabilities: [NET_LOCAL_CAPABILITY],
      validate: (value) => validateSpeechRemoteParams(method, value),
      handle: async (context, params, binding) => {
        const connection = context.connection
        if (!connection || connection.clientType !== 'gui' || !binding)
          throw new DomainRpcError('forbidden', 'Only a Mousse window may call remote speech methods')

        if (method === 'speech.remote.cancel') {
          const requestId = params.requestId as string
          return { ok: true, cancelled: abortCall(callKey(connection.id, requestId)) }
        }

        const peers = await forProfile(binding.profileId)
        if (method === 'speech.remote.where') {
          const computers = (params.computers as SavedSpeechComputer[]).map(({ node, device }): SpeechComputerNow => ({
            node,
            ...peers.whereNow(node as NodeId, device)
          }))
          return { computers }
        }

        const node = params.node as NodeId
        const speechMethod = params.method as PhoneSpeechMethod
        const speechParams = params.params as Record<string, unknown>
        const requestId = typeof params.requestId === 'string' ? params.requestId : undefined
        const computer: ComputerRef = { node, name: peers.name(node, 'another computer') }

        const cutOff = peers.cutOff(node)
        if (cutOff) throw computerNeedsUpdate(computer, cutOff)

        let client: BridgeClient
        try {
          client = peers.client(node)
          if (client.state() !== 'open') throw new NetError('peer_offline')
        } catch (error) {
          if (peers.whereNow(node).now === null) throw noLongerPaired(node)
          throw speechError(error, computer, speechMethod, false) ?? computerOffline(computer)
        }

        const controller = new AbortController()
        const rpcId = newId('rpc')
        const key = requestId ? callKey(connection.id, requestId) : null
        if (key) {
          if (activeCalls.has(key)) abortCall(key)
          activeCalls.set(key, { controller, client, rpcId, method: speechMethod })
        }

        const signal = connection.lifetime
          ? AbortSignal.any([controller.signal, connection.lifetime])
          : controller.signal
        const capability = PHONE_SPEECH_CAPABILITIES[speechMethod]
        const emit = connection.emitConnectionEvent
        // Read aloud's audio comes only as progress: every part must reach the window.
        const lossless = speechMethod === PHONE_SPEECH_METHODS.speak
        // Stops sending what is still queued once the call ends, whichever way it ends.
        const forwarding = new AbortController()
        const progress =
          requestId && emit
            ? createProgressForwarder(
                (data) => emit(SPEECH_REMOTE_PROGRESS_EVENT, { requestId, node, data }, signal),
                AbortSignal.any([signal, forwarding.signal]),
                lossless
              )
            : null

        try {
          if (speechMethod === PHONE_SPEECH_METHODS.warm && speechParams.kind === 'dictation') {
            // An older Mousse stops a dictation that runs there with another model. The answer counts only for the
            // connection it came on, since a computer that comes back may be older: from here to the call nothing waits.
            const { connection: askedOn } = client
            const offer = await client.rpc(PHONE_SPEECH_METHODS.options, { kind: 'dictation' }, {
              id: newId('rpc'),
              deadlineMs: deadlineFor(PHONE_SPEECH_METHODS.options),
              signal
            })
            if (!warmKeepsListening(offer) || signal.aborted || client.state() !== 'open' || client.connection !== askedOn)
              return refusal('unavailable', `${computer.name} did not say that its dictation goes on while a model loads.`)
          }
          const answer = await client.rpc(speechMethod, speechParams, {
            id: rpcId,
            ...(capability.mutating ? { idem: randomUUID() } : {}),
            deadlineMs: deadlineFor(speechMethod),
            signal,
            ...(progress ? { onProgress: (data: unknown) => progress.push(data) } : {})
          })
          // The answer goes after the progress, so the window has every part when it reads it.
          const lost = progress ? await progress.settled() : null
          if (lost && lossless && !signal.aborted)
            throw new DomainRpcError('failed', `Part of the audio from ${computer.name} could not reach this window.`)
          return answer
        } catch (error) {
          throw speechError(error, computer, speechMethod, true) ?? error
        } finally {
          forwarding.abort()
          if (key && activeCalls.get(key)?.rpcId === rpcId) activeCalls.delete(key)
        }
      }
    })
  }

  return unsubscribe
}
