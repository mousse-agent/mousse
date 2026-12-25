import { NetError, isNetErrorCode, newId } from '../../../shared/net'
import type { BridgeMethod, BridgeRemoteParams } from '../../../shared/bridge'
import {
  ROUTED_METHODS,
  ROUTED_REPLY_BLOB_VERSION,
  isPagedAnswer,
  isRoutedPagedReply,
  isRoutedReply,
  routedKeysAt,
  routedNetMethod,
  type RoutedPage,
  type RoutedPaged,
  type RoutedReply
} from '../../../shared/bridge/routed'
import { engineLimits } from '../../netEngine/limits'
import type { BridgeClient } from '../peers'
import { readPagedReply, reassemblePages } from '../routed/pages'

/**
 * The Hub's engine branch (Phase 1b §9.1). An engine pairing serves the routed rows, not v1's phone API, so each
 * Hub method that has a routed twin is sent as that row (`routed.<method>`), with the v1 params turned into the
 * row's own. `bridge.dispatch` is sent as itself: it is on the engine allowlist. A method without a twin answers
 * `not_supported` for an engine id, and never reaches a v1 session.
 *
 * Every key sent is one the row has had since version 1, so an engine owner of any build takes it and no version
 * needs asking; the few a twin lists as `checked` are sent only after the owner's version was read.
 */
interface Twin {
  method: string
  params(params: unknown): Record<string, unknown>
  /** Keys added after version 1 that the Hub sends only once the owner's version of the row says it takes them. */
  checked?: readonly string[]
}

const same =
  (method: string): Twin => ({ method: routedNetMethod(method), params: (params) => ({ ...(params as object) }) })

/** The Hub's methods (`HUB_METHODS`) an engine pairing answers, and what each is sent as. */
const TWINS: Partial<Record<BridgeMethod, Twin>> = {
  'projects.list': same('projects.list'),
  'threads.list': same('threads.list'),
  'threads.get': same('threads.get'),
  'threads.search': same('threads.search'),
  'threads.create': same('threads.create'),
  'projects.open': same('projects.open'),
  'projects.match': same('projects.match'),
  // `projectId` only to an owner that takes it (`BridgeHub.composerOptions`).
  'composer.options': { ...same('composer.options'), checked: ['projectId'] },
  // `provider` carries the Hub's `agent` filter so the routed row does not collide with `ROUTED_AGENT_KEY`.
  'usage.history': {
    method: routedNetMethod('usage.history'),
    params: (value) => {
      const { range, timeZone, agent } = value as BridgeRemoteParams['usage.history']
      return {
        range,
        ...(timeZone === undefined ? {} : { timeZone }),
        ...(agent === undefined ? {} : { provider: agent })
      }
    }
  },
  'usage.limits': same('usage.limits'),
  'threads.setModel': same('threads.setModel'),
  'quickActions.list': same('quickActions.list'),
  'orchestrator.pendingQuestions': same('orchestrator.pendingQuestions'),
  // The routed send answers once the turn is admitted. Images go with v1's `attachments.stage`, which has no twin,
  // so a send that names staged uploads is refused before anything is sent.
  'orchestrator.send': {
    method: routedNetMethod('orchestrator.send'),
    params: (value) => {
      const params = value as BridgeRemoteParams['orchestrator.send']
      if (params.attachments?.length) throw notSupported()
      return {
        threadId: params.threadId,
        content: params.content,
        ...(params.mode === undefined ? {} : { mode: params.mode })
      }
    }
  },
  // v1's `run` is the id of the v1 send that started the run, which an engine owner never saw: the routed steer and
  // Stop act on the thread's current run, as a window on the owner does.
  'orchestrator.steer': {
    method: routedNetMethod('orchestrator.steer'),
    params: (value) => {
      const params = value as BridgeRemoteParams['orchestrator.steer']
      return { threadId: params.threadId, text: params.text }
    }
  },
  'orchestrator.abort': {
    method: routedNetMethod('orchestrator.abort'),
    params: (value) => ({ threadId: (value as BridgeRemoteParams['orchestrator.abort']).threadId })
  },
  'bridge.dispatch': { method: 'bridge.dispatch', params: (params) => ({ ...(params as object) }) }
}

