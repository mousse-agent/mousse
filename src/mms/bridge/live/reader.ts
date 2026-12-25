import type { Person, ReaderLists, ReaderThread, ReaderThreadState } from '../../../shared/accessByPerson'
import type { LiveSubject } from '../../../shared/bridge/live'
import { NetError, type NodeId } from '../../../shared/net'
import type { ChatMessage } from '../../../shared/types'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { MmsRemoteBackend } from '../remote/MmsBackend'
import { isReadersMessage, readerMessage, ReaderView, type ReaderServices } from '../../access/readerView'
import { ForReader, type LiveSink, type LiveSource } from './LiveView'

/** Collects a burst into one look at what changed. */
const SETTLE_MS = 40
/** Catches what reaches no event, and sends the times that moved alone: a running turn moves its thread's every second. */
const LOOK_MS = 15_000

export type ReaderLiveServices = ReaderServices & Pick<MmsProfileServices, 'events'>
type Emitter = { on(event: string, heard: (payload: any) => void): unknown; off(event: string, heard: (payload: any) => void): unknown }

/** Listens until the returned function is called. */
function listening() {
  const offs: Array<() => void> = []
  return {
    on(target: unknown, events: readonly string[], heard: (payload: any) => void): void {
      for (const event of events) {
        ;(target as Emitter).on(event, heard)
        offs.push(() => (target as Emitter).off(event, heard))
      }
    },
    add: (off: () => void) => void offs.push(off),
    stop: () => offs.splice(0).forEach((off) => off())
  }
}

/**
 * The views of people who may only read. Theirs are apart from the owner's: a shared one numbers its changes, and the
 * numbers alone would tell a reader how much happens in projects that aren't theirs.
 */
export interface LiveReaders {
  personOf(reader: NodeId): Person
  /** Throws unless `person`, who isn't Full, may read `subject` now. */
  check(person: Person, subject: LiveSubject): void
  source(person: Person, subject: LiveSubject): LiveSource
}

/** `personOf` says whose computer it is, asked before everything that is sent. */
export function readerSources(services: ReaderLiveServices, personOf: (reader: NodeId) => Person): LiveReaders {
  const backend = new MmsRemoteBackend(services as MmsProfileServices)
  // The person a view was opened for: `LiveViews` ends it once they may do something else.
  const viewOf = (person: Person) => new ReaderView(services, () => person, backend)
  return {
    personOf,
    check: (person, subject) => {
      if (person.level !== 'read' || (subject.kind !== 'lists' && subject.kind !== 'thread')) throw new NetError('forbidden')
      if (subject.kind === 'thread') viewOf(person).check(subject.threadId!)
    },
    source: (person, subject) =>
      subject.kind === 'lists'
        ? new ReaderListsSource(services, viewOf(person))
        : new ReaderThreadSource(services, viewOf(person), subject.threadId!)
  }
}

/** Projects and threads as one person gets them. Nothing is said of a change to any other. */
class ReaderListsSource implements LiveSource {
  private readonly rows = new Map<string, ReaderThread>()
  private projects: ReaderLists['projects'] = []
  private readonly changed = new Set<string>()
  private all = true
  private settle?: ReturnType<typeof setTimeout>
  private sink?: LiveSink

  constructor(
    private readonly services: ReaderLiveServices,
    private readonly view: ReaderView
  ) {}

  full(): ReaderLists {
    this.flush()
    return { kind: 'reader', projects: this.projects, threads: [...this.rows.values()] }
  }

  watch(sink: LiveSink): () => void {
    this.sink = sink
    this.flush()
    const { threads, threadRuntimes, events } = this.services
    const listen = listening()
    const look = (): void => {
      try {
        this.flush()
      } catch (error) {
        sink.fail(error)
      }
    }
    const soon = (): void => {
      this.settle ??= setTimeout(look, SETTLE_MS)
      this.settle.unref?.()
    }
    const thread = (payload?: { threadId?: string; id?: string; wholeList?: boolean }): void => {
      const id = payload?.wholeList ? undefined : (payload?.threadId ?? payload?.id)
      if (id) this.changed.add(id)
      else this.all = true
      soon()
    }
    listen.on(threads, ['created', 'updated', 'list-changed', 'touched', 'bot-owned'], thread)
    listen.on(threadRuntimes, ['activity'], thread)
    listen.on(events, ['threads:updated', 'projects:updated'], () => thread())
    const timer = setInterval(() => {
      this.all = true
      look()
    }, LOOK_MS)
    timer.unref?.()
    listen.add(() => clearInterval(timer))
    listen.add(() => clearTimeout(this.settle))
    return () => {
      this.sink = undefined
      listen.stop()
    }
  }

