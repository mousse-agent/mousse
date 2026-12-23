import { randomUUID } from 'node:crypto'
import { newId, type NodeId, type RpcId } from '../../shared/net'
import { NET_LOCAL_CAPABILITY } from '../../shared/net/local'
import {
  PHONE_SPEECH_METHODS,
  SPEECH_REMOTE_METHODS,
  SPEECH_REMOTE_PROGRESS_EVENT,
  type PhoneSpeechMethod,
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

const REQUEST_ID = /^[A-Za-z0-9_-]{4,64}$/
const ALLOWED_SPEECH_METHODS = new Set<string>(Object.values(PHONE_SPEECH_METHODS))

/** Per-method RPC deadlines for remote speech calls. */
const DOWNLOAD_DEADLINE_MS = 15 * 60_000
const MEDIA_DEADLINE_MS = 10 * 60_000
const DEFAULT_DEADLINE_MS = 60_000

function deadlineFor(method: PhoneSpeechMethod): number {
  if (method === PHONE_SPEECH_METHODS.download) return DOWNLOAD_DEADLINE_MS
  if (method === PHONE_SPEECH_METHODS.speak || method === PHONE_SPEECH_METHODS.transcribe) return MEDIA_DEADLINE_MS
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
 * otherwise only the newest one waiting is kept (download status, dictation partials). `settled`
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
  cutOff(node: NodeId): 'there' | 'here' | 'either' | undefined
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
  const params = domainObject(value ?? {}, ['profileId', 'node', 'method', 'params', 'requestId'])
  if (typeof params.node !== 'string' || !params.node.trim() || params.node.length > 128)
    throw new DomainRpcError('invalid_params', 'Choose a computer')
  if (typeof params.method !== 'string' || !ALLOWED_SPEECH_METHODS.has(params.method))
    throw new DomainRpcError('invalid_params', 'Not a supported remote speech method')
  if (params.requestId !== undefined && (typeof params.requestId !== 'string' || !REQUEST_ID.test(params.requestId)))
    throw new DomainRpcError('invalid_params', 'Invalid speech request id')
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

        const node = params.node as NodeId
        const speechMethod = params.method as PhoneSpeechMethod
        const speechParams = params.params as Record<string, unknown>
        const requestId = typeof params.requestId === 'string' ? params.requestId : undefined
        const peers = await forProfile(binding.profileId)
        const computer: ComputerRef = { node, name: peers.name(node, 'another computer') }

        const cutOff = peers.cutOff(node)
        if (cutOff) throw computerNeedsUpdate(computer, cutOff)

        let client: BridgeClient
        try {
          client = peers.client(node)
        } catch (error) {
          throw translateNetError(error, computer, speechMethod) ?? computerOffline(computer)
        }
        if (client.state() !== 'open') throw computerOffline(computer)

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
          throw translateNetError(error, computer, speechMethod) ?? error
        } finally {
          forwarding.abort()
          if (key && activeCalls.get(key)?.rpcId === rpcId) activeCalls.delete(key)
        }
      }
    })
  }

  return unsubscribe
}
