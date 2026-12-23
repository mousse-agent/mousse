import { ROUTED_PTY_INPUT_MAX_CHARS, ROUTED_PTY_PASTE_MAX_BYTES } from '../../../shared/bridge/routed'
import type { LiveBatch } from '../../../shared/bridge/live'
import type { LiveReader } from '../../../shared/bridge/liveReader'
import { NetError, type NodeId } from '../../../shared/net'
import { qualifyId } from '../../../shared/threadRef'
import { PROJECT_SHELL_AGENT_ID } from '../../../shared/types'
import { terminalOwnerBot } from '../../../shared/bots/personal/terminal'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { isOwnersNo } from './computerErrors'
import type { RoutedClient } from './RoutedClient'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** What a terminal of another computer needs from the daemon around it. */
export interface AttachedTerminalsOptions {
  services: Pick<MmsProfileServices, 'events'>
  client: Pick<RoutedClient, 'call' | 'follow'>
}

/** Output as windows take it: up to and with the chunk the terminal gave the number `sequence`. */
interface Output {
  data: string
  sequence: number
  /** `data` is several chunks: the length of each. A window that has the first ones takes the rest. */
  pieces?: number[]
  /** It is what the terminal still holds, shown instead of what is on screen. */
  replay?: true
}

interface Terminal {
  node: NodeId
  /** Its owner there: the thread's id on its own computer, or a bot's owner key (`botTerminalOwner`). */
  threadId: string
  /** The bot, for a bot's terminal: its calls and view name the bot instead of a thread. */
  botId?: string
  /** The thread as windows here name it; none for a bot's terminal, which is no thread's. */
  qualified?: string
  ptyId: string
  agentId: string
  /** Its output as this computer follows it; none once a window let go of it (`detach`), until one asks about it again. */
  reader?: LiveReader
  /** The newest output handed to the windows: anything at or before it is not delivered again. */
  last: number
  /**
   * Whether the terminal is used on this computer, and the size it has, as its owner said last; not set until it was
   * read once.
   */
  use?: { here: unknown; size: unknown }
  exited: boolean
  /** The newest input number taken for this terminal. Every call takes the next, so numbers never repeat and never go back. */
  seq: number
  /**
   * Whether this computer knows its numbers are the ones the owner counts: the terminal was opened here, or the owner
   * said where it is (`lastSeq`), or a number was accepted. Until then a "resend" answer means the numbers are stale.
   */
  verified: boolean
}

/**
 * The terminals this computer opened on others (or looked up there). Each is followed as a live view
 * (`docs/plans/live-views.md`), and what it says is turned into the events a local terminal would have given a window
 * (`pty.data`, `pty.exit`, `pty.used`), with the thread named as windows here name it.
 *
 * - **Output.** A chunk keeps the terminal's own sequence number, by which a window leaves out what it has, and one that
 *   was already delivered is not delivered again. Chunks that came together go to the windows as one event: with one
 *   each, a long absence would fill the queue to a window, which is then disconnected and misses most of them. The
 *   whole terminal comes first, and again when this computer was away too long to be told what it missed: windows get
 *   the chunks after the last one they were given, or, when the owner no longer holds all of those, its scrollback to
 *   show instead (`replay`).
 * - **Input.** Numbered calls. Each takes the next number of its terminal the moment the window makes it, and is
 *   sent without waiting for the one before: the numbers are the order, and the owner puts calls back in
 *   order. A lost reply is answered by sending the same number again, which the owner does not apply twice.
 *   The count is the owner's own: it starts at 0 for a terminal opened here, and at what the owner says
 *   (`lastSeq`) for one found later, so it never depends on a clock; an owner that says a number was already
 *   taken before any was accepted gets the call again under the next number. A paste too large for the owner's
 *   budget is refused whole, before any of it is sent.
 * - **End.** A terminal that ends, is stopped here, or is ended by the owner (its switch went off, the
 *   device was blocked) is told to the windows as `pty.exit`, and followed no longer.
 */
export class AttachedTerminals {
  private readonly terminals = new Map<string, Terminal>()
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

  /** The terminals known here, for the tests. */
  state(): Array<{ node: NodeId; ptyId: string; attached: boolean; detached: boolean }> {
    return [...this.terminals.values()].map((term) => ({
      node: term.node,
      ptyId: term.ptyId,
      attached: term.reader?.state === 'live',
      detached: !term.reader
    }))
  }

  /** The terminal's detach count now, for a call whose reply may start reading it (`ensure`'s `fence`). */
  fence(node: NodeId, ptyId: string): number {
    return this.fences.get(this.key(node, ptyId)) ?? 0
  }

