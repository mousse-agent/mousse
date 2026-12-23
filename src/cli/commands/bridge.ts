import type { ParsedArgs } from '../parseArgs'
import { connectDaemonClient, type DaemonClient } from '../daemonClient'
import { bindDaemonProfile } from '../profileBinding'
import { failureJson, writeOutput } from '../output'
import { readerMayLeave } from '../cliProcessGuard'
import { NetError, newId } from '../../shared/net'
import type {
  BridgeHubLocalMethod,
  BridgeHubLocalParams,
  BridgeHubRequestOptions,
  BridgeEntityRef
} from '../../shared/bridge'
import { qualifyId } from '../../shared/threadRef'
import type { NodeId as NetNodeId } from '../../shared/net'
import { validateBridgeHubLocal } from '../../mms/bridge/hub/local'
import { netCliFailure } from './net'
import { computerFailureKind, computerFailureLine } from '../../shared/bridge/computerErrors'
/**
 * What a failed command prints. A request to another computer that its status refused or that failed on its way keeps
 * its kind's code and the words naming that computer, as a window shows them; anything else is a Net failure.
 */
export function bridgeCliFailure(error: unknown): { code: string; error: string; exitCode: number } {
  const kind = computerFailureKind(error)
  if (!kind) return netCliFailure(error)
  const { code, message, details } = error as { code: string; message?: unknown; details?: { name?: unknown } }
  const name = typeof details?.name === 'string' ? details.name : 'The other computer'
  return {
    code,
    error: typeof message === 'string' && message.trim() ? message.slice(0, 300) : computerFailureLine(kind, name),
    exitCode: 1
  }
}
export const BRIDGE_HUB_SUBCOMMANDS = [
  'projects',
  'threads',
  'get',
  'search',
  'create',
  'send',
  'attach',
  'steer',
  'abort',
  'dispatch',
  'result',
  'cancel',
  'requests'
] as const
/**
 * Whether `bridge <subcommand>` is one of the Hub's. `threads` is both the Hub's list of a computer's
 * threads (`bridge threads <node-id>`) and the owner's switch (`bridge threads [on|off]`, with no node):
 * it is the switch when it has no argument, or exactly `on` or `off`.
 */
export function isBridgeHubCommand(args: Pick<ParsedArgs, 'subcommand' | 'positional'>): boolean {
  if (!BRIDGE_HUB_SUBCOMMANDS.includes(args.subcommand as (typeof BRIDGE_HUB_SUBCOMMANDS)[number])) return false
  if (args.subcommand !== 'threads') return true
  const [first, ...rest] = args.positional
  return !(first === undefined || ((first === 'on' || first === 'off') && rest.length === 0))
}
export type BridgeHubCliRequest =
  | { method: BridgeHubLocalMethod; params: BridgeHubLocalParams[BridgeHubLocalMethod] }
  /** `bridge attach`: a thread of another computer, by its qualified id, shown until stopped. */
  | { attach: string }
