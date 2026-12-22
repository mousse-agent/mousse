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
  /** The computer does not let this device read it. Asked again only by `retry`, or by `statusChanged`. */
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
  /**
   * Takes a batch, or throws when it cannot be shown. `live`: the view was live before it, so its changes happened just
   * now. The reader's `state` is already `live` here.
   */
  apply(batch: LiveBatch, live: boolean): void
  notice?(change: LiveChange): void
  /** The state changed, or why the view last ended (`error`) did. */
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
  /** Why the view last ended; cleared by the next batch, and when it is asked for again (`retry`). */
  error?: NetError
  private at?: LivePosition
  private opened?: LiveOpened
  /** Counts the attempts, so what an older one still says is not heard. */
  private attempt = 0
  private retries = 0
  /** The computer's status or what this device may do there changed while the view stood, or was being asked for. */
  private changedSince = false
  private timer?: ReturnType<typeof setTimeout>
  private closed = false

  constructor(private readonly options: LiveReaderOptions) {}

  start(): void {
    this.connect()
  }

  /** The computer's status changed, or what this device may do there. */
  statusChanged(): void {
    if (this.closed) return
    if (!this.options.online()) {
      this.drop()
      return this.set('offline')
    }
    const attempt = this.attempt
    this.retry()
    this.changedSince = this.attempt === attempt
  }

  /** Asks again now instead of when the wait is over. Nothing while the view is open. */
  retry(): void {
    if (this.closed) return
    if (this.timer || this.state === 'offline' || this.state === 'refused') {
      this.retries = 0
      this.connect()
    }
    // It is being asked for already: whoever asks now hears how that goes, not why the time before failed.
    else if (this.error) this.set(this.state)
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

  /** `error`: why the attempt before this one ended, which stands until this one says more. */
  private connect(error?: NetError): void {
    this.drop()
    this.changedSince = false
    if (!this.options.online()) return this.set('offline')
    this.set(this.at ? 'catching_up' : 'loading', error)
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
    const before = this.state
    if (takesBatch(this.at, batch)) {
      this.at = batch.at
      this.state = 'live'
      try {
        this.options.apply(batch, before === 'live')
      } catch (error) {
        // Never half shown: the whole state replaces it, after a wait, so a state that cannot be shown is no loop.
        this.at = undefined
        this.state = before
        return this.ended(error as NetError)
      }
    }
    // Changes to something this device does not have: only the whole state helps.
    else if (this.at?.run !== batch.at.run) {
      this.at = undefined
      return this.ended(new NetError('internal'))
    }
    // Any other is behind what is shown (the view just moved to another path): what it holds is here already.
    if (this.closed) return
    this.retries = 0
    this.state = before
    this.set('live')
  }

  private ended(error: NetError): void {
    this.drop()
    if (!this.options.online()) return this.set('offline', error)
    if (isLiveRefusal(error?.code)) {
      // It may be from before the change (off and on again there), and heard after it: asked once more.
      if (this.changedSince) return this.connect()
      // Whoever shows it may have let it go with the refusal: once it may be read again, the whole state comes.
      this.at = undefined
      return this.set('refused', error)
    }
    this.set(this.at ? 'catching_up' : 'loading', error)
    const wait = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(this.retries, 16))
    this.retries += 1
    this.timer = setTimeout(() => this.connect(error), wait)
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

  private set(state: LiveState, error?: NetError): void {
    const same = this.state === state && this.error?.code === error?.code
    this.state = state
    this.error = error
    if (!same) this.options.changed?.(state)
  }
}
