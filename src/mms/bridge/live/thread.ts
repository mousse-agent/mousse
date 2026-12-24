import { randomUUID } from 'node:crypto'
import type { NodeId } from '../../../shared/net'
import type { PermissionMode } from '../../../shared/permissionMode'
import type { FilesChangedEvent, Thread } from '../../../shared/types'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { subagentAncestorsOf, subagentParentsOfEvent } from '../../run/delegation/subagentEvents'
import { withHiddenBots } from '../remote/botReach'
import { MmsRemoteBackend, remoteThreadEventData } from '../remote/MmsBackend'
import { ForReader, type LiveSink, type LiveSource } from './LiveView'
import type { SentVoiceAsk } from '../../run/voiceAsk'

type Emitter = { on: Function; off: Function }
type Message = { id: string; content?: unknown; streaming?: boolean; images?: Array<{ data?: string }> }

/** About how much a message weighs in the view's log, read without encoding it: a reply grows many times a second. */
const weightOf = (message: Message): number =>
  (typeof message.content === 'string' ? message.content.length : 0) +
  (message.images ?? []).reduce((sum, image) => sum + (image.data?.length ?? 0), 0)

/** A thread as its user's other devices follow it: what a window here is told about it, as state and as changes. */
export class ThreadSource implements LiveSource {
  /** Who follows the thread's folder for this view (`FollowedFolders`). */
  private readonly follower = `view:${randomUUID()}`
  private read = false
  private sink?: LiveSink

  constructor(
    private readonly services: MmsProfileServices,
    /** Shared by every thread's view: the page `prepare` reads is kept there for the `full` that follows. */
    private readonly backend: MmsRemoteBackend,
    private readonly threadId: string,
    /** A device's permission limit, read each time: "Always for this thread" is offered only where it may rule. */
    private readonly limits: { of(reader: NodeId): PermissionMode; onChange(listener: () => void): () => void }
  ) {}

  prepare(): Promise<void> {
    return this.backend.warm(this.threadId, { newestOnly: true })
  }

  full(reader: NodeId): unknown {
    return this.backend.snapshot(this.threadId, { newestOnly: true, deviceLimit: this.limits.of(reader), reader })
  }

  /**
   * The thread's folder is watched only while a device reads the view, and what changed before that was heard by
   * nobody: once it is watched, everything may have changed.
   */
  reading(now: boolean): void {
    const { threadId } = this
    this.read = now
    void this.services.followedFolders.follow(this.follower, now ? [{ threadId, files: true }] : []).then(() => {
      if (now && this.read) this.filesChanged({ threadId, changed: ['files', 'git'] })
    })
  }

  /** A note per set of kinds, so a later note never takes the place of one about something else. */
  private filesChanged(event: FilesChangedEvent): void {
    this.sink?.notice(`files\n${event.changed.join('+')}`, 'files.changed', event)
  }

  watch(sink: LiveSink): () => void {
    this.sink = sink
    const { services: s, threadId } = this
    const disposers: Array<() => void> = []
    /** Calls `heard` for each event about this thread. */
    const on = (target: unknown, event: string, heard: (payload: any) => void, about = (payload: any) => payload?.threadId === threadId): void => {
      const listener = (payload: unknown): void => {
        if (about(payload)) heard(payload)
      }
      ;(target as Emitter).on(event, listener)
      disposers.push(() => (target as Emitter).off(event, listener))
    }

    const message = (type: string, value: Message, text = false): void =>
      sink.change(`message\n${value.id}`, type, remoteThreadEventData({ threadId, message: value }), {
        inPlace: true,
        text,
        weight: weightOf(value)
      })
    on(s.orchestrator, 'thread-message', (event) => message('thread.message', event.message))
    on(s.orchestrator, 'thread-message-updated', (event) =>
      message('thread.message-updated', event.message, event.message.streaming === true)
    )
    on(s.orchestrator, 'thread-messages', (event: { messages: Message[]; partial?: boolean }) => {
      // The rows a turn added or replaced. Any other sync says what the transcript is now (an undo, an edit, a message
      // taken out, a thread read from disk again): what was sent before it no longer leads there.
      if (event.partial) for (const row of event.messages) message('thread.message-updated', row)
      else sink.restart()
    })

    // The newest of each is the state; they keep the order they last came in.
    for (const [event, type] of [
      ['queue-updated', 'queue.updated'],
      ['turn-started', 'turn.started'],
      ['turn-completed', 'turn.completed'],
      ['turn-interrupted', 'turn.interrupted'],
      ['turn-aborted', 'turn.aborted'],
      ['turn-state', 'turn.state'],
      ['turn-steered', 'turn.steered'],
      ['connection-failed', 'connection.failed']
    ] as const)
      on(s.orchestrator, event, (payload) => sink.change(type, type, remoteThreadEventData(payload)))

    const questions = (): void =>
      sink.change(
        'questions',
        'questions.updated',
        new ForReader((reader) => ({ threadId, pending: s.questions.listPendingForDevice(threadId, this.limits.of(reader)) }))
      )
    on(s.questions, 'pending', questions)
    on(s.questions, 'cleared', questions)
    // What a card open now offers a device depends on its limit.
    disposers.push(this.limits.onChange(() => s.questions.listPendingForThread(threadId).length && questions()))

    const reach = s.botReach
    const metadata = (thread: Thread): void =>
      // A thread a bot started names that bot only to a device that reaches it.
      sink.change(
        'metadata',
        'thread.metadata',
        new ForReader((reader) => ({ thread: withHiddenBots(thread, reach?.hiddenFor(reader), !reach) }))
      )
    let last = ''
    const looked = (): void => {
      const thread = s.threads.getThread(threadId)
      const json = JSON.stringify(thread)
      if (!thread || json === last) return
      last = json
      metadata(thread)
    }
    last = JSON.stringify(s.threads.getThread(threadId)) ?? ''
    on(s.threads, 'updated', looked, (thread) => thread?.id === threadId)
    on(s.threads, 'list-changed', looked, (change) => !change?.id || change.wholeList || change.id === threadId)
    if (reach)
      disposers.push(
        reach.onChange(() => {
          const thread = s.threads.getThread(threadId)
          if (thread?.startedByBot || thread?.answeredAs) metadata(thread)
        })
      )

    this.notices(sink, on)
    on(s.followedFolders, 'changed', (event) => this.filesChanged(event))
    return () => {
      for (const dispose of disposers.splice(0)) dispose()
    }
  }

