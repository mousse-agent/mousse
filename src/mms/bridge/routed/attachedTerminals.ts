import { isUnreachedCode } from '../../../shared/bridge/computerErrors'
import { ROUTED_PTY_INPUT_MAX_CHARS, ROUTED_PTY_PASTE_MAX_BYTES } from '../../../shared/bridge/routed'
import { NetError, type NodeId, type StreamDescriptor } from '../../../shared/net'
import { qualifyId } from '../../../shared/threadRef'
import { PROJECT_SHELL_AGENT_ID } from '../../../shared/types'
import { terminalOwnerBot } from '../../../shared/bots/personal/terminal'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { BridgeHub } from '../hub'
import type { ThreadDisplayUpdate } from '../remote/ThreadDisplayProjection'
import type { RoutedClient } from './RoutedClient'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** The entity a terminal's stream is read as: the subject its records carry (`mousse:pty:<id>`). */
export const terminalEntity = (ptyId: string): string => `mousse:pty:${ptyId}`

const RETRIES = 3

/** What a terminal of another computer needs from the daemon around it. */
export interface AttachedTerminalsOptions {
  services: MmsProfileServices
  hub: BridgeHub
  client: RoutedClient
  /** Waits before a stream is attached again (default 1 s, times the attempt). */
  retryMs?: number
}

interface Terminal {
  node: NodeId
  /** Its owner there: the thread's id on its own computer, or a bot's owner key (`botTerminalOwner`). */
  threadId: string
  /** The bot, for a bot's terminal: its calls and stream name the bot instead of a thread. */
  botId?: string
  /** The thread as windows here name it; none for a bot's terminal, which is no thread's. */
  qualified?: string
  ptyId: string
  agentId: string
  handle?: { close(): void; descriptor: StreamDescriptor }
  attaching?: Promise<void>
  /** The newest chunk of output handed to the windows: one at or before it is not delivered again. */
  last: number
  /** The pieces of a large chunk that came so far. */
  pieces: string[]
  /** While what is missing is fetched, what the terminal says is kept, and delivered in order after it. */
  filling: boolean
  held: Array<() => void>
  /** It said its end: what is still missing can no longer be fetched. */
  over: boolean
  exited: boolean
  dropped: boolean
  /**
   * No window shows it any more (`detach`): its stream is closed, but where its output and input numbers are is kept,
   * so a window that reads it again gets only what it missed and types on under the next number.
   */
  detached: boolean
  retries: number
  /** The newest input number taken for this terminal. Every call takes the next, so numbers never repeat and never go back. */
  seq: number
  /**
   * Whether this computer knows its numbers are the ones the owner counts: the terminal was opened here, or the owner
   * said where it is (`lastSeq`), or a number was accepted. Until then a "resend" answer means the numbers are stale.
   */
  verified: boolean
}

/**
 * The terminals this computer opened on others (or looked up there). Each is a stream only this computer
 * reads, which carries the terminal's output one record per chunk, in order. What it says is turned into
 * the events a local terminal would have given a window (`pty.data`, `pty.exit`), with the thread named
 * as windows here name it.
 *
 * - **Output.** A chunk keeps the terminal's own sequence number, by which a window leaves out what it has.
 *   One that was already delivered is not delivered again (a stream that is read again repeats what it had), and
 *   a large one that came in pieces is delivered whole. Whenever a chunk before the newest is missing (it was printed
 *   before the stream was read, or while this computer was away), it is fetched with `pty.outputSince` and delivered
 *   first, in order; if the owner no longer holds all of it, windows get its scrollback to show instead (`replay`).
 * - **Input.** Numbered calls. Each takes the next number of its terminal the moment the window makes it, and is
 *   sent without waiting for the one before: the numbers are the order, and the owner puts calls back in
 *   order. A lost reply is answered by sending the same number again, which the owner does not apply twice.
 *   The count is the owner's own: it starts at 0 for a terminal opened here, and at what the owner says
 *   (`lastSeq`) for one found later, so it never depends on a clock; an owner that says a number was already
 *   taken before any was accepted gets the call again under the next number. A paste too large for the owner's
 *   budget is refused whole, before any of it is sent.
 * - **End.** A terminal that ends, is stopped here, or is ended by the owner (its switch went off, the
 *   device was blocked) is told to the windows as `pty.exit`, and its stream is let go of.
 */