  private flush(): void {
    clearTimeout(this.settle)
    this.settle = undefined
    const { sink } = this
    if (!sink) return
    const ids = this.all ? undefined : new Set(this.changed)
    this.changed.clear()
    if (!ids) {
      const projects = this.view.projects()
      if (JSON.stringify(projects) !== JSON.stringify(this.projects)) sink.change('projects', 'lists.projects', (this.projects = projects))
    }
    const now = new Map(this.view.threads(ids).map((row) => [row.id, row]))
    for (const id of ids ?? new Set([...this.rows.keys(), ...now.keys()])) this.take(sink, id, now.get(id), !ids)
    this.all = false
  }

  private take(sink: LiveSink, id: string, thread: ReaderThread | undefined, times: boolean): void {
    const prior = this.rows.get(id)
    if (!thread) {
      if (this.rows.delete(id)) sink.change(id, 'lists.thread', { id }, { gone: true })
      return
    }
    const same = prior && JSON.stringify({ ...prior, updatedAt: '' }) === JSON.stringify({ ...thread, updatedAt: '' })
    if (same && (!times || prior.updatedAt === thread.updatedAt)) return
    this.rows.set(id, thread)
    sink.change(id, 'lists.thread', { id, thread }, { born: !prior })
  }
}

/** One thread as one person gets it: its row and what is said in it. */
class ReaderThreadSource implements LiveSource {
  /** What readers were given: one of these that is hidden later can only be taken back with the whole state. */
  private readonly given = new Set<string>()

  constructor(
    private readonly services: ReaderLiveServices,
    private readonly view: ReaderView,
    private readonly threadId: string
  ) {}

  prepare(): Promise<void> {
    return this.view.warm(this.threadId)
  }

  full(): ReaderThreadState {
    const state = this.view.threadState(this.threadId)
    for (const { id } of state.messages) this.given.add(id)
    return state
  }

  watch(sink: LiveSink): () => void {
    const { threadId } = this
    const { orchestrator, threads, threadRuntimes } = this.services
    let last = JSON.stringify(this.view.thread(threadId))
    const top = threads.getThread(threadId)?.lineage?.rootThreadId
    const listen = listening()
    const mine = (heard: (payload: any) => void) => (payload: any): void => {
      if (payload?.threadId === threadId) heard(payload)
    }
    const message = (type: string, value: ChatMessage): void => {
      if (!isReadersMessage(value)) {
        if (this.given.has(value.id)) this.restart(sink)
        return
      }
      this.given.add(value.id)
      // Written out when it is sent: a reply being written changes far more often than that.
      const data = new ForReader(() => {
        const shown = readerMessage(threadId, value, this.view.masker(threadId))
        return shown && { threadId, message: shown }
      })
      sink.change(`message\n${value.id}`, type, data, {
        inPlace: true,
        text: type === 'thread.message-updated' && value.streaming === true,
        weight: value.content.length
      })
    }
    for (const type of ['thread-message', 'thread-message-updated'])
      listen.on(orchestrator, [type], mine((event) => message(type.replace('-', '.'), event.message)))
    listen.on(orchestrator, ['thread-messages'], mine((event: { messages: ChatMessage[]; partial?: boolean }) => {
      if (event.partial) for (const row of event.messages) message('thread.message-updated', row)
      else this.restart(sink)
    }))

    const row = (): void => {
      try {
        const thread = this.view.thread(threadId)
        const json = JSON.stringify(thread)
        if (json === last) return
        last = json
        sink.change('metadata', 'thread.metadata', { thread })
      } catch (error) {
        sink.fail(error)
      }
    }
    // It follows the one at the top of its family. A change that names no thread may be of any.
    listen.on(threads, ['updated', 'list-changed'], (thread) => {
      if (!thread?.id || thread.id === threadId || thread.id === top) row()
    })
    listen.on(threadRuntimes, ['activity'], mine(row))

    const again = (type: string): void => sink.notice(type, type, { threadId })
    const below = (id: string | undefined): void => {
      if (id && threads.getThread(id)?.lineage?.parentThreadId === threadId) again('subagents.updated')
    }
    listen.on(threads, ['created', 'updated', 'list-changed'], (thread) => below(thread?.id))
    listen.on(threadRuntimes, ['activity'], (event) => below(event?.threadId))
    listen.on(threadRuntimes, ['tasks.updated'], mine(() => again('tasks.updated')))
    return listen.stop
  }

  private restart(sink: LiveSink): void {
    this.given.clear()
    sink.restart()
  }
}