  /**
   * Follows a terminal's output, unless it already is followed: the caller has what it asked for, and the output
   * comes after. With `fence` (`fence()` taken before the call that led here), a terminal detached since is left
   * alone: the reply is about a tab that has closed.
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
    if (!term) {
      const botId = terminalOwnerBot(threadId)
      term = {
        node,
        threadId,
        ...(botId !== undefined ? { botId } : { qualified: qualifyId(node, threadId) }),
        ptyId,
        agentId: agentId ?? PROJECT_SHELL_AGENT_ID,
        last: 0,
        exited: false,
        // A terminal this computer just opened counts from 0; one found alive counts from where the owner is.
        seq: lastSeq ?? 0,
        verified: lastSeq !== undefined || created === true
      }
      this.terminals.set(key, term)
    } else if (agentId && term.agentId === PROJECT_SHELL_AGENT_ID) term.agentId = agentId
    if (!term.reader && !term.exited) this.follow(term)
  }

  /**
   * No window shows the terminal any more, though it keeps running there: nothing is read until a window asks about it
   * again (`ensure`). Where its output and its input numbers are is kept, so a window that reads it again gets nothing
   * twice and types on under the next number.
   */
  detach(node: NodeId, ptyId: string): void {
    const key = this.key(node, ptyId)
    this.fences.set(key, (this.fences.get(key) ?? 0) + 1)
    const term = this.terminals.get(key)
    if (!term) return
    term.reader?.close()
    term.reader = undefined
  }

  /** The window stopped the terminal (or found it gone): nothing reads it any more. */
  forget(node: NodeId, ptyId: string): void {
    const term = this.terminals.get(this.key(node, ptyId))
    if (term) this.drop(term)
  }

  close(): void {
    this.closed = true
    for (const term of [...this.terminals.values()]) this.drop(term)
  }

  private drop(term: Terminal): void {
    term.reader?.close()
    term.reader = undefined
    this.terminals.delete(this.key(term.node, term.ptyId))
  }

  // ------------------------------------------------------------------ output

  private follow(term: Terminal): void {
    const over = (): void => {
      // It is not there, or this device may no longer have it (its switch went off, it was blocked). Any other refusal
      // is asked again when that computer's status changes.
      if (term.reader?.state === 'refused' && isOwnersNo(term.reader.error?.code)) this.ended(term, null, 'terminated')
    }
    term.reader = this.options.client.follow(
      term.node,
      { kind: 'terminal', ...ownerOf(term), ptyId: term.ptyId },
      { apply: (batch, live) => this.take(term, batch, live), changed: over }
    )
    over()
  }

  private take(term: Terminal, batch: LiveBatch, live: boolean): void {
    // What programs asked while this computer was away they ask no more: an answer now would be typed into the shell.
    const past = !live && term.use !== undefined
    if ('full' in batch) return this.takeAll(term, batch.full, past)
    if (past) this.push(term, 'pty.used', { ...term.use, here: false })
    let chunks: string[] = []
    let sequence = term.last
    let end: Json | undefined
    const deliver = (): void => {
      this.deliver(term, sequence, chunks.join(''), chunks.map((chunk) => chunk.length))
      chunks = []
    }
    for (const { type, data } of batch.changes) {
      if (!isRecord(data)) continue
      if (type === 'pty.data' && typeof data.data === 'string' && typeof data.sequence === 'number') {
        if (data.sequence <= sequence) continue
        sequence = data.sequence
        chunks.push(data.data)
      } else if (type === 'pty.used') {
        term.use = { here: data.here, size: data.size }
        // In its place in the output: programs draw for this size from there on, and the screen in use answers them.
        deliver()
        this.push(term, 'pty.used', past ? { ...term.use, here: false } : term.use)
      } else if (type === 'pty.exit') end = data
    }
    deliver()
    if (end) this.ended(term, typeof end.exitCode === 'number' ? end.exitCode : null, typeof end.signal === 'string' ? end.signal : null)
    else if (past) this.push(term, 'pty.used', { ...term.use })
  }

  /** The whole terminal: windows get what came after the last chunk they were given. */
  private takeAll(term: Terminal, value: unknown, past: boolean): void {
    if (!isRecord(value) || typeof value.sequence !== 'number' || typeof value.scrollback !== 'string')
      throw new NetError('internal', 'The other computer sent an unreadable terminal.')
    const { sequence, scrollback } = value
    const missing = sequence - term.last
    term.use = { here: value.here, size: value.size }
    if (past || value.here === false) this.push(term, 'pty.used', { ...term.use, here: false })
    if (missing > 0) {
      const lengths = Array.isArray(value.chunks) ? (value.chunks as number[]).slice(-missing) : []
      const at = scrollback.length - lengths.reduce((sum, length) => sum + length, 0)
      if (lengths.length === missing && at >= 0) this.deliver(term, sequence, scrollback.slice(at), lengths)
      else this.output(term, { data: scrollback, sequence, replay: true })
    }
    if (value.alive === false) this.ended(term, null, null)
    else this.push(term, 'pty.used', term.use)
  }

  /** The chunks after the last one windows were given, up to number `sequence`: `data` is all of them, `pieces` the length of each. */
  private deliver(term: Terminal, sequence: number, data: string, pieces: number[]): void {
    if (pieces.length) this.output(term, { data, sequence, ...(pieces.length > 1 ? { pieces } : {}) })
  }

  private output(term: Terminal, output: Output): void {
    if (term.exited) return
    term.last = output.sequence
    this.push(term, 'pty.data', { ...output })
  }

  private push(term: Terminal, type: 'pty.data' | 'pty.exit' | 'pty.used', data: Json): void {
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

  /** The terminal is over. Windows are told once, after everything it printed, and nothing follows it any more. */
  private ended(term: Terminal, exitCode: number | null, signal: string | null): void {
    if (term.exited) return
    term.exited = true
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

/** What a terminal's calls and view name it by there: its thread, or its bot. */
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