export function notSupported(): NetError {
  return new NetError('profile_unsupported', 'Not supported for this device.', {
    details: { reason: 'not_supported' }
  })
}

/** What `method` is sent to an engine pairing as; `not_supported` when it has no twin. */
export function engineTwin(method: BridgeMethod): { method: string; params(params: unknown): Record<string, unknown> } {
  const twin = TWINS[method]
  if (!twin) throw notSupported()
  return {
    method: twin.method,
    params: (params) => {
      const sent = twin.params(params)
      const row = ROUTED_METHODS[method]
      // A key the owner's oldest version of the row does not take would be refused there as outdated.
      if (row && Object.keys(sent).some((key) => !routedKeysAt(row, 1).includes(key) && !twin.checked?.includes(key)))
        throw new NetError('internal')
      return sent
    }
  }
}

/** The Hub methods with a routed twin (the rest answer `not_supported` for engine ids). */
export function engineTwinMethods(): BridgeMethod[] {
  return Object.keys(TWINS) as BridgeMethod[]
}

/** The refusals the other computer worded for a person ("That folder does not exist on this computer."). */
const worded = new WeakSet<NetError>()

/** A refusal whose message is the other computer's own words, which a window may show as they are. */
export function isWordedRefusal(error: unknown): error is NetError {
  return error instanceof NetError && worded.has(error)
}

/** A routed refusal, as the error the Hub's callers get: its code when it is a Net code, its word in the details. */
function refusal(reply: Extract<RoutedReply, { ok: false }>): NetError {
  const code = reply.error.code
  const error = new NetError(isNetErrorCode(code) ? code : 'bad_request', reply.error.message, {
    details: { reason: code }
  })
  if (reply.error.message.trim()) worded.add(error)
  return error
}

export interface RoutedResultOptions {
  signal?: AbortSignal
  /** Milliseconds remaining in the caller's single deadline; bounds `net.info`, `getHeldReply`, and fallback pages. */
  remainingMs?: () => number
  /** Maximum fallback `routed.page` RPCs in flight (default 4). */
  pageConcurrency?: number
}

const replyBlobKnown = new WeakMap<BridgeClient, boolean>()
const replyBlobInFlight = new WeakMap<BridgeClient, Promise<boolean>>()

function awaitProbeWithBudget(
  probe: Promise<boolean>,
  signal?: AbortSignal,
  remainingMs?: () => number
): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(new NetError('cancelled'))
  let left: number | undefined
  if (remainingMs) {
    left = remainingMs()
    if (left <= 0) return Promise.reject(new NetError('deadline_exceeded'))
  }
  if (!signal && left === undefined) return probe
  return new Promise<boolean>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }
    const onAbort = (): void => done(() => reject(new NetError('cancelled')))
    const timer =
      left === undefined
        ? undefined
        : setTimeout(() => done(() => reject(new NetError('deadline_exceeded'))), left)
    signal?.addEventListener('abort', onAbort, { once: true })
    probe.then(
      (value) => done(() => resolve(value)),
      (error) => done(() => reject(error))
    )
  })
}

