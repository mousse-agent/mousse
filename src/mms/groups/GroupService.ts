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
  'existing'
])
function failure(code = 'unavailable') {
  return new DomainRpcError(code, 'Group request could not be completed')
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
    return caps.length <= 64 && caps.every((cap) => typeof cap === 'string' && /^groups\.[a-z][a-z.]{0,47}$/u.test(cap))
  }
}

/** A refused version 2 hello: the client predates version 2, and it closes after refusing. */
const refusedHello = (error: unknown) =>
  error instanceof DomainRpcError && (error as DomainRpcError & { hello?: true }).hello === true

type Pending = {
  id: number
  write: () => void
  accept: (result: unknown) => void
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
  private readonly ready: Promise<{ capabilities: GroupMethod[] }>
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

  async capabilities(): Promise<GroupMethod[]> {
    const { capabilities } = await this.ready
    if (this.stopped) throw failure()
    // Only operations MMS forwards reach a window.
    return capabilities.filter((cap) => methods.includes(cap))
  }

  async call<M extends GroupMethod>(
    method: M,
    input: GroupCalls[M][0],
    requireChat: boolean
  ): Promise<GroupCalls[M][1]> {
    const { capabilities } = await this.ready
    if (this.stopped) throw failure()
    // A GUI must not enter a channel that its client cannot read or send to.
    if (
      !capabilities.includes(method) ||
      (requireChat && !chatMethods.every((m) => capabilities.includes(m)))
    )
      throw failure('unsupported')
    const result = await this.exchange(method, input, (value): value is GroupCalls[M][1] =>
      validReply(method, input, value)
    )
    if (this.stopped) throw failure()
    return result
  }

  private exchange<T>(
    op: GroupMethod | 'hello',
    input: unknown,
    valid: (value: unknown) => value is T
  ): Promise<T> {
    if (this.next > 0xffffffff) {
      this.stop()
      return Promise.reject(failure())
    }
    const id = this.next++
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        id,
        write: () => this.child.stdin.write(command(id, op, input)),
        accept(value) {
          if (!valid(value)) throw failure()
          resolve(value)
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
    if ('result' in value) request.accept(value.result)
    else if ('error' in value && typeof value.error === 'string' && errors.has(value.error)) {
      const error = failure(value.error)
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
    try {
      const result = await session.call(method, input, requireChat).catch(async (error: unknown) => {
        if (!refusedHello(error) || this.version !== 2) throw error
        // The refusal closed that client. Say version 1 to a new one; a hello is not a write.
        this.version = 1
        if (this.session === session) this.session = undefined
        signal?.removeEventListener('abort', cancel)
        session = this.connect()
        signal?.addEventListener('abort', cancel)
        return session.call(method, input, requireChat)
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

  async close(): Promise<void> {
    this.disposed = true
    await this.session?.close()
  }
}
