import { NetError } from '../../../shared/net'
import type { MmsProfileServices } from '../../MmsProfileServices'
import type { LiveSink, LiveSource, LiveViewLimits } from './LiveView'

/** Output kept for a reader that is behind; past it, the reader gets the scrollback again. */
export const TERMINAL_LIMITS: Partial<LiveViewLimits> = { maxChanges: 8192 }

/** One terminal: its scrollback once, then every chunk of output in order, none replaced by another. */
export class TerminalSource implements LiveSource {
  constructor(
    private readonly services: Pick<MmsProfileServices, 'ptyManager'>,
    /** What the terminal belongs to: a thread, or a bot (`botTerminalOwner`). */
    private readonly owner: string,
    private readonly ptyId: string
  ) {}

  full(): unknown {
    const { ptyId, owner } = this
    const { ptyManager } = this.services
    const found = ptyManager.lookup(ptyId)
    if (found.alive && found.threadId !== owner) throw new NetError('stream_unknown')
    if (found.alive) {
      // The length of each chunk the scrollback is made of, while it holds every one: a reader tells what is new to it.
      const { sequence, chunks } = ptyManager.getOutputSince(ptyId, 0)
      return { ptyId, alive: true, sequence, scrollback: ptyManager.getScrollback(ptyId), chunks: chunks.map((chunk) => chunk.data.length) }
    }
    // One that ended says what it printed last while that is kept, and only to who may read its owner.
    const kept = ptyManager.terminalsOf(owner).some((one) => one.ptyId === ptyId)
    const { sequence = 0, scrollback = '' } = (kept && ptyManager.terminalOutput(ptyId)) || {}
    return { ptyId, alive: false, sequence, scrollback }
  }

  watch(sink: LiveSink): () => void {
    const { ptyManager } = this.services
    const data = (chunk: { ptyId: string; data: string; sequence: number }): void => {
      if (chunk.ptyId !== this.ptyId) return
      const { ptyId, sequence, data } = chunk
      sink.change(`data\n${sequence}`, 'pty.data', { ptyId, sequence, data }, { weight: data.length })
    }
    const exit = (payload: { ptyId: string; exitCode?: number; signal?: string | null }): void => {
      if (payload.ptyId !== this.ptyId) return
      sink.change('exit', 'pty.exit', { ptyId: payload.ptyId, exitCode: payload.exitCode, signal: payload.signal ?? null })
    }
    ptyManager.on('data', data)
    ptyManager.on('exit', exit)
    return () => {
      ptyManager.off('data', data)
      ptyManager.off('exit', exit)
    }
  }
}
