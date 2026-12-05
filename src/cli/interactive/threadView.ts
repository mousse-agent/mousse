import { isQualifiedId } from '../../shared/threadRef'

/** What the session reads of a message in an event or a snapshot. */
export interface ShownMessage {
  id?: string
  role?: string
  content?: string
  /** Set on a turn's last message. */
  turnEnd?: unknown
}

export interface ThreadViewClient {
  request<T = unknown>(method: string, params?: unknown): Promise<T>
}

/**
 * The thread an interactive session shows. A thread on another computer (`<computer id>:<thread id>`) is held in view
 * (`threads.focus`) while the session shows it, so its replies and requests stream here as they do to a window; the
 * lease ends with the connection. Switches run one at a time: the new thread is taken in view and read first, and only
 * then does it become the session's (`commit`) and the one before it let go. A switch that fails leaves the session on
 * the thread it was on and does not hold up the next one.
 */
export function threadSwitcher(client: ThreadViewClient, onShown: (messages: readonly ShownMessage[]) => void) {
  let focused: string | null = null
  let switching: Promise<unknown> = Promise.resolve()
  return {
    show(id: string, commit: () => void): Promise<void> {
      const next = switching.then(async () => {
        const remote = isQualifiedId(id) && focused !== id
        if (remote) await client.request('threads.focus', { threadId: id, focused: true })
        let snapshot: { messages?: ShownMessage[] } | undefined
        try {
          snapshot = await client.request('thread.snapshot', { threadId: id })
        } catch (error) {
          if (remote) await client.request('threads.focus', { threadId: id, focused: false }).catch(() => undefined)
          throw error
        }
        onShown(snapshot?.messages ?? [])
        const previous = focused
        focused = isQualifiedId(id) ? id : null
        commit()
        if (previous && previous !== focused) await client.request('threads.focus', { threadId: previous, focused: false }).catch(() => undefined)
      })
      switching = next.catch(() => undefined)
      return next
    },
    /** Resolves once every switch asked for so far has finished or failed. */
    settled(): Promise<unknown> {
      return switching
    }
  }
}

/**
 * Prints a thread's messages as they come, each once by its id. A message is printed when it arrives whole
 * (`thread.message`). Assistant text that arrives as updates (`thread.message-updated`, `thread.messages`: a thread of
 * another computer streams its messages so) is kept and printed once, when it is final or its turn ends. What the
 * thread held when it was shown (`seen`) is not printed again.
 */
export class ReplyPrinter {
  private readonly printed = new Set<string>()
  private readonly unprinted = new Map<string, string>()

  constructor(private readonly write: (line: string) => void) {}

  /** The thread was shown with these messages: none of them is printed. */
  seen(messages: readonly ShownMessage[]): void {
    for (const message of messages) if (message.id) this.printed.add(message.id)
    this.unprinted.clear()
  }

  event(type: string, data: unknown): void {
    if (type === 'thread.message') {
      const msg = (data as { message?: ShownMessage } | null)?.message
      if (!msg?.content || (msg.id && this.printed.has(msg.id))) return
      if (msg.id) {
        this.printed.add(msg.id)
        this.unprinted.delete(msg.id)
      }
      this.write((msg.role ?? 'assistant') === 'user' ? `you> ${msg.content}` : msg.content)
      return
    }
    if (type === 'thread.message-updated' || type === 'thread.messages') {
      const body = data as { message?: ShownMessage; messages?: ShownMessage[] } | null
      for (const msg of body?.message ? [body.message] : (body?.messages ?? [])) {
        if (!msg?.id || msg.role !== 'assistant' || !msg.content || this.printed.has(msg.id)) continue
        if (msg.turnEnd) this.print(msg.id, msg.content)
        else this.unprinted.set(msg.id, msg.content)
      }
      return
    }
    if (type === 'turn.completed' || type === 'turn.interrupted' || type === 'turn.aborted')
      for (const [id, content] of [...this.unprinted]) this.print(id, content)
  }

  private print(id: string, content: string): void {
    this.printed.add(id)
    this.unprinted.delete(id)
    this.write(content)
  }
}