export class AttachedTerminals {
  private readonly terminals = new Map<string, Terminal>()
  /** Streams being closed on the owner: one for the same terminal is not opened until it is done, or the close would catch it. */
  private readonly closing = new Map<string, Promise<void>>()
  /**
   * How many times each terminal was detached, read or not when it was: a reply asked for before the newest detach does
   * not start reading it again. One small number per terminal a window let go of.
   */
  private readonly fences = new Map<string, number>()
  private closed = false

  constructor(private readonly options: AttachedTerminalsOptions) {}

  private key(node: NodeId, ptyId: string): string {
    return `${node}|${ptyId}`
  }

  /** Terminals that are attached or being, for tests and the device screens. */
  state(): Array<{ node: NodeId; ptyId: string; attached: boolean; exited: boolean; detached: boolean }> {
    return [...this.terminals.values()].map((term) => ({
      node: term.node,
      ptyId: term.ptyId,
      attached: !!term.handle,
      exited: term.exited,
      detached: term.detached
    }))
  }

  /** The terminal's detach count now, for a call whose reply may start reading it (`ensure`'s `fence`). */
  fence(node: NodeId, ptyId: string): number {
    return this.fences.get(this.key(node, ptyId)) ?? 0
  }

  /**
   * Starts reading a terminal's output, unless it already is. Never waits for the stream: the caller has what
   * it asked for, and the output follows. A stream that cannot be attached is looked into, and the terminal is
   * reported as ended if it is. With `fence` (`fence()` taken before the call that led here), a terminal detached
   * since is left alone: the reply is about a tab that has closed.
   */
  ensure(
    node: NodeId,
    threadId: string,
    ptyId: string,
    agentId?: string,
    lastSeq?: number,
    created = false,
    fence?: number
  ): void {
    if (this.closed) return
    const key = this.key(node, ptyId)
    let term = this.terminals.get(key)
    if (fence !== undefined && fence !== (this.fences.get(key) ?? 0)) return
    if (term?.detached) term.detached = false
    if (!term) {
      const botId = terminalOwnerBot(threadId)
      term = {
        node,
        threadId,
        ...(botId !== undefined ? { botId } : { qualified: qualifyId(node, threadId) }),
        ptyId,
        agentId: agentId ?? PROJECT_SHELL_AGENT_ID,
        last: 0,
        pieces: [],
        filling: false,
        held: [],
        over: false,
        exited: false,
        dropped: false,
        detached: false,
        retries: 0,
        // A terminal this computer just opened counts from 0; one found alive counts from where the owner is.
        seq: lastSeq ?? 0,
        verified: lastSeq !== undefined || created === true
      }
      this.terminals.set(key, term)
    } else if (agentId && term.agentId === PROJECT_SHELL_AGENT_ID) term.agentId = agentId
    if (term.exited || term.handle || term.attaching) return
    void this.attach(term).catch(() => this.reconcile(term!))
  }

  /**
   * No window shows the terminal any more, though it keeps running there: its stream is closed and nothing is read
   * until a window asks about it again (`ensure`). What was delivered and the input numbers stay, so reading it again
   * repeats nothing and no input number is used twice.
   */
  detach(node: NodeId, ptyId: string): void {
    const key = this.key(node, ptyId)
    this.fences.set(key, (this.fences.get(key) ?? 0) + 1)
    const term = this.terminals.get(key)
    if (!term || term.exited) return
    term.detached = true
    const held = term.handle
    term.handle = undefined
    if (!held) return
    held.close()
    this.tellOwnerClosed(term)
  }

  /** The window stopped the terminal (or found it gone): nothing reads it any more. */
  forget(node: NodeId, ptyId: string): void {
    const term = this.terminals.get(this.key(node, ptyId))
    if (term) this.drop(term)
  }

