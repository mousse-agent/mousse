import type { GroupCalls, GroupMethod } from '../../shared/groups'
import { DomainRpcError } from '../protocol/domainRegistry'
import { command, groupClientInstalled, groupProfileProvisioned, Replies, spawnGroupClient, type GroupChild } from './pipe'
import { chatMethods, methods, validInput, validReply } from './validation'

const errors = new Set([
  'invalid_request',
  'unavailable',
  'unsupported',
  'access_denied',
  'busy',
  'stale_revision',
  'id_conflict',
  'limit',
  'trust_failed',
  'storage_unavailable',
  // Version 2: command status, joins and invitations.
  'unknown_operation',
  'uncertain',
  'expired',
  'not_found',
  'existing',
  // Hosted Groups (issue #3287 D3).
  'pass_required',
  'pass_invalid',
  'pass_expired',
  'stale_generation'
])
function failure(code = 'unavailable') {
  return new DomainRpcError(code, 'Group request could not be completed')
}

/** The child's operations for Groups hosted by Mousse Plus. Never offered to a window. */
export const MANAGED_OPS = ['groups.create', 'groups.create.status', 'groups.pass.supply'] as const
export type ManagedOp = (typeof MANAGED_OPS)[number] | 'groups.issuers.set'

/** `{"ev":"pass.needed"}`: the child wants a Space pass. It never carries a key or a pass. */
export type PassNeeded = {
  purpose: 'open' | 'initialize'
  groupId?: string
  spaceId?: string
  creationOpId?: string
}
export type PassBrokerFn = (events: PassNeeded[]) => Promise<void>

/** A refusal with the events the child wrote just before it. */
class Refused extends DomainRpcError {
  constructor(
    code: string,
    readonly events: PassNeeded[]
  ) {
    super(code, 'Group request could not be completed')
  }
}

const ID = /^[0-9a-f]{32}$/u
const HANDLE = /^[A-Za-z0-9_-]{1,128}$/u
function passNeeded(value: Record<string, unknown>): PassNeeded | undefined {
  const { ev, purpose, groupId, spaceId, creationOpId, ...rest } = value
  if (ev !== 'pass.needed' || Object.keys(rest).length || (purpose !== 'open' && purpose !== 'initialize'))
    return undefined
  if (groupId !== undefined && (typeof groupId !== 'string' || !HANDLE.test(groupId))) return undefined
  for (const id of [spaceId, creationOpId]) if (id !== undefined && (typeof id !== 'string' || !ID.test(id))) return undefined
  if (purpose === 'initialize' ? !creationOpId : !spaceId) return undefined
  return {
    purpose,
    ...(groupId ? { groupId: groupId as string } : {}),
    ...(spaceId ? { spaceId: spaceId as string } : {}),
    ...(creationOpId ? { creationOpId: creationOpId as string } : {})
  }
}

// Version 1 lists exactly the five chat methods; version 2 also lists the Group edits.
// A newer client may answer a version 2 hello with version 1 only if its list fits version 1.
function hello(version: 1 | 2) {
  return (value: unknown): value is { version: 1 | 2; capabilities: GroupMethod[] } => {
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).length !== 2 ||
      !('version' in value) ||
      (value.version !== 1 && value.version !== 2) ||
      value.version > version ||
      !('capabilities' in value)
    )
      return false
    const caps = value.capabilities
    if (!Array.isArray(caps) || new Set(caps).size !== caps.length) return false
    // Version 1 lists only the chat methods. Version 2 lists every operation this client and profile have: a newer
    // client may name operations MMS does not know yet (they are never called), and a hosted-only profile leaves
    // some out.
    if (value.version === 1) return caps.length <= chatMethods.length && caps.every((cap) => chatMethods.includes(cap))
    return caps.length <= 64 && caps.every((cap) => typeof cap === 'string' && cap.length <= 64 && /^groups(?:\.[a-z][a-z0-9_]*)+$/u.test(cap))
  }
}

