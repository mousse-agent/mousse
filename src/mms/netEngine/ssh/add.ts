import { randomBytes } from 'node:crypto'
import { NetError } from '../../../shared/net/errors'
import { isSshParked } from '../../../shared/netEngine/local'
import { HELPER_FAILED } from '../../../shared/netEngine/helperText'
import { helperCode, helperWhy } from '../helper/appChannel'
import type { EngineHelper } from '../helper/connections'
import { engineLimits } from '../limits'
import {
  directionOf,
  USED_AGAIN,
  type EnginePeerChange,
  type EnginePeerRow,
  type EnginePeerStore,
  type EngineSshJournal
} from '../store'

/** `ssh.resolve`'s answer. */
export interface SshResolved {
  routeId: string
  user: string
  hostname: string
  port: number
  pinned: boolean
}

/** `ssh.probe`'s answer: the host key to confirm. */
export interface SshProbe {
  keyType: string
  sha256: string
  inUserKnownHosts: boolean
}

/** B's `profiles` reply (§3.4 step 2). */
export interface SshProfiles {
  computer: string
  os: string
  startsAtLogin: boolean
  profiles: Array<{ selector: string; label: string; networking: boolean; identity?: string }>
  /** The shell B's SSH server ran the session in, as the helper learned it (§3.3). */
  shell: SshShell
}

/** The remote shells the helper reaches B through (§3.3): POSIX `sh`, or Windows OpenSSH's `cmd` or PowerShell. */
export type SshShell = 'sh' | 'cmd' | 'powershell'

/** The shell an `ssh.run` answer names; none (a helper from before Windows remotes) means `sh`. */
export function shellOf(answer: { shell?: unknown }): SshShell {
  return answer.shell === 'cmd' || answer.shell === 'powershell' ? answer.shell : 'sh'
}

/** The SSH add's limits (1b §13.3), app side. */
export interface SshLimits {
  deadlineMs: number
  maxAgeSecs: number
}

export interface SshAddPort {
  peers: EnginePeerStore
  helper(): EngineHelper | undefined
  /** This computer's helper identity and name, as B's grant names it. */
  identity(): string
  name(): string
  limits(): SshLimits
  changed(): void
  /** Seconds since 1970. */
  now(): number
  /** Gives a device the Mousse ID links the SSH route, once it answered there. */
  addRoute(node: EnginePeerRow['localId'], target: { route_id: string; selector: string; shell: string }): Promise<void>
  /** Runs `work` under the lock a removal of the computer `endpoint` takes; unset runs it as it is. */
  exclusive?<T>(endpoint: string, work: () => Promise<T>): Promise<T>
  /** Waits for the removals of `endpoint` under way here, before that lock is taken. */
  settled?(endpoint: string): Promise<void>
  /** The owner adds a computer blocked earlier: the block ends. */
  unblock?(node: EnginePeerRow['localId']): void
  isBlocked?(node: EnginePeerRow['localId']): boolean
  /** Whether a device has the helper's SSH route. */
  routeNeeded?(routeId: string): Promise<boolean>
  /** A device paired already took the SSH route (`row`): it may be dialled again now. */
  joined?(row: EnginePeerRow): void
}