  /** A session with `node` opened: the terminals read there that lost their stream are looked at again. */
  nodeOnline(node: NodeId): void {
    for (const term of this.terminals.values())
      if (term.node === node && !term.handle && !term.attaching && !term.exited && !term.detached) void this.reconcile(term)
  }

  close(): void {
    this.closed = true
    for (const term of [...this.terminals.values()]) this.drop(term, false)
  }

  // ------------------------------------------------------------------ the stream

  private attach(term: Terminal): Promise<void> {
    if (term.handle) return Promise.resolve()
    if (term.attaching) return term.attaching
    const { hub, client } = this.options
    term.attaching = (async () => {
      await this.closing.get(this.key(term.node, term.ptyId))
      const handle = await hub.attach(
        { nodeId: term.node, entityId: terminalEntity(term.ptyId) },
        (update) => this.onUpdate(term, update),
        // The stream ended (the link, or the owner stopped serving it): find out whether the terminal did.
        () => {
          term.handle = undefined
          void this.reconcile(term)
        },
        {
          room: 'terminal',
          open: async () => {
            const opened = await client.openStream(term.node, { kind: 'terminal', ...ownerOf(term), ptyId: term.ptyId })
            return { descriptor: opened.descriptor as StreamDescriptor, head: opened.head }
          }
        }
      )
      // Detached meanwhile and not asked for again: the stream it opened is closed. One asked for again keeps it, so no
      // close from here reaches the owner after the stream the new reader uses was opened.
      if (this.closed || term.dropped || term.exited || term.detached) {
        handle.close()
        this.tellOwnerClosed(term)
        return
      }
      term.handle = handle
      term.retries = 0
    })().finally(() => {
      term.attaching = undefined
    })
    return term.attaching
  }

  private tellOwnerClosed(term: Terminal): void {
    if (this.closed) return
    const key = this.key(term.node, term.ptyId)
    const closing: Promise<void> = this.options.client
      .closeStream(term.node, { kind: 'terminal', ...ownerOf(term), ptyId: term.ptyId })
      .catch(() => undefined)
      .finally(() => {
        if (this.closing.get(key) === closing) this.closing.delete(key)
      })
    this.closing.set(key, closing)
  }

  private drop(term: Terminal, tell = true): void {
    term.dropped = true
    const held = term.handle
    held?.close()
    term.handle = undefined
    this.terminals.delete(this.key(term.node, term.ptyId))
    if (held && tell) this.tellOwnerClosed(term)
  }

  /**
   * The stream of a terminal went away: ask the owner whether the terminal is still there and still ours to read.
   * A computer that cannot be reached is waited for (`nodeOnline` comes back here); a terminal that is gone, or
   * that this device may no longer have (its switch went off, it was blocked), is reported ended.
   */
  private async reconcile(term: Terminal): Promise<void> {
    if (this.closed || term.dropped || term.exited || term.detached || term.attaching) return
    let alive = false
    try {
      const read = await this.options.client.call(term.node, term.botId !== undefined ? 'pty.bot.isAlive' : 'pty.isAlive', {
        ...ownerOf(term),
        ptyId: term.ptyId
      })
      alive = isRecord(read) && read.alive === true
    } catch (error) {
      if (
        error instanceof DomainRpcError &&
        (isUnreachedCode(error.code) || ['deadline_exceeded', 'rate_limited', 'cancelled'].includes(error.code))
      )
        return
      if (error instanceof NetError && ['peer_offline', 'route_unreachable'].includes(error.code)) return
      // Refused (the switch is off, the device is blocked, the terminal is not there): it is over for this device.
      this.ended(term, null, 'terminated')
      return
    }
    if (!alive) return this.ended(term, null, 'terminated')
    if (term.retries >= RETRIES) return
    term.retries += 1
    const timer = setTimeout(
      () => {
        if (this.closed || term.dropped || term.exited || term.detached || term.handle || term.attaching) return
        void this.attach(term).catch(() => this.reconcile(term))
      },
      (this.options.retryMs ?? 1000) * term.retries
    )
    timer.unref?.()
  }

  // ------------------------------------------------------------------ output