/** A refused version 2 hello: the client predates version 2, and it closes after refusing. */
const refusedHello = (error: unknown) =>
  error instanceof DomainRpcError && (error as DomainRpcError & { hello?: true }).hello === true

type Pending = {
  id: number
  events: PassNeeded[]
  write: () => void
  accept: (result: unknown, events: PassNeeded[]) => void
  reject: (error: DomainRpcError) => void
}

// All request IDs and callbacks belong to one process, including its handshake.
class Session {
  private readonly replies = new Replies()
  // GroupService bounds all outstanding calls (including handshake waiters).
  // Only the first queued call can have a live deadline and receive a reply.
  private readonly queue: Pending[] = []
  private timer?: NodeJS.Timeout
  private next = 1
  private readonly ready: Promise<{ result: { capabilities: GroupMethod[] } }>
  private stopped = false
  private finish!: () => void
  private readonly done = new Promise<void>((resolve) => {
    this.finish = resolve
  })
  private deadline?: NodeJS.Timeout
  private readonly version: 1 | 2

  constructor(
    private readonly child: GroupChild,
    private readonly invalidate: () => void,
    released: () => void,
    version: 1 | 2 = 2
  ) {
    child.on('error', this.stop)
    child.stdin.on('error', this.stop)
    child.stdout.on('error', this.stop)
    child.stdout.once('end', this.stop)
    child.stdout.once('close', this.stop)
    child.stdout.on('data', (bytes: Buffer) => {
      if (this.stopped) return
      try {
        this.replies.push(bytes, (value) => this.receive(value))
      } catch {
        this.stop()
      }
    })
    child.once('close', () => {
      this.retire()
      clearTimeout(this.deadline)
      this.finish()
      released()
    })
    this.version = version
    this.ready = this.exchange('hello', { version }, hello(version))
  }

  /** Every operation the client listed, including ones MMS uses itself and never forwards. */
  async listed(): Promise<string[]> {
    const {
      result: { capabilities }
    } = await this.ready
    if (this.stopped) throw failure()
    return capabilities
  }

  async capabilities(): Promise<GroupMethod[]> {
    // Only operations MMS forwards reach a window.
    return (await this.listed()).filter((cap): cap is GroupMethod => methods.includes(cap as GroupMethod))
  }

  async call<T>(
    method: GroupMethod | ManagedOp,
    input: unknown,
    requireChat: boolean,
    valid: (value: unknown) => value is T
  ): Promise<{ result: T; events: PassNeeded[] }> {
    const {
      result: { capabilities }
    } = await this.ready
    if (this.stopped) throw failure()
    // A GUI must not enter a channel that its client cannot read or send to.
    if (
      !(capabilities as string[]).includes(method) ||
      (requireChat && !chatMethods.every((m) => capabilities.includes(m)))
    )
      throw failure('unsupported')
    const reply = await this.exchange(method, input, valid)
    if (this.stopped) throw failure()
    return reply
  }

  private exchange<T>(
    op: GroupMethod | ManagedOp | 'hello',
    input: unknown,
    valid: (value: unknown) => value is T
  ): Promise<{ result: T; events: PassNeeded[] }> {
    if (this.next > 0xffffffff) {
      this.stop()
      return Promise.reject(failure())
    }
    const id = this.next++
    return new Promise((resolve, reject) => {
      this.queue.push({
        id,
        events: [],
        write: () => this.child.stdin.write(command(id, op, input)),
        accept(value, events) {
          if (!valid(value)) throw failure()
          resolve({ result: value, events })
        },
        reject
      })
      this.dispatch()
    })
  }

  private dispatch() {
    const request = this.queue[0]
    if (this.stopped || this.timer || !request) return
    this.timer = setTimeout(this.stop, request.id === 1 ? 5000 : 35000)
    try {
      request.write()
    } catch {
      this.stop()
    }
  }