export interface BridgeHubCliIO {
  emit(value: unknown, text: string): void
  /** Gives `update` each event about the thread, until stopped; `ready` runs once events are heard. */
  watch?(threadId: string, ready: () => Promise<unknown>, update: (value: unknown) => void): Promise<void>
  requestChosen?(id: string): void
}
export type BridgeHubCliClient = Pick<DaemonClient, 'request'>
function invalid(message: string): never {
  const error = new Error(message) as Error & {
    code: string
  }
  error.code = 'bad_request'
  throw error
}
function flag(args: ParsedArgs, key: string): string | undefined {
  const value = args.flags.get(key)
  if (value === undefined) return
  if (typeof value !== 'string' || !value.length) return invalid(`--${key} requires a value.`)
  return value
}
function number(args: ParsedArgs, key: string, required = false): number | undefined {
  const value = flag(args, key)
  if (value === undefined) return required ? invalid(`--${key} is required.`) : undefined
  const result = Number(value)
  if (!Number.isFinite(result) || result <= 0)
    return invalid(`--${key} requires a positive number.`)
  return result
}
export function prepareBridgeHubCommand(args: ParsedArgs): BridgeHubCliRequest {
  if (args.command !== 'bridge' || !BRIDGE_HUB_SUBCOMMANDS.includes(args.subcommand as any))
    return invalid('Unknown Bridge Hub command.')
  if (
    args.globals.provider ||
    args.globals.model ||
    args.globals.apiKey ||
    args.globals.continueSession ||
    args.globals.sessionId ||
    args.globals.print
  )
    return invalid('Bridge Hub commands do not accept provider or chat overrides.')
  const sub = args.subcommand!,
    mutate = ['create', 'send', 'steer', 'abort', 'dispatch'].includes(sub),
    permitted = new Set([
      'profile',
      'mode',
      ...(mutate ? ['id', 'idem', 'deadline'] : []),
      ...(sub === 'threads' || sub === 'create' ? ['project'] : []),
      ...(sub === 'search' ? ['limit'] : []),
      ...(sub === 'dispatch'
        ? [
            'repo',
            'base',
            'agent',
            'prompt',
            'turns',
            'tools',
            'elapsed',
            'input-tokens',
            'output-tokens',
            'cost'
          ]
        : [])
    ])
  for (const key of args.flags.keys()) {
    if (!permitted.has(key)) return invalid('Unsupported Bridge Hub flag.')
    flag(args, key)
  }
  const count: Record<string, number> = {
    projects: 1,
    threads: 1,
    get: 2,
    search: 2,
    create: 2,
    send: 3,
    attach: 2,
    steer: 4,
    abort: 3,
    dispatch: 1,
    result: 1,
    cancel: 1
  }
  if (sub === 'requests' ? args.positional.length > 1 : args.positional.length !== count[sub])
    return invalid('Invalid positional arguments for this Bridge command.')
  const target = args.positional[0] as NetNodeId,
    method = `bridge.hub.${sub}` as BridgeHubLocalMethod
  const options: BridgeHubRequestOptions = {
    id: (flag(args, 'id') ?? newId('rpc')) as BridgeHubRequestOptions['id']
  }
  if (mutate) {
    options.idem = flag(args, 'idem') ?? options.id
    const deadline = number(args, 'deadline')
    if (deadline !== undefined) options.deadlineMs = deadline
  }
  const ref: BridgeEntityRef = { nodeId: target, entityId: args.positional[1] }
  let params: unknown
  switch (sub) {
    case 'projects':
      params = { target }
      break
    case 'threads':
      params = { target, ...(flag(args, 'project') ? { projectId: flag(args, 'project') } : {}) }
      break
    case 'attach':
      validateBridgeHubLocal('bridge.hub.get', { ref })
      return { attach: qualifyId(ref.nodeId, ref.entityId) }
    case 'get':
      params = { ref }
      break
    case 'search':
      params = {
        target,
        query: args.positional[1],
        ...(number(args, 'limit') ? { limit: number(args, 'limit') } : {})
      }
      break
    case 'create':
      params = {
        target,
        name: args.positional[1],
        options,
        ...(flag(args, 'project') ? { projectId: flag(args, 'project') } : {})
      }
      break
    case 'send':
      params = { ref, content: args.positional[2], options }
      break
    case 'steer':
      params = { ref, run: args.positional[2], text: args.positional[3], options }
      break
    case 'abort':
      params = { ref, run: args.positional[2], options }
      break
    case 'result':
    case 'cancel':
      params = { id: args.positional[0] }
      break
    case 'requests':
      params = args.positional.length ? { target } : {}
      break
    case 'dispatch': {
      const limits: Record<string, number | undefined> = {
        maxTurns: number(args, 'turns', true),
        maxToolCalls: number(args, 'tools', true),
        maxElapsedMs: number(args, 'elapsed', true)
      }
      for (const [flagName, key] of [
        ['input-tokens', 'maxInputTokens'],
        ['output-tokens', 'maxOutputTokens'],
        ['cost', 'maxCostUsd']
      ]) {
        const value = number(args, flagName)
        if (value !== undefined) limits[key] = value
      }
      params = {
        target,
        options,
        input: {
          repoId: flag(args, 'repo'),
          baseCommit: flag(args, 'base'),
          agent: flag(args, 'agent'),
          prompt: flag(args, 'prompt'),
          limits
        }
      }
      break
    }
  }
  return { method, params: validateBridgeHubLocal(method, params) }
}
export async function executeBridgeHubCommand(
  request: BridgeHubCliRequest,
  client: BridgeHubCliClient,
  io: BridgeHubCliIO
): Promise<number> {
  if ('attach' in request) {
    if (!io.watch) return invalid('Attach requires a local event subscription.')
    const threadId = request.attach
    // As a window keeps a thread in view; closing the connection lets it go.
    await io.watch(
      threadId,
      async () => {
        await client.request('threads.focus', { threadId })
        return client.request('thread.snapshot', { threadId })
      },
      (value) => io.emit(value, JSON.stringify(value))
    )
    return 0
  }
  const params = validateBridgeHubLocal(request.method, request.params),
    id = (params as { options?: BridgeHubRequestOptions }).options?.id
  if (id) io.requestChosen?.(id)
  const result = await client.request(request.method, params)
  const value = id ? { id, result } : result
  io.emit(value, JSON.stringify(value, null, 2))
  return 0
}
/** What `bridge attach` needs of the daemon connection. */
export type BridgeThreadEvents = Pick<DaemonClient['client'], 'connected' | 'onEvent' | 'onConnectionClosed' | 'subscribe'>
/** Shows one thread: the whole of it as `ready` reads it, then every event about it, until `signal` or the daemon ends it. */
export async function watchBridgeThread(
  connection: BridgeThreadEvents,
  threadId: string,
  ready: () => Promise<unknown>,
  update: (value: unknown) => void,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return
  if (!connection.connected) throw new NetError('peer_offline')
  /** Events heard before the snapshot is shown: those it does not hold yet follow it. */
  let early: Array<{ sequence: number; type: string; data: unknown }> | undefined = []
  const show = ({ type, data }: { type: string; data: unknown }): void => update({ type, data })
  const offEvent = connection.onEvent((event, delivery) => {
    if (event.threadId !== threadId || delivery?.replay) return
    if (early) early.push(event)
    else show(event)
  })
  let offClosed = (): void => undefined
  let stop = (): void => undefined
  const ended = new Promise<void>((resolve, reject) => {
    stop = resolve
    offClosed = connection.onConnectionClosed((error) =>
      reject(new NetError('peer_offline', 'The local daemon connection closed.', { cause: error }))
    )
  })
  void ended.catch(() => undefined)
  signal.addEventListener('abort', stop, { once: true })
  const started = async (): Promise<void> => {
    await connection.subscribe(0)
    const snapshot = await ready()
    if (signal.aborted) return
    show({ type: 'thread.snapshot', data: snapshot })
    const revision = (snapshot as { revision?: number } | null)?.revision ?? 0
    for (const event of early ?? []) if (event.sequence > revision) show(event)
    early = undefined
  }
  try {
    await Promise.race([started(), ended])
    await ended
  } finally {
    signal.removeEventListener('abort', stop)
    offEvent()
    offClosed()
  }
}
export async function runBridgeHubCommand(args: ParsedArgs): Promise<void> {
  let client: DaemonClient | undefined
  try {
    const request = prepareBridgeHubCommand(args)
    client = await connectDaemonClient({
      homeDir: args.globals.homeDir || undefined,
      requestTimeoutMs: 60000
    })
    await bindDaemonProfile(client, args.globals.profile)
    process.exitCode = await executeBridgeHubCommand(request, client, {
      emit: (value, text) => writeOutput(args.globals.mode, value, () => text),
      requestChosen: (id) => process.stderr.write(`Request: ${id}\n`),
      watch: async (threadId, ready, update) => {
        const abort = new AbortController()
        const stop = () => abort.abort()
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
        // Attach prints until stopped: its reader leaving stops it as Ctrl+C does.
        const readerLeft = readerMayLeave(stop)
        try {
          await watchBridgeThread(client!.client, threadId, ready, update, abort.signal)
        } finally {
          readerLeft()
          process.removeListener('SIGINT', stop)
          process.removeListener('SIGTERM', stop)
        }
      }
    })
  } catch (error) {
    const failure = bridgeCliFailure(error)
    process.stderr.write(
      args.globals.mode === 'json'
        ? `${failureJson(failure, error)}\n`
        : `Error [${failure.code}]: ${failure.error}\n`
    )
    process.exitCode = failure.exitCode
  } finally {
    await client?.close()
  }
}