  private onUpdate(term: Terminal, update: ThreadDisplayUpdate): void {
    if (update.kind === 'snapshot') return this.onSnapshot(term, update.value)
    if (update.type === 'pty.data') return this.onData(term, update.data)
    const exit = update.data
    if (update.type !== 'pty.exit' || !isRecord(exit)) return
    term.over = true
    this.emit(term, () =>
      this.ended(
        term,
        typeof exit.exitCode === 'number' ? exit.exitCode : null,
        typeof exit.signal === 'string' ? exit.signal : null
      )
    )
  }

  private onSnapshot(term: Terminal, value: unknown): void {
    if (!isRecord(value)) return
    const sequence = typeof value.sequence === 'number' ? value.sequence : 0
    // It printed before this was attached, or while this computer was away: that output comes first.
    this.emit(term, () => { if (sequence > term.last) void this.fill(term) })
    if (value.alive !== false) return
    term.over = true
    this.emit(term, () => this.ended(term, null, null))
  }

  /** Runs `work` now, or, while something earlier is still to be delivered, after it. */
  private emit(term: Terminal, work: () => void): void {
    if (term.filling) term.held.push(work)
    else work()
  }

  private onData(term: Terminal, value: unknown): void {
    if (!isRecord(value) || typeof value.data !== 'string' || typeof value.sequence !== 'number') return
    const sequence = value.sequence
    const part = typeof value.part === 'number' ? value.part : 0
    if (part === 0) term.pieces = []
    if (part !== term.pieces.length) return
    term.pieces.push(value.data)
    if (typeof value.parts === 'number' && term.pieces.length < value.parts) return
    const data = term.pieces.splice(0).join('')
    this.emit(term, () => {
      // Already delivered: a repeat after the stream was read again, or output the missing-output fetch brought.
      if (sequence <= term.last) return
      if (sequence > term.last + 1 && !term.over) return void this.fill(term)
      term.last = sequence
      this.push(term, 'pty.data', { data, sequence })
    })
  }

  /** Fetches what the terminal printed after the newest delivered chunk, and delivers it before anything that came since. */
  private async fill(term: Terminal): Promise<void> {
    term.filling = true
    const got = await this.options.client
      .call(term.node, term.botId !== undefined ? 'pty.bot.outputSince' : 'pty.outputSince', { ...ownerOf(term), ptyId: term.ptyId, afterSequence: term.last })
      .catch(() => undefined)
    if (term.dropped) return
    if (isRecord(got) && typeof got.sequence === 'number' && got.sequence > term.last) {
      if (got.gap === true && typeof got.scrollback === 'string')
        // The owner no longer holds all of it: windows clear the terminal and show what it does hold.
        this.push(term, 'pty.data', { data: got.scrollback, sequence: got.sequence, replay: true })
      else
        for (const chunk of Array.isArray(got.chunks) ? got.chunks : [])
          if (isRecord(chunk) && typeof chunk.data === 'string' && typeof chunk.sequence === 'number')
            this.push(term, 'pty.data', { data: chunk.data, sequence: chunk.sequence })
      term.last = got.sequence
    } else if (!term.over) {
      // It could not be read. After a while the newest of what waits asks again, for all of it; with nothing waiting,
      // the terminal's next output or the next snapshot does.
      await new Promise((resolve) => { setTimeout(resolve, this.options.retryMs ?? 1000).unref?.() })
      if (term.dropped) return
      if (!term.over) term.held.splice(0, term.held.length - 1)
    }
    term.filling = false
    while (!term.filling && term.held.length) term.held.shift()!()
  }

  private push(term: Terminal, type: 'pty.data' | 'pty.exit', data: Json): void {
    // A bot's terminal names no thread: windows find it by its id alone.
    const thread = term.qualified !== undefined ? { threadId: term.qualified } : {}
    this.options.services.events.emit({
      channel: 'protocol:event',
      data: {
        type,
        data: { ...data, ptyId: term.ptyId, agentId: term.agentId, ...thread },
        ...thread
      }
    })
  }