  private receive(value: unknown) {
    // Version 2 events come only just before the reply to the request that raised them, at most a few per request.
    // Only `pass.needed` is read here; any other event is not this request's answer and closes the pipe as before.
    if (this.version === 2 && value && typeof value === 'object' && 'ev' in value && !('re' in value)) {
      const request = this.queue[0]
      const event = passNeeded(value as Record<string, unknown>)
      if (!this.timer || !request || !event || request.events.length >= 16) throw failure()
      request.events.push(event)
      return
    }
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).length !== 2 ||
      !('re' in value) ||
      typeof value.re !== 'number'
    )
      throw failure()
    const request = this.queue[0]
    if (!this.timer || !request || request.id !== value.re) throw failure()
    if ('result' in value) request.accept(value.result, request.events)
    else if ('error' in value && typeof value.error === 'string' && errors.has(value.error)) {
      const error = new Refused(value.error, request.events)
      // Only an explicit refusal of version 2 means "older client"; a crash or a bad reply does not.
      // A version 1 client refuses version 2 with `unsupported` (older builds said `invalid_request`).
      if (
        value.re === 1 &&
        this.version === 2 &&
        (value.error === 'unsupported' || value.error === 'invalid_request')
      )
        Object.assign(error, { hello: true })
      request.reject(error)
    }
    else throw failure()
    clearTimeout(this.timer)
    this.timer = undefined
    this.queue.shift()
    if (value.re === 1 && 'error' in value) this.stop()
    // Finish parsing this batch before another ID becomes eligible for a reply.
    else if (this.queue.length) queueMicrotask(() => this.dispatch())
  }

  private retire() {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.timer)
    for (const request of this.queue) request.reject(failure())
    this.queue.length = 0
    this.invalidate()
  }

  // A lost send is uncertain. Never replay it or generate another message ID.
  readonly stop = () => {
    if (this.stopped) return
    this.retire()
    this.deadline = setTimeout(() => {
      try {
        this.child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      this.finish()
    }, 1000)
    this.child.stdin.destroy()
    try {
      this.child.kill()
    } catch {
      /* force termination at the shutdown deadline */
    }
  }

  close() {
    this.stop()
    return this.done
  }
}

export class GroupService {
  private session?: Session
  private disposed = false
  private active = 0
  // Lowered to 1 for this service's life once a client refuses version 2.
  private version: 1 | 2 = 2

  constructor(
    readonly profileId: string,
    private readonly home: string,
    private readonly invalidate: (reason: 'send' | 'open' | 'disconnect') => void,
    private readonly start: (home: string) => GroupChild | undefined = spawnGroupClient,
    private readonly installed: () => boolean = groupClientInstalled,
    private readonly provisioned: (home: string) => boolean = groupProfileProvisioned
  ) {}

  private broker?: PassBrokerFn
  /** Who answers the child's `pass.needed` events. */
  setPassBroker(broker: PassBrokerFn | undefined) {
    this.broker = broker
  }

  /**
   * Whether the chat Group client ships with this app and this profile has a chat profile for it. Most installs and
   * profiles have neither, which is not an error: nothing is started and nothing is reported.
   */
  clientInstalled(): boolean {
    return this.installed() && this.provisioned(this.home)
  }

  private readonly changed = (reason: 'send' | 'open' | 'disconnect' = 'disconnect') => {
    try {
      this.invalidate(reason)
    } catch {
      // A failed display listener cannot veto shutdown or undo a confirmed write.
    }
  }

  private connect(): Session {
    if (!this.session) {
      const child = this.start(this.home)
      if (!child) throw failure()
      const session: Session = new Session(
        child,
        this.changed,
        () => {
          if (this.session === session) this.session = undefined
        },
        this.version
      )
      this.session = session
    }
    return this.session
  }

