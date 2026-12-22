/**
 * One live view as the device that reads it sees it (`docs/plans/live-views.md`). Transport and timers aside it knows
 * nothing of what the view shows; the phone app keeps a copy of this file.
 */
import { NetError } from '../net/errors'
import { takesBatch, type LiveBatch, type LiveChange, type LivePosition } from './live'

export type LiveState =
  /** Nothing to show yet; it is being asked for. */
  | 'loading'
  /** What is shown is what the computer shows. */
  | 'live'
  /** Something is shown and may be out of date; the newest is being asked for. */
  | 'catching_up'
  /** The computer is offline (its status says so, nothing else does). */
  | 'offline'
  /** The computer does not let this device read it. Asked again only by `retry`, or when the computer comes back. */
  | 'refused'

export interface LiveOpened {
  close(): void
}

export interface LiveReaderOptions {
  /** Opens the view on the connection to the computer, waiting for one that is coming up. */
  open(handlers: {
    after(): LivePosition | undefined
    batch(batch: LiveBatch): void
    notice(change: LiveChange): void
    ended(error: NetError): void
  }): Promise<LiveOpened>
  /** Whether the computer's status is anything but offline. */
  online(): boolean
  /** Takes a batch. `live`: the view was live before it, so its changes happened just now. */
  apply(batch: LiveBatch, live: boolean): void
  notice?(change: LiveChange): void
  changed?(state: LiveState): void
  /** `close` was called. */
  closed?(): void
}

/** Answers that asking again does not change: the subject is not there, or not for this device. */
const REFUSALS: ReadonlySet<string> = new Set([
  'forbidden',
  'policy_denied',
  'stream_unknown',
  'revoked',
  'bad_request',
  'not_supported',
  'profile_unsupported',
  'incompatible_peer',
  // How a call to a computer says the same (`computerErrors.ts`).
  'computer_forbidden',
  'computer_not_used',
  'computer_needs_update',
  'computer_outdated'
])
export const isLiveRefusal = (code: string): boolean => REFUSALS.has(code)

const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 60_000

export class LiveReader {
  state: LiveState = 'loading'
  /** Why the view last ended; cleared by the next batch. */
  error?: NetError
  private at?: LivePosition
  private opened?: LiveOpened
  /** Counts the attempts, so what an older one still says is not heard. */
  private attempt = 0
  private retries = 0
  private timer?: ReturnType<typeof setTimeout>
  private closed = false

  constructor(private readonly options: LiveReaderOptions) {}

  start(): void {
    this.connect()
  }

  /** The computer's status changed. */
  statusChanged(): void {
    if (this.closed) return
    if (!this.options.online()) {
      this.drop()
      return this.set('offline')
    }
    if (this.state === 'offline' || this.state === 'refused' || this.timer) this.retry()
  }

  /** Asks again now instead of when the wait is over. Nothing while the view is open. */
  retry(): void {
    if (this.closed || this.state === 'live' || (this.opened && this.state !== 'refused')) return
    this.retries = 0
    this.connect()
  }

  /** What is shown no longer stands (it could not be applied): the whole state is asked for. */
  reload(): void {
    if (this.closed) return
    this.at = undefined
    this.connect()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.drop()
    this.options.closed?.()
  }

  private connect(): void {
    this.drop()
    if (!this.options.online()) return this.set('offline')
    this.set(this.at ? 'catching_up' : 'loading')
    const attempt = this.attempt
    const mine = (): boolean => !this.closed && this.attempt === attempt
    this.options
      .open({
        after: () => this.at,
        batch: (batch) => {
          if (mine()) this.take(batch)
        },
        notice: (change) => {
          if (mine()) this.options.notice?.(change)
        },
        ended: (error) => {
          if (mine()) this.ended(error)
        }
      })
      .then(
        (opened) => {
          if (mine()) this.opened = opened
          else opened.close()
        },
        (error: NetError) => {
          if (mine()) this.ended(error)
        }
      )
  }

  private take(batch: LiveBatch): void {
    // Behind what is shown (the view just moved to another path), or right after it: what it holds is here already.
    const live = this.state === 'live'
    if (takesBatch(this.at, batch)) {
      this.at = batch.at
      try {
        this.options.apply(batch, live)
      } catch (error) {
        // Never half shown: the whole state replaces it, after a wait, so a state that cannot be shown is no loop.
        this.at = undefined
        return this.ended(error as NetError)
      }
    }
    // Changes to something this device does not have: only the whole state helps.
    if (!this.at) return this.ended(new NetError('internal'))
    this.error = undefined
    this.retries = 0
    this.set('live')
  }

  private ended(error: NetError): void {
    this.drop()
    this.error = error
    if (!this.options.online()) return this.set('offline')
    if (isLiveRefusal(error?.code)) return this.set('refused')
    this.set(this.at ? 'catching_up' : 'loading')
    const wait = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(this.retries, 16))
    this.retries += 1
    this.timer = setTimeout(() => this.connect(), wait)
    ;(this.timer as { unref?(): void }).unref?.()
  }

  private drop(): void {
    this.attempt += 1
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const opened = this.opened
    this.opened = undefined
    opened?.close()
  }

  private set(state: LiveState): void {
    if (this.state === state) return
    this.state = state
    this.options.changed?.(state)
  }
}