  /** The terminal is over. Windows are told once, after everything it printed, and nothing reads it any more. */
  private ended(term: Terminal, exitCode: number | null, signal: string | null): void {
    if (term.exited) return
    term.exited = true
    term.over = true
    term.filling = false
    // Whatever was still waiting to be delivered comes before the end.
    for (const run of term.held.splice(0)) run()
    this.push(term, 'pty.exit', { exitCode, signal })
    this.drop(term)
  }

  // ------------------------------------------------------------------ input

  /**
   * Types into, or resizes, a terminal on `node`. The calls of one terminal go one at a time, in order, each
   * with its own number, and a long paste is cut into calls of at most `ROUTED_PTY_INPUT_MAX_CHARS`.
   */
  input(
    node: NodeId,
    threadId: string,
    ptyId: string,
    method: 'pty.write' | 'pty.resize',
    params: Json,
    options: { signal?: AbortSignal } = {}
  ): Promise<unknown> {
    if (
      method === 'pty.write' &&
      typeof params.data === 'string' &&
      Buffer.byteLength(params.data) > ROUTED_PTY_PASTE_MAX_BYTES
    )
      return Promise.reject(
        new DomainRpcError(
          'paste_too_large',
          `That is too much to paste into a terminal at once (the limit is ${ROUTED_PTY_PASTE_MAX_BYTES / 1024} KiB). Nothing was sent.`,
          { limit: ROUTED_PTY_PASTE_MAX_BYTES }
        )
      )
    this.ensure(node, threadId, ptyId)
    const term = this.terminals.get(this.key(node, ptyId))
    // Not tracked (the daemon is shutting down): nothing to number.
    if (!term) return Promise.reject(new DomainRpcError('cancelled', 'Mousse is shutting down.'))
    const pieces =
      method === 'pty.write' && typeof params.data === 'string'
        ? split(params.data, ROUTED_PTY_INPUT_MAX_CHARS)
        : [undefined]
    // The numbers are taken here, in the order the window made the calls, and the calls go out together.
    const sends = pieces.map((piece) =>
      this.sendNumbered(
        term,
        node,
        method,
        { ...params, ...(piece === undefined ? {} : { data: piece }) },
        ++term.seq,
        options.signal
      )
    )
    return Promise.allSettled(sends).then((settled) => {
      const failed = settled.find((one): one is PromiseRejectedResult => one.status === 'rejected')
      if (failed) throw failed.reason
      return (settled.at(-1) as PromiseFulfilledResult<unknown>).value
    })
  }

  /**
   * One numbered call. An answer of "already taken" for a number this computer never had accepted means its count
   * is behind the owner's (a restart that forgot it): the owner's `lastSeq` becomes the new floor and the call is
   * sent again under the next number. Once a number has been accepted, that answer is only a resend of a call
   * whose reply was lost, and the call is done.
   */
  private async sendNumbered(
    term: Terminal,
    node: NodeId,
    method: string,
    params: Json,
    seq: number,
    signal?: AbortSignal
  ): Promise<unknown> {
    let number = seq
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const reply = await this.call(node, method, { ...params, seq: number }, signal)
      if (!isRecord(reply) || reply.duplicate !== true) {
        term.verified = true
        return reply
      }
      if (term.verified || typeof reply.lastSeq !== 'number') return reply
      term.seq = Math.max(term.seq, reply.lastSeq)
      number = ++term.seq
    }
    throw new DomainRpcError('terminal_out_of_step', 'This computer and the terminal could not agree on the order of input. Nothing was typed.')
  }

  private call(node: NodeId, method: string, params: Json, signal?: AbortSignal): Promise<unknown> {
    return this.options.client.call(node, method, params, signal ? { signal } : {})
  }
}

/** What a terminal's calls and stream name it by there: its thread, or its bot. */
function ownerOf(term: Terminal): { threadId: string } | { botId: string } {
  return term.botId !== undefined ? { botId: term.botId } : { threadId: term.threadId }
}

/** Cuts text into pieces of at most `size` characters, never between the two halves of one character. */
function split(text: string, size: number): string[] {
  if (text.length <= size) return [text]
  const pieces: string[] = []
  for (let at = 0; at < text.length; ) {
    let end = Math.min(text.length, at + size)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1
    pieces.push(text.slice(at, end))
    at = end
  }
  return pieces
}
