import { methods, type InitializeResponse } from '@agentclientprotocol/sdk'
import { compareVersions } from '../../../driver'
import { closeAcpConnection, type AcpConnection, type AcpConnectionFactory, type AcpLaunchRequest, type AcpRpc } from '../../connection'

const session = methods.agent.session

/** One provider entry owns this pool. Pair only after a real agy handshake and a successful session open.
 * Never refill a pair: late messages from a closed session cannot reach a replacement, and one stuck
 * process can affect at most one other chat. Simultaneous cold launches can still start separately. */
export function shareAntigravityTurns(connect: AcpConnectionFactory, launchKey: () => string | undefined): AcpConnectionFactory {
  const available = new Set<Pair>()
  return request => {
    if (request.purpose !== 'turn' || request.bot || request.cwd) return connect(request)
    const key = launchKey()
    if (!key) return connect(request)
    for (const pair of available) {
      if (pair.key === key) return pair.attach(request)
    }
    return new Pair(connect, key, available).attach(request)
  }
}

interface Member {
  request: AcpLaunchRequest
  active: AcpConnection
  controller: AbortController
  id?: string
}

function sessionId(value: unknown): string | undefined {
  const id = (value as { sessionId?: unknown } | null)?.sessionId
  return typeof id === 'string' && id ? id : undefined
}

class Pair {
  private readonly raw: AcpConnection
  private readonly members = new Set<Member>()
  // agy may advertise commands before session/new returns its id. Deliver only matching updates.
  private opening?: { id: string; update: unknown }[]
  private initialized?: InitializeResponse
  private paired = false
  private ended = false

  constructor(connect: AcpConnectionFactory, readonly key: string, private readonly available: Set<Pair>) {
    this.raw = connect({
      purpose: 'turn',
      handlers: {
        requestPermission: async p => this.owner(p.sessionId)?.request.handlers.requestPermission(p) ?? { outcome: { outcome: 'cancelled' } },
        createElicitation: async p => this.owner(sessionId(p))?.request.handlers.createElicitation?.(p) ?? { action: 'cancel' },
        readTextFile: async p => {
          const read = this.owner(p.sessionId)?.request.handlers.readTextFile
          if (!read) throw new Error('No Antigravity session for file read')
          return read(p)
        },
        writeTextFile: async p => {
          const write = this.owner(p.sessionId)?.request.handlers.writeTextFile
          if (!write) throw new Error('No Antigravity session for file write')
          return write(p)
        }
      },
      // A launch-time login challenge applies to this account. Turn handlers only invalidate its sign-in.
      onAuthUrl: url => { for (const member of this.members) member.request.onAuthUrl?.(url) },
      onExit: () => this.finish()
    })
    this.raw.onUpdate = (update, id) => {
      const owner = this.owner(id)
      if (owner) owner.active.onUpdate?.(update, id)
      else if (id && this.opening && this.opening.length < 32) this.opening.push({ id, update })
    }
    this.raw.connection.signal.addEventListener('abort', () => this.finish(this.raw.connection.signal.reason), { once: true })
  }

  private owner(id?: string): Member | undefined {
    for (const member of this.members) {
      if (id && member.id === id) return member
      // Before sharing, preserve early command lists and request-scoped questions on a dedicated agent.
      if (!this.paired && (!member.id || !id)) return member
    }
    return undefined
  }

  attach(request: AcpLaunchRequest): AcpConnection {
    if (this.members.size) {
      this.paired = true
      this.available.delete(this)
    }
    const controller = new AbortController()
    const close = (error?: unknown) => this.detach(member, error)
    // AcpSessions uses only request and notify. Never expose the SDK's unscoped session helpers.
    const agent = {
      request: (method: string, params: unknown) => this.send(member, method, params),
      notify: async (method: string, params: unknown) => {
        controller.signal.throwIfAborted()
        this.checkOwner(member, params)
        await this.raw.connection.agent.notify(method, params)
      }
    } as AcpRpc['agent']
    const member: Member = {
      request, controller,
      active: {
        connection: { signal: controller.signal, close, agent },
        child: {
          get exitCode() { return controller.signal.aborted ? 0 : null },
          signalCode: null,
          kill: () => { close(); return true }
        }
      }
    }
    this.members.add(member)
    return member.active
  }

  private checkOwner(member: Member, params: unknown): void {
    if (!member.id || member.id !== sessionId(params)) throw new Error('Wrong Antigravity session')
  }

  private async send(member: Member, method: string, params: unknown): Promise<unknown> {
    const signal = member.controller.signal
    signal.throwIfAborted()
    const agent = this.raw.connection.agent
    if (method === methods.agent.initialize && this.initialized) return this.initialized
    const opening = method === session.new || method === session.resume || method === session.load
    if (opening) {
      if (member.id || this.opening) throw new Error('Antigravity session already open')
      if (method === session.new) this.opening = []
      else {
        const id = sessionId(params)
        if (!id || (this.paired && this.owner(id))) throw new Error('Antigravity session unavailable')
        member.id = id // Resume can replay updates before replying.
      }
    } else if (method !== methods.agent.initialize) this.checkOwner(member, params)

    // Closing a logical connection must reject its outstanding requests even if the peer is stuck.
    let abort!: () => void
    const closed = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })
    try {
      const reply = agent.request(method, params)
      if (method === session.new) void reply.then(value => {
        const id = sessionId(value)
        if (signal.aborted && id && !this.ended && !this.owner(id)) this.closeSession(id)
      }, () => {})
      const result = await Promise.race([reply, closed])
      signal.throwIfAborted()
      if (method === methods.agent.initialize) this.initialized = result as InitializeResponse
      if (method === session.new) {
        const id = sessionId(result)
        if (!id || (this.paired && this.owner(id))) throw new Error('Invalid Antigravity session id')
        member.id = id
        for (const early of this.opening ?? []) {
          if (early.id === id && !signal.aborted) member.active.onUpdate?.(early.update, id)
        }
      }
      const version = this.initialized?.agentInfo?.version
      if (opening && !signal.aborted && !this.paired && this.initialized?.agentCapabilities?.sessionCapabilities?.close &&
          version && /^\d+\.\d+\.\d+$/.test(version) && compareVersions(version, '1.6.0') >= 0) this.available.add(this)
      return result
    } catch (error) {
      if (opening) member.id = undefined
      throw error
    } finally {
      if (method === session.new) this.opening = undefined
      signal.removeEventListener('abort', abort)
    }
  }

  private closeSession(sessionId: string): void {
    const agent = this.raw.connection.agent
    void agent.notify(session.cancel, { sessionId }).catch(() => {})
    // A detached chat must not leave native work running if agy cannot confirm the stop.
    const timeout = setTimeout(() => this.finish(new Error('Antigravity session close timed out')), 2_000)
    timeout.unref?.()
    void agent.request(session.close, { sessionId })
      .catch(error => this.finish(error))
      .finally(() => clearTimeout(timeout))
  }

  private detach(member: Member, error?: unknown): void {
    if (!this.members.delete(member)) return
    this.available.delete(this)
    member.controller.abort(error)
    member.request.onExit?.()
    if (this.ended) return
    if (!member.id) this.opening = undefined
    if (!this.members.size) this.finish()
    else if (member.id) this.closeSession(member.id)
  }

  private finish(error?: unknown): void {
    if (this.ended) return
    this.ended = true
    for (const member of this.members) this.detach(member, error)
    closeAcpConnection(this.raw)
  }
}