function supportsReplyBlob(
  client: BridgeClient,
  signal?: AbortSignal,
  remainingMs?: () => number
): Promise<boolean> {
  if (!client.getHeldReply) return Promise.resolve(false)
  if (signal?.aborted) return Promise.reject(new NetError('cancelled'))
  if (remainingMs && remainingMs() <= 0) return Promise.reject(new NetError('deadline_exceeded'))
  const known = replyBlobKnown.get(client)
  if (known !== undefined) return Promise.resolve(known)
  let probe = replyBlobInFlight.get(client)
  if (!probe) {
    // Shared probe uses its own deadline and no caller's signal so cancelling
    // or timing out one call never cancels or stalls concurrent callers.
    probe = Promise.resolve(client.rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 10_000 }))
      .then((info) => {
        const value = (info as { replyBlob?: unknown } | null)?.replyBlob
        const supported = Number.isSafeInteger(value) && (value as number) >= ROUTED_REPLY_BLOB_VERSION
        replyBlobKnown.set(client, supported)
        replyBlobInFlight.delete(client)
        return supported
      })
      .catch((error: unknown) => {
        replyBlobInFlight.delete(client)
        // Older peers without `net.info` answer `forbidden`: remember false.
        if (error instanceof NetError && error.code === 'forbidden') {
          replyBlobKnown.set(client, false)
        }
        return false
      })
    replyBlobInFlight.set(client, probe)
  }
  return awaitProbeWithBudget(probe, signal, remainingMs)
}

/** Fetches one page of a long answer with `method`, within the caller's single deadline. */
const pageFetcher =
  (client: BridgeClient, method: string, { signal, remainingMs }: RoutedResultOptions) =>
  (id: string, index: number, pageSignal = signal): Promise<unknown> =>
    client.rpc(method, { id, index }, { id: newId('rpc'), deadlineMs: budgetOf(remainingMs), ...(pageSignal ? { signal: pageSignal } : {}) })
function budgetOf(remainingMs: RoutedResultOptions['remainingMs']): number {
  if (!remainingMs) return engineLimits().hubRoutedDeadlineMs
  const left = remainingMs()
  if (left <= 0) throw new NetError('deadline_exceeded')
  return left
}

/** What the phone API of the older networking answered: a long one is put together from its pages (`reply.page`). */
export async function phoneResult(value: unknown, client: BridgeClient, options: RoutedResultOptions): Promise<unknown> {
  if (!isPagedAnswer(value)) return value
  const page = pageFetcher(client, 'reply.page', options)
  return reassemblePages(value.paged, async (...args) => (await page(...args)) as RoutedPage, options)
}

/**
 * The result a routed row answered: a paged reply is read whole on the bulk lane when `net.info` advertises
 * `replyBlob`, else page by page (`routed.page`) with bounded concurrency, and checked; a refusal is thrown.
 */
export async function routedResult(
  value: unknown,
  client: BridgeClient,
  options?: AbortSignal | RoutedResultOptions
): Promise<unknown> {
  const opts: RoutedResultOptions =
    options instanceof AbortSignal ? { signal: options } : (options ?? {})
  const signal = opts.signal
  let reply: RoutedReply
  if (isRoutedPagedReply(value)) {
    const hasReplyBlob = await supportsReplyBlob(client, signal, opts.remainingMs)
    const readWhole =
      hasReplyBlob && client.getHeldReply
        ? (paged: RoutedPaged) =>
            client.getHeldReply!(paged.id, paged.bytes, {
              ...(signal ? { signal } : {}),
              deadlineMs: budgetOf(opts.remainingMs),
              idle: false
            })
        : undefined
    const fetchPage = pageFetcher(client, routedNetMethod('page'), opts)
    reply = await readPagedReply(
      value.paged,
      async (...args): Promise<RoutedPage> => {
        const page = await fetchPage(...args)
        if (!isRoutedReply(page)) throw new NetError('bad_request')
        if (!page.ok) throw refusal(page)
        return page.result as RoutedPage
      },
      readWhole,
      {
        ...(signal ? { signal } : {}),
        concurrency: opts.pageConcurrency ?? 4,
        onWholeFallback: (error) => {
          console.warn(
            '[bridge.hub] whole reply read failed; falling back to pages:',
            error instanceof Error ? error.message : String(error)
          )
        }
      }
    )
  } else if (isRoutedReply(value)) reply = value
  else throw new NetError('bad_request')
  if (!reply.ok) throw refusal(reply)
  return reply.result
}