/** §3.5: each reason as one line, `<host>` and `<user>` filled in. */
export function sshErrorText(reason: string, host = 'the other computer', user = 'you'): string {
  switch (reason) {
    case 'auth_denied':
      return 'SSH sign-in was refused. Mousse uses your SSH keys or agent, never a password.'
    case 'host_key_changed':
      return `${host}'s SSH key changed.`
    case 'host_key_unknown':
    case 'probe_again':
      return `Check ${host}'s SSH key first.`
    case 'remote_not_installed':
      return `Mousse isn't installed for ${user} on ${host}, or needs an update. Install or update it there, then open it once.`
    case 'remote_not_running':
      return `Mousse isn't running for ${user} on ${host}. Sign in there and open it once.`
    case 'remote_no_endpoint':
      return `That profile is gone on ${host}.`
    case 'removed':
    case 'not_paired':
      return `${host} removed this computer's access.`
    case 'ssh_proxy_unsupported':
      return "Jump hosts aren't supported yet."
    case 'windows_remote_unsupported':
      return "Adding a Windows computer over SSH isn't supported yet."
    case 'unreachable':
    case 'timeout':
      return `Couldn't reach ${host} over SSH.`
    case 'busy':
      return `${host} is still removing this computer. Try again in a moment.`
    case 'bad_target':
      return `SSH on this computer can't use ${host}. Check the name and your SSH settings.`
    case 'ssh_failed':
      return "SSH didn't start on this computer. Check that it is installed."
    case 'no_route':
      return 'That SSH login is gone. Type it again.'
    case 'store_failed':
      return "Couldn't save that SSH login. Try again."
    default:
      return `Mousse on ${host} didn't answer as expected.`
  }
}

/** The reasons whose own line in `sshErrorText` says all there is to say: what the program said stays a detail. */
const SSH_REASONS = new Set([
  'auth_denied',
  'host_key_changed',
  'host_key_unknown',
  'probe_again',
  'remote_not_installed',
  'remote_not_running',
  'remote_no_endpoint',
  'removed',
  'not_paired',
  'ssh_proxy_unsupported',
  'windows_remote_unsupported',
  'unreachable',
  'timeout',
  'busy',
  'no_route',
  'store_failed'
])

/** One word or several joined by `_`: a code, never something to read. */
const BARE_CODE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/

/** How often a computer that is still removing this one is asked to let it in, and the wait in between. */
const BUSY_TRIES = 8
const BUSY_WAIT_MS = 1_000

/**
 * A helper's or B's refusal, as a NetError carrying its §3.5 reason. A helper reply names its reason as its code and
 * the remote's own output as its text (`'exec' is not recognized…` from a Windows remote): the code decides the line
 * shown, never the raw output, and an unknown code never reads as an internal error.
 */
export function sshError(error: unknown, host?: string, user?: string): NetError {
  const code = helperCode(error)
  if (!code && error instanceof NetError && typeof reasonOf(error) === 'string') return error
  const message = error instanceof Error && error.message !== HELPER_FAILED ? error.message : undefined
  return refusal(code ?? 'remote_failed', (error as { details?: { said?: unknown } } | undefined)?.details?.said ?? message, host, user)
}

/** The most of a remote's own output a refusal carries. */
const DETAIL_MAX = 300

/**
 * A refusal by its reason, with what the helper, ssh or the remote itself said as `detail`. A reason with a line of its
 * own reads as that line. Any other one adds that detail, so nobody is left with only "didn't answer as expected", but
 * never the reason's own code.
 */