  /** What only says that something changed: a reader connected now reads it again, one that comes later reads it anyway. */
  private notices(sink: LiveSink, on: (target: unknown, event: string, heard: (payload: any) => void, about?: (payload: any) => boolean) => void): void {
    const { services: s, threadId } = this
    const any = (): boolean => true
    const notice = (type: string) => (payload: unknown): void => sink.notice(type, type, payload)
    // A new request (`opened`), which another computer's window announces as it does a question; never its label or value.
    if (s.secretRequests)
      on(s.secretRequests, 'changed', (payload: { opened?: unknown }) =>
        sink.notice(`secrets\n${payload.opened ? 'opened' : ''}`, 'secrets.requests.changed', {
          threadId,
          ...(payload.opened ? { opened: true } : {})
        })
      )
    // The list of subagents changes with its delegations, its children's runs, inbox rows, questions and titles, and a
    // change low in the tree changes every ancestor's row.
    const subagents = (parents: () => readonly string[]): void => {
      try {
        if (parents().includes(threadId))
          sink.notice('subagents', 'subagents.updated', { parentThreadId: threadId })
      } catch {
        // What cannot be derived now is read again when the thread is opened.
      }
    }
    const { delegations } = s.runEngine
    on(s.orchestrator, 'run-event', (event) => subagents(() => subagentParentsOfEvent(delegations, event)), any)
    for (const event of ['pending', 'cleared'])
      on(s.questions, event, (payload) => subagents(() => subagentAncestorsOf(delegations, payload.threadId)), any)
    // What a subagent on another computer does there changed (it started, paused, waits on an answer, its computer went away).
    on(s.orchestrator, 'subagent-changed', (payload) => subagents(() => subagentAncestorsOf(delegations, payload.threadId)), any)
    on(
      s.threads,
      'updated',
      (thread: Thread) => subagents(() => [thread.lineage!.parentThreadId, ...subagentAncestorsOf(delegations, thread.id)]),
      (thread) => thread?.lineage?.relationship === 'subagent'
    )
    on(s.threadRuntimes, 'agents.updated', notice('agents.updated'))
    on(s.threadRuntimes, 'tasks.updated', notice('tasks.updated'))
    on(s.pullRequestWatch, 'updated', notice('pullRequests.updated'))
    on(s.orchestrator, 'thread-title-generation-failed', notice('thread.title-generation-failed'))
    // Only the device whose words the turn answers hears what its agent's voice tool asks.
    on(
      s.orchestrator,
      'voice-ask',
      ({ ask, to }: SentVoiceAsk) => sink.notice(`voice\n${ask.askId}`, 'voice.ask', new ForReader((reader) => (reader === to ? ask : undefined))),
      ({ ask }: SentVoiceAsk) => 'threadId' in ask && ask.threadId === threadId
    )
    on(s.orchestrator, 'background-work', () => {
      try {
        sink.notice('background', 'thread.backgroundWork', s.orchestrator.backgroundWork(threadId))
      } catch {
        // Read when the thread is opened.
      }
    })
    // Saves, Undo and workspace changes come through the protocol server, whichever window or device asked.
    on(s.events, 'thread:event', (event: { type?: string; data?: { action?: { id?: string } } }) => {
      if (event.type === 'actions.updated')
        sink.notice(`action\n${event.data?.action?.id ?? ''}`, event.type, event.data)
      else if (event.type === 'workspace.updated') sink.notice(event.type, event.type, event.data)
    })
  }
}
