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

/** How long a terminal's earlier output waits for the window to show it before it is delivered anyway. */
const INITIAL_OUTPUT_WAIT_MS = 1500
/** Output held back while the window is not ready is delivered once it is this large. */
const HELD_MAX_CHARS = 1024 * 1024

/** What a terminal of another computer needs from the daemon around it. */
export interface AttachedTerminalsOptions {
  services: Pick<MmsProfileServices, 'events'>
  client: Pick<RoutedClient, 'call' | 'follow'>
  /** How long a terminal's earlier output waits for its window before it is delivered anyway (default 1.5 s). */
  initialWaitMs?: number
}

/** Output as windows take it: a piece, with the terminal's own sequence number. */
interface Output {
  data: string
  sequence: number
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
  /** The newest output taken: anything at or before it is not delivered again. */
  last?: number
  /** Output from before the window was ready for it, and what came since: delivered in order once it is. */
  waiting?: { output: Output[]; chars: number; timer: ReturnType<typeof setTimeout> }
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
 * (`pty.data`, `pty.exit`), with the thread named as windows here name it.
 *
 * - **Output.** A chunk keeps the terminal's own sequence number, and one that was already delivered is not delivered
 *   again. When this computer was away too long to be told what it missed, the whole terminal comes again: it is
 *   cleared, and its scrollback written.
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
    // What was kept for the window is delivered now, in order; a window that still shows it needs it.
    this.release(term)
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
    if (term.waiting) clearTimeout(term.waiting.timer)
    term.waiting = undefined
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
      { apply: (batch) => this.take(term, batch), changed: over }
    )
    over()
  }

  private take(term: Terminal, batch: LiveBatch): void {
    if ('full' in batch) return this.takeAll(term, batch.full)
    for (const { type, data } of batch.changes) {
      if (!isRecord(data)) continue
      if (type === 'pty.data' && typeof data.data === 'string' && typeof data.sequence === 'number')
        this.deliver(term, { data: data.data, sequence: data.sequence })
      else if (type === 'pty.exit')
        this.ended(
          term,
          typeof data.exitCode === 'number' ? data.exitCode : null,
          typeof data.signal === 'string' ? data.signal : null
        )
    }
  }

  /** The whole terminal: it takes the place of what the window shows, unless the window has all of it. */
  private takeAll(term: Terminal, value: unknown): void {
    if (!isRecord(value) || typeof value.sequence !== 'number' || typeof value.scrollback !== 'string')
      throw new NetError('internal', 'The other computer sent an unreadable terminal.')
    const { sequence, scrollback } = value
    if (term.last === undefined) {
      term.last = sequence
      // What it printed before this window was here waits until the window shows it is ready (it resizes), or a moment.
      if (scrollback) {
        const timer = setTimeout(() => this.release(term), this.options.initialWaitMs ?? INITIAL_OUTPUT_WAIT_MS)
        timer.unref?.()
        term.waiting = { output: [{ data: scrollback, sequence }], chars: 0, timer }
      }
    } else this.deliver(term, { data: `\x1bc${scrollback}`, sequence })
    // Already over: what it printed, then the end, without waiting for a window.
    if (value.alive === false) this.ended(term, null, null)
  }

  /** Hands a piece of output to the windows, or keeps it behind what waits for one. */
  private deliver(term: Terminal, output: Output): void {
    if (term.exited || output.sequence <= term.last!) return
    term.last = output.sequence
    if (!term.waiting) return this.push(term, 'pty.data', { ...output })
    term.waiting.output.push(output)
    term.waiting.chars += output.data.length
    // A window that never asks does not make a terminal grow without bound.
    if (term.waiting.chars > HELD_MAX_CHARS) this.release(term)
  }

  /** The window asked something of the terminal (it fitted it and resized it): it can take what was kept. */
  private release(term: Terminal): void {
    const { waiting } = term
    if (!waiting) return
    clearTimeout(waiting.timer)
    term.waiting = undefined
    for (const output of waiting.output) this.push(term, 'pty.data', { ...output })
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

  /** The terminal is over. Windows are told once, after everything it printed, and nothing follows it any more. */
  private ended(term: Terminal, exitCode: number | null, signal: string | null): void {
    if (term.exited) return
    term.exited = true
    this.release(term)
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
    // A resize means the window mounted the terminal: what was kept for it can be shown.
    if (method === 'pty.resize') this.release(term)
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