function refusal(reason: string, said: unknown, host?: string, user?: string): NetError {
  const text = (typeof said === 'string' ? said : '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, DETAIL_MAX)
  const detail = text && text !== reason ? text : undefined
  const line = sshErrorText(reason, host, user)
  const more = !SSH_REASONS.has(reason) && detail && !BARE_CODE.test(detail) ? detail.replace(/\.$/, '') : ''
  return new NetError('bad_request', more ? `${line.replace(/\.$/, '')} (${more}).` : line, {
    details: { reason, ...(detail ? { detail } : {}) }
  })
}

/**
 * The failures of `prepare` after which the other computer may have let this one in all the same, or may later: the
 * request is kept, to be asked again under its own id. After any other one nothing is left to continue.
 */
const UNSETTLED = new Set<unknown>(['timeout', 'unreachable', 'remote_failed', 'busy', undefined])

/** What Connect was pressed with. */
export interface SshChoice {
  routeId: string
  target: string
  host: string
  user: string
  selector?: string
  newLabel?: string
  /** The shell session 1 learned; this add's own when not given. */
  shell?: SshShell
}

/** Whether an unfinished add is for the same login and profile as this Connect. */
const sameAdd = (ssh: EngineSshJournal | undefined, choice: SshChoice): boolean =>
  !!ssh &&
  (ssh.routeId === choice.routeId || (ssh.host === choice.host && ssh.user === choice.user && ssh.target === choice.target)) &&
  (ssh.selector ?? '') === (choice.selector ?? '') &&
  (ssh.newLabel ?? '') === (choice.newLabel ?? '')

const routeOf = (choice: SshChoice, shell: SshShell) => ({
  routeId: choice.routeId,
  target: choice.target,
  host: choice.host,
  user: choice.user,
  shell: choice.shell ?? shell
})

/**
 * What a row this computer has with a device becomes once it adds that device over SSH: it gains the route, and that
 * this computer uses the device, whatever it had before.
 */
function joinedOverSsh(row: EnginePeerRow, ssh: EngineSshJournal): EnginePeerChange {
  const kept = { ssh, ...USED_AGAIN }
  // Added over SSH before: it is confirmed again by its first connection, unless the device added this one, which
  // makes a pairing both ways of the two.
  if (row.source === 'ssh')
    return directionOf(row) === 'in' ? { ...kept, source: null, state: 'connected', ways: null } : { ...kept, state: 'ssh_granted' }
  // A join that waits for its answer has nothing yet: this add made the pairing.
  if (row.state === 'consented')
    return { ...kept, state: 'connected', ways: 'out', oneWay: null, ticket: null, arrival: null, confirmed: null, link: null }
  return row.ways === 'in' ? { ...kept, ways: row.grant ? null : 'out' } : kept
}

/**
 * Add over SSH on A (1b §3.4): resolve, probe and trust the host key, list B's profiles, then Connect: the journal
 * row first (`ssh_requested`, `source: ssh`, a fresh `request_id`), then `prepare` on B, then B's pin and its SSH
 * route (`ssh_granted`), then the dial. A repeats `prepare` with the same id only while the row was never
 * connected and the request is younger than the maximum age.
 */
export class SshAdd {
  constructor(private readonly port: SshAddPort) {}

  private helper(): EngineHelper {
    const helper = this.port.helper()
    if (!helper?.ready()) throw new NetError('peer_offline', 'Turn networking on first.')
    return helper
  }

  private async ask(op: string, fields: Record<string, unknown>, host?: string, user?: string) {
    try {
      return await this.helper().request(op, fields, this.port.limits().deadlineMs)
    } catch (error) {
      throw sshError(error, host, user)
    }
  }

  async resolve(target: string): Promise<SshResolved> {
    const text = target.trim()
    if (!text || /\s/.test(text) || text.startsWith('-'))
      throw new NetError('bad_request', 'Use user@host or an SSH alias.', {
        details: { reason: 'bad_target' }
      })
    const answer = await this.ask('ssh.resolve', { target: text }, text)
    return {
      routeId: String(answer.route_id),
      user: String(answer.user ?? ''),
      hostname: String(answer.hostname ?? text),
      port: Number(answer.port ?? 22),
      pinned: answer.pinned === true
    }
  }

  async probe(routeId: string, host?: string): Promise<SshProbe> {
    const answer = await this.ask('ssh.probe', { route_id: routeId }, host)
    return {
      keyType: String(answer.key_type ?? ''),
      sha256: String(answer.sha256 ?? ''),
      inUserKnownHosts: answer.in_user_known_hosts === true
    }
  }

  async trust(routeId: string, sha256: string, host?: string): Promise<void> {
    await this.ask('ssh.trust', { route_id: routeId, sha256 }, host)
  }

  /** The last profiles list session 1 answered, by route: Connect reads it rather than signing in again (§3.4). */
  private readonly listed = new Map<string, SshProfiles>()

  /** What session 1 last answered for `routeId`, if it ran in this add. */
  listedProfiles(routeId: string): SshProfiles | undefined {
    return this.listed.get(routeId)
  }

  /** The shell an `ssh.run` of this add last answered for `routeId`. */
  private readonly shells = new Map<string, SshShell>()

  /** The shell this add learned for `routeId`, `sh` when no session ran yet. */
  shellFor(routeId: string): SshShell {
    return this.shells.get(routeId) ?? 'sh'
  }

  /** Session 1: B's profiles. */
  async profiles(routeId: string, host?: string, user?: string): Promise<SshProfiles> {
    const { reply, shell } = await this.run(routeId, { op: 'profiles' }, host, user)
    const list = Array.isArray(reply.profiles) ? reply.profiles : []
    const answer = this.readProfiles(reply, list, shell, host)
    this.listed.set(routeId, answer)
    return answer
  }

  private readProfiles(reply: Record<string, any>, list: unknown[], shell: SshShell, host?: string): SshProfiles {
    return {
      shell,
      computer: String(reply.computer ?? host ?? ''),
      os: String(reply.os ?? ''),
      startsAtLogin: reply.starts_at_login === true,
      profiles: list
        .filter(
          (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object'
        )
        .map((item: Record<string, unknown>) => ({
          selector: String(item.selector ?? ''),
          label: String(item.label ?? ''),
          networking: item.networking === true,
          ...(typeof item.identity === 'string' ? { identity: item.identity } : {})
        }))
        .filter((item: { selector: string }) => /^[a-z2-7]{26}$/.test(item.selector))
    }
  }

  private async run(
    routeId: string,
    request: Record<string, unknown>,
    host?: string,
    user?: string
  ): Promise<{ reply: Record<string, any>; shell: SshShell }> {
    const answer = await this.ask('ssh.run', { route_id: routeId, request }, host, user)
    const shell = shellOf(answer)
    this.shells.set(routeId, shell)
    const reply = answer.reply as Record<string, any> | undefined
    if (!reply || typeof reply !== 'object') {
      const reason = typeof answer.error === 'string' ? answer.error : 'remote_failed'
      throw refusal(reason, answer.reason, host, user)
    }
    if (typeof reply.error === 'string') throw refusal(reply.error, reply.message ?? reply.reason, host, user)
    return { reply, shell }
  }

  /**
   * Connect (§3.4 steps 3–5): the journal row is written before anything is sent, then `prepare` runs, then B is
   * pinned with its SSH route. Answers the row; the dial that confirms it follows. An add of the same profile that is
   * not finished is taken up again, with its own request: B then answers for what it did already.
   */
  async connect(choice: SshChoice): Promise<EnginePeerRow> {
    if (!choice.selector === !choice.newLabel)
      throw new NetError('bad_request', 'Pick a profile.', { details: { reason: 'bad_request' } })
    const blocked = this.port.peers.all().map((row) => row.localId).filter((node) => this.port.isBlocked?.(node))
    const open = this.port.peers.inState('ssh_requested').find((row) => sameAdd(row.ssh, choice))
    if (open) {
      const under = this.preparings.get(open.localId)
      if (under) return under
      const { routeId } = open.ssh!
      const row = this.port.peers.update(open.localId, { ssh: { ...open.ssh!, ...routeOf(choice, this.shellFor(choice.routeId)) } })!
      if (routeId !== choice.routeId) await this.forgetRoute(routeId)
      try {
        return await this.prepare(row, blocked)
      } catch (error) {
        // That request is over at B (removed there, or too old): this Connect asks anew.
        const reason = error instanceof NetError ? reasonOf(error) : undefined
        if (reason !== 'removed' && reason !== 'expired') throw error
      }
    }
    const requestId = randomBytes(16).toString('hex')
    // Until B answers, the row knows B only by this request.
    const row = this.port.peers.add({
      endpoint: `ssh:${requestId}`,
      fingerprint: '',
      grant: '',
      name: choice.host,
      state: 'ssh_requested',
      source: 'ssh',
      receipt: requestId,
      ssh: {
        requestId,
        issuedAt: Math.floor(this.port.now()),
        ...(choice.selector ? { selector: choice.selector } : { newLabel: choice.newLabel }),
        ...routeOf(choice, this.shellFor(choice.routeId))
      },
      pairedAt: Date.now()
    })
    this.port.changed()
    return this.prepare(row, blocked)
  }

  /** The requests being asked now, by row. */
  private readonly preparings = new Map<EnginePeerRow['localId'], Promise<EnginePeerRow>>()
  /** Unfinished adds, each ended when its request is too old to be asked again. */
  private readonly expiries = new Map<EnginePeerRow['localId'], ReturnType<typeof setTimeout>>()

  /** Whether `node`'s request is being asked now. */
  preparing(node: EnginePeerRow['localId']): boolean {
    return this.preparings.has(node)
  }

  /**
   * Session 2 and what follows it, for a row in `ssh_requested` (Connect, or a repeat): one at a time per row.
   * `blocked`: the devices that were blocked as the owner pressed Connect. Only those blocks end with it: one set while
   * the add ran, or before it is asked again, stays.
   */
  prepare(row: EnginePeerRow, blocked: ReadonlyArray<EnginePeerRow['localId']> = []): Promise<EnginePeerRow> {
    const under = this.preparings.get(row.localId)
    if (under) return under
    const run = this.prepareOnce(row, blocked)
      .catch((error: unknown) => {
        this.unprepared(row.localId, error instanceof NetError ? reasonOf(error) : undefined)
        throw error
      })
      .finally(() => {
        this.preparings.delete(row.localId)
        if (!this.disposed) this.port.changed()
      })
    this.preparings.set(row.localId, run)
    return run
  }

  /** A request that did not go through: gone when nothing can continue it, else kept until it is too old. */
  private unprepared(node: EnginePeerRow['localId'], reason: unknown): void {
    if (this.disposed) return
    const row = this.port.peers.get(node)
    if (row?.state !== 'ssh_requested') return
    if (!UNSETTLED.has(reason)) return this.port.peers.prune(node)
    clearTimeout(this.expiries.get(node))
    const left = (row.ssh?.issuedAt ?? 0) + this.port.limits().maxAgeSecs - this.port.now()
    const timer = setTimeout(
      () => {
        this.expiries.delete(node)
        if (this.disposed || this.port.peers.get(node)?.state !== 'ssh_requested') return
        this.port.peers.prune(node)
        this.port.changed()
      },
      Math.max(0, left) * 1000 + 50
    )
    timer.unref?.()
    this.expiries.set(node, timer)
  }

  /**
   * The login of an add that came to nothing goes. The helper has a device's own route, and drops it itself once the
   * device is gone and knows it.
   */
  async forgetRoute(routeId: string | undefined): Promise<void> {
    if (!routeId || this.port.peers.all().some((row) => row.ssh?.routeId === routeId && row.state !== 'removed')) return
    if (await this.port.routeNeeded?.(routeId)) return
    await this.port.helper()?.request('ssh.forget', { route_id: routeId }).catch(() => undefined)
  }

  /** A computer removed a moment ago may still be ending the old pairing: it is asked again, under the same request. */
  private async whenFree<T>(node: EnginePeerRow['localId'], ask: () => Promise<T>): Promise<T> {
    for (let left = BUSY_TRIES; ; ) {
      try {
        return await ask()
      } catch (error) {
        const busy = error instanceof NetError && reasonOf(error) === 'busy'
        if (!busy || !(left -= 1) || this.disposed) throw error
        await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS))
        if (this.disposed || this.port.peers.get(node)?.state !== 'ssh_requested') throw error
      }
    }
  }

  private async prepareOnce(row: EnginePeerRow, blocked: ReadonlyArray<EnginePeerRow['localId']>): Promise<EnginePeerRow> {
    const ssh = row.ssh
    if (!ssh?.routeId) throw new NetError('bad_request', 'Not an SSH add.', { details: { reason: 'bad_request' } })
    if (ssh.everConnected || ssh.removed)
      throw new NetError('bad_request', sshErrorText('removed', ssh.host), {
        details: { reason: 'removed' }
      })
    if (ssh.issuedAt !== undefined && this.port.now() - ssh.issuedAt > this.port.limits().maxAgeSecs)
      throw new NetError('bad_request', 'That request is too old. Add it again.', {
        details: { reason: 'expired' }
      })
    const { reply, shell } = await this.whenFree(row.localId, () => this.run(
      ssh.routeId!,
      {
        op: 'prepare',
        request_id: ssh.requestId,
        issued_at: ssh.issuedAt,
        ...(ssh.selector ? { selector: ssh.selector } : { new_label: ssh.newLabel }),
        joiner: this.port.identity(),
        joiner_name: this.port.name()
      },
      ssh.host,
      ssh.user
    ))
    const identity = typeof reply.identity === 'string' ? reply.identity : ''
    if (!/^[0-9a-f]{2,}$/i.test(identity)) throw refusal('remote_failed', 'It named no computer.', ssh.host)
    const name = typeof reply.name === 'string' && reply.name ? reply.name : (ssh.host ?? row.name)
    const selector = typeof reply.selector === 'string' ? reply.selector : ssh.selector
    const journal: EngineSshJournal = {
      ...ssh,
      ...(selector ? { selector } : {}),
      shell,
      startsAtLogin: reply.starts_at_login === true
    }
    // A removal of that computer here takes the same lock: neither undoes the other.
    await this.port.settled?.(identity)
    const work = () => this.record(row, identity, name, journal, blocked)
    return this.port.exclusive ? this.port.exclusive(identity, work) : work()
  }

  /**
   * Step 5: B is paired and gets its SSH route in one write, once it answered there, then its row. A computer that has a
   * row here already keeps that one, which gains the route and this direction: one row per computer.
   */
  private async record(
    row: EnginePeerRow,
    identity: string,
    name: string,
    journal: EngineSshJournal,
    blocked: ReadonlyArray<EnginePeerRow['localId']>
  ): Promise<EnginePeerRow> {
    const { peers } = this.port
    // The owner removed this row here while B answered: nothing is recorded over the removal.
    const removedHere = () =>
      new NetError('bad_request', 'Removed on this computer.', {
        details: { reason: 'removed_here' }
      })
    if (peers.get(row.localId)?.state !== 'ssh_requested') throw removedHere()
    if (peers.inState('removing').some((other) => other.endpoint === identity))
      throw new NetError('conflict', 'It is still being removed. Try again.', { details: { reason: 'busy' } })
    const helper = this.helper()
    let known: EnginePeerRow | undefined
    do {
      known = peers.byEndpoint(identity)
      const ssh = { route_id: journal.routeId!, selector: journal.selector ?? '', shell: journal.shell ?? 'sh' }
      // One the Mousse ID links stays that: it only gets the route.
      if (known?.computerBinding) await this.port.addRoute(known.localId, ssh)
      else await this.reached(row.localId, () => helper.request('peer.add', { identity, name: known?.name ?? name, ssh, receipt: journal.requestId }, this.port.limits().deadlineMs), journal)
      if (peers.get(row.localId)?.state !== 'ssh_requested') {
        // Removed meanwhile: the pairing goes again, unless another live row still uses it.
        if (!peers.byEndpoint(identity)) await helper.request('peer.unpair', { identity }).catch(() => undefined)
        throw removedHere()
      }
      // It was paired another way, or removed, while the helper answered: this is an add to that pairing, or a new one.
    } while (peers.byEndpoint(identity)?.localId !== known?.localId)
    const now = known && peers.serving(known.localId)
    const saved = now
      ? peers.absorb([row.localId], now.localId, joinedOverSsh(now, journal))!
      : this.recordNew(row, identity, name, journal)
    if (blocked.includes(saved.localId) || !this.port.isBlocked?.(saved.localId)) this.port.unblock?.(saved.localId)
    this.port.changed()
    helper.claim(identity)
    if (saved.state === 'ssh_granted') this.dialUntilConnected(saved.localId, identity)
    else this.port.joined?.(saved)
    return saved
  }

  /**
   * The first sign-in as a paired computer. B may still be taking up the pairing it just made: it is asked again for a
   * moment while it refuses this one.
   */
  private async reached<T>(node: EnginePeerRow['localId'], ask: () => Promise<T>, ssh: EngineSshJournal): Promise<T> {
    for (let left = BUSY_TRIES; ; ) {
      try {
        return await ask()
      } catch (error) {
        const code = helperCode(error)
        const early = code === 'not_authorized' || code === 'busy' || (code === 'unreachable' && helperWhy(error) === 'not_authorized')
        if (!early || !(left -= 1) || this.disposed || this.port.peers.get(node)?.state !== 'ssh_requested') throw sshError(error, ssh.host, ssh.user)
        await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS))
      }
    }
  }

  /** The row of a computer with none here: the request's own, or, when that computer ended the last pairing, that one's. */
  private recordNew(row: EnginePeerRow, identity: string, name: string, journal: EngineSshJournal): EnginePeerRow {
    const { peers } = this.port
    if (!peers.endedRow(identity))
      return peers.advance(row.localId, ['ssh_requested'], { endpoint: identity, name, state: 'ssh_granted', ssh: journal })!
    const { localId, ownEnrollment: _own, ...asked } = row
    const back = peers.add({ ...asked, endpoint: identity, name, state: 'ssh_granted', ssh: journal })
    peers.prune(localId)
    return back
  }

  /** Retries of first dials waiting now; `dispose` clears them. */
  private readonly retries = new Set<ReturnType<typeof setTimeout>>()
  private disposed = false

  /** Networking stopped: no retry runs after it (its store is closed). */
  dispose(): void {
    this.disposed = true
    for (const timer of [...this.retries, ...this.expiries.values()]) clearTimeout(timer)
    this.retries.clear()
    this.expiries.clear()
  }

  /**
   * A's first dial to B. One that fails (B's helper may not take the new grant yet, as right after B removed an
   * earlier pairing) is tried again every `pairingRetryMs` while the row waits for it and networking runs. A
   * refusal only the owner can clear (`auth_denied`, `host_key_changed`, `host_key_unknown`) parks it instead: the
   * row shows it and it is never retried on its own (§1.4; repeated denied logins trip fail2ban).
   */
  private dialUntilConnected(node: EnginePeerRow['localId'], identity: string): void {
    const waiting = (): EnginePeerRow | undefined => {
      if (this.disposed) return undefined
      try {
        const row = this.port.peers.get(node)
        return row?.state === 'ssh_granted' ? row : undefined
      } catch {
        // Networking stopped and its store closed.
        return undefined
      }
    }
    const attempt = (): void => {
      const helper = this.port.helper()
      if (!helper || !waiting()) return
      void helper.dial(identity).catch((error) => {
        if (!waiting()) return
        const why = helperWhy(error) ?? (error instanceof NetError ? reasonOf(error) : undefined)
        // Its row says so: the helper lists the login as refused.
        if (isSshParked(why)) return
        const timer = setTimeout(() => {
          this.retries.delete(timer)
          attempt()
        }, engineLimits().pairingRetryMs)
        timer.unref?.()
        this.retries.add(timer)
      })
    }
    attempt()
  }

  /** A's first live connection to B: the row is connected, and `prepare` is never repeated. */
  connected(row: EnginePeerRow): void {
    if (row.source !== 'ssh' || row.state !== 'ssh_granted') return
    this.port.peers.update(row.localId, {
      state: 'connected',
      ssh: { ...row.ssh!, everConnected: true }
    })
    this.port.changed()
  }
}

/** The §3.5 reason a NetError carries. */
const reasonOf = (error: NetError): unknown =>
  (error.details as { reason?: unknown } | undefined)?.reason