  async call<M extends GroupMethod>(
    method: M,
    params: GroupCalls[M][0],
    signal?: AbortSignal,
    requireChat = false
  ): Promise<GroupCalls[M][1]> {
    if (this.disposed || signal?.aborted) throw failure()
    if (!validInput(method, params)) throw failure('invalid_params')
    if (this.active >= 8) throw failure('busy')
    const input = structuredClone(params)
    let session: Session
    try {
      session = this.connect()
    } catch {
      throw failure()
    }
    this.active++
    const cancel = () => session.stop()

    signal?.addEventListener('abort', cancel)
    const valid = (value: unknown): value is GroupCalls[M][1] => validReply(method, input, value)
    try {
      const result = await this.passing(session, method, input, requireChat, valid).catch(async (error: unknown) => {
        if (!refusedHello(error) || this.version !== 2) throw error
        // The refusal closed that client. Say version 1 to a new one; a hello is not a write.
        this.version = 1
        if (this.session === session) this.session = undefined
        signal?.removeEventListener('abort', cancel)
        session = this.connect()
        signal?.addEventListener('abort', cancel)
        return this.passing(session, method, input, requireChat, valid)
      })
      if (this.disposed || signal?.aborted || this.session !== session) throw failure()
      // Opening history advances the local read position.
      if (method === 'groups.send' || method === 'groups.open')
        this.changed(method === 'groups.send' ? 'send' : 'open')
      return result
    } finally {
      signal?.removeEventListener('abort', cancel)
      this.active--
    }
  }

  /** The methods this profile's client advertised. Starts the client when needed. */
  async capabilities(signal?: AbortSignal): Promise<GroupMethod[]> {
    if (this.disposed || signal?.aborted) throw failure()
    for (let attempt = 0; ; attempt++) {
      let session: Session
      try {
        session = this.connect()
      } catch {
        throw failure()
      }
      try {
        return [...(await session.capabilities())]
      } catch (error) {
        if (attempt || !refusedHello(error) || this.version !== 2) throw error
        this.version = 1
        if (this.session === session) this.session = undefined
      }
    }
  }

  /**
   * Runs one request and answers its pass events. A `pass_required` refusal is retried once after a pass was
   * supplied; events beside a result (an early renewal) are answered after it, without delaying the caller.
   */
  private async passing<T>(
    session: Session,
    op: GroupMethod | ManagedOp,
    input: unknown,
    requireChat: boolean,
    valid: (value: unknown) => value is T
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        const { result, events } = await session.call(op, input, requireChat, valid)
        if (events.length && this.broker) void this.broker(events).catch(() => undefined)
        return result
      } catch (error) {
        if (!(error instanceof Refused) || refusedHello(error)) throw error
        if (error.code === 'pass_required' && attempt === 0 && error.events.length && this.broker) {
          try {
            await this.broker(error.events)
          } catch {
            throw failure('pass_required')
          }
          continue
        }
        // Only the fixed code leaves this process; events stay here.
        throw failure(error.code)
      }
    }
  }

  /** Every operation the client listed, for MMS's own hosted Group work. Empty when it cannot start. */
  async listed(): Promise<string[]> {
    if (this.disposed) return []
    try {
      return await this.connect().listed()
    } catch {
      return []
    }
  }

  /** A hosted-Group operation for MMS itself (creation and passes). Its input and result never reach a window. */
  async managed(op: ManagedOp, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.disposed) throw failure()
    if (this.active >= 8) throw failure('busy')
    const session = this.connect()
    this.active++
    try {
      const valid = (value: unknown): value is Record<string, unknown> =>
        !!value && typeof value === 'object' && !Array.isArray(value)
      // Supplying a pass never asks for another one.
      if (op === 'groups.pass.supply' || op === 'groups.issuers.set') {
        const { result } = await session.call(op, input, false, valid).catch((error: unknown) => {
          throw error instanceof DomainRpcError ? failure(error.code) : failure()
        })
        return result
      }
      return await this.passing(session, op, input, false, valid)
    } finally {
      this.active--
    }
  }

  async close(): Promise<void> {
    this.disposed = true
    await this.session?.close()
  }
}
