/**
 * Map protocol events to existing renderer IPC channel names/payloads.
 */

import type { ProtocolEvent } from '../../mms/protocol'
import type { PresentationState } from './PresentationState'
import type { Thread, ThreadRowPayload, TurnState, TurnStateSnapshot } from '../../shared/types'

export type BroadcastFn = (channel: string, data: unknown) => void

/** Where the older part of a long transcript begins, when a replacement carries one. */
function earlierOf(value: unknown): { before: string; count: number } | undefined {
  const earlier = value as { before?: unknown; count?: unknown } | null | undefined
  return earlier && typeof earlier.before === 'string' && typeof earlier.count === 'number'
    ? { before: earlier.before, count: earlier.count }
    : undefined
}

/**
 * The thread's agents or tasks an `agents.updated` / `tasks.updated` event carries: the list, or undefined when the event
 * has none. A thread of another computer whose list is too large for its stream sends only that it changed
 * (`{ omitted: true, threadId }`, see `ThreadStreamAdapter`); that note is never the list (#3092).
 */
export function registryListOf(data: unknown, kind: 'agents' | 'tasks'): unknown[] | undefined {
  if (Array.isArray(data)) return data
  const list = (data as Record<string, unknown> | null | undefined)?.[kind]
  return Array.isArray(list) ? list : undefined
}

/**
 * A thread list as the `threads:updated` channel carries it: `{ threads, version }` when the service versioned the
 * snapshot (a push or a `threads.list` reply), so the window can drop one older than a list it already holds;
 * the bare list otherwise.
 */
export function threadListPayload(data: unknown, list: 'threads' | 'all' = 'threads'): unknown {
  const value = data as { threads?: unknown; all?: unknown; version?: unknown } | null
  if (!value || Array.isArray(value) || !Array.isArray(value[list])) return value
  const version = value.version as { epoch?: unknown; seq?: unknown } | undefined
  return version && typeof version.epoch === 'string' && typeof version.seq === 'number'
    ? { threads: value[list], version: { epoch: version.epoch, seq: version.seq, generation: listGeneration(version.epoch) } }
    : value[list]
}

/**
 * A `threads.row` event as the `threads:row` channel carries it: the thread's row, or the id of one that left the list,
 * with the version of the list it belongs to (numbered like `threadListPayload`'s). Null for anything else.
 */
export function threadRowPayload(data: unknown): ThreadRowPayload | null {
  const value = data as { thread?: { id?: unknown }; removed?: unknown; version?: { epoch?: unknown; seq?: unknown } } | null
  const version = value?.version
  if (!version || typeof version.epoch !== 'string' || typeof version.seq !== 'number') return null
  const listVersion = { epoch: version.epoch, seq: version.seq, generation: listGeneration(version.epoch) }
  if (value.thread && typeof value.thread.id === 'string') return { thread: value.thread as Thread, version: listVersion }
  if (typeof value.removed === 'string') return { removed: value.removed, version: listVersion }
  return null
}

/**
 * Each service store's list epoch, numbered in the order this process first saw it. A store that replaced another (the
 * service restarted, or a profile's services were made again) is first seen later, so it always has the higher number;
 * a list a retired store sent, arriving late, carries the lower one and is dropped by the window.
 */
const epochGenerations = new Map<string, number>()
export function listGeneration(epoch: string): number {
  let generation = epochGenerations.get(epoch)
  if (generation === undefined) {
    generation = epochGenerations.size + 1
    epochGenerations.set(epoch, generation)
  }
  return generation
}

/**
 * Extension panel traffic on a window's own connection: `extension.panelCommand` (open, close, teardown) and
 * `extension.panelEvent` (a live event for an attached panel). Main delivers these to the window's mounted guests and
 * page itself (`deliverExtensionConnectionEvent`), on the renderer channels below.
 */
export const EXTENSION_PANEL_CONNECTION_CHANNELS: Readonly<Record<string, string>> = {
  'extension.panelCommand': 'extensions:panel-command',
  'extension.panelEvent': 'extensions:panel-event'
}

export function isExtensionPanelConnectionEvent(type: string): boolean {
  return Object.hasOwn(EXTENSION_PANEL_CONNECTION_CHANNELS, type)
}

/**
 * Bridge a protocol event onto the preload-compatible IPC bus.
 * Returns true if the event was mapped.
 */
export function bridgeProtocolEvent(
  event: ProtocolEvent,
  broadcast: BroadcastFn,
  presentation: PresentationState,
  activitySnapshot?: Record<string, string>,
  shouldForwardBackgroundTranscript?: (threadId: string) => boolean
): boolean {
  const activeId = presentation.getActiveThreadId()
  const threadId = event.threadId
  const isSelected =
    threadId != null && (threadId === activeId || (threadId === '__unbound__' && activeId == null))
  const isShown = isSelected || (threadId != null && presentation.showsSideThread(threadId))
  const forwardTranscript =
    threadId != null && (isShown || !shouldForwardBackgroundTranscript || shouldForwardBackgroundTranscript(threadId))

  switch (event.type) {
    case 'stats.lineEdits.updated': {
      broadcast('lineEdits:updated', (event.data as { snapshot: unknown }).snapshot)
      return true
    }
    // The service's memory monitor has a notice for the windows (`diagnostics.memory.notice`).
    case 'diagnostics.memory.notice': {
      broadcast('diagnostics:memoryNotice', event.data)
      return true
    }
    case 'projects.updated': {
      const projects =
        (event.data as { projects?: unknown } | null)?.projects ?? event.data
      broadcast('projects:updated', projects)
      // Where this computer is with each other computer's project list, after the rows it describes.
      const computers = (event.data as { computers?: unknown } | null)?.computers
      if (Array.isArray(computers)) broadcast('projects:computers', computers)
      return true
    }
    case 'threads.updated': {
      broadcast('threads:updated', threadListPayload(event.data))
      return true
    }
    // One thread changed: its row (or its removal), which the window puts in the list it holds.
    case 'threads.row': {
      const row = threadRowPayload(event.data)
      if (row) broadcast('threads:row', row)
      return true
    }
    // Saves that moved only threads' times (`threads.touched`): the window patches those rows.
    case 'threads.touched': {
      const touches = (event.data as { touches?: unknown } | null)?.touches
      if (Array.isArray(touches)) broadcast('threads:touched', touches)
      return true
    }
    case 'thread.backgroundWork': {
      // The whole picture of what the thread runs in the background (the composer's status row).
      if (threadId != null && event.data && typeof event.data === 'object') broadcast('threads:backgroundWork', event.data)
      return true
    }
    case 'thread.freshness': {
      // A thread of another computer shows a copy that may be out of date (or is current again): its bar says so.
      if (threadId != null && event.data && typeof event.data === 'object') broadcast('threads:freshness', event.data)
      return true
    }
    case 'subagents.updated': {
      const parentThreadId = (event.data as { parentThreadId?: string } | null)?.parentThreadId
      if (parentThreadId) broadcast('subagents:updated', { parentThreadId })
      return true
    }
    case 'thread.message': {
      const message = (event.data as { message?: unknown } | null)?.message
      if (forwardTranscript) {
        broadcast('orchestrator:thread-message', { threadId, message })
      }
      return true
    }
    case 'thread.message-updated': {
      const message = (event.data as { message?: unknown } | null)?.message
      if (forwardTranscript) {
        broadcast('orchestrator:thread-message-updated', { threadId, message })
      }
      return true
    }
    case 'thread.messages': {
      const snapshot = event.data as { messages?: unknown; replace?: boolean; partial?: boolean; earlier?: unknown } | null
      const messages = snapshot?.messages
      // Background replacements (undo) still reach the renderer so it can retire cached transcripts.
      if (threadId != null && (forwardTranscript || snapshot?.replace === true)) {
        const earlier = snapshot?.replace === true ? earlierOf(snapshot.earlier) : undefined
        broadcast('orchestrator:thread-messages', {
          threadId,
          messages,
          ...(snapshot?.replace === true ? { replace: true } : {}),
          ...(snapshot?.partial === true ? { partial: true } : {}),
          ...(earlier ? { earlier } : {})
        })
      }
      return true
    }
    case 'queue.updated': {
      const items = (event.data as { items?: unknown } | null)?.items
      if (threadId != null) {
        broadcast('queue:updated', { threadId, items })
      }
      return true
    }
    case 'connection.failed': {
      if (isSelected || threadId == null) {
        broadcast('orchestrator:connection-failed', event.data)
      }
      return true
    }
    case 'questions.pending': {
      // Only a window showing the asking thread receives its interactive requests.
      if (isShown) {
        const approval = (event.data as { approval?: unknown })?.approval
        broadcast('orchestrator:questionsPending', {
          requestId: (event.data as { requestId?: string })?.requestId,
          questions: (event.data as { questions?: unknown })?.questions,
          threadId,
          // A saved approval request says so: the chat shows it inline instead of in the question dialog.
          ...(approval ? { approval } : {}),
          // A question the agent asked without waiting: the card says the agent keeps working.
          ...((event.data as { wait?: unknown })?.wait === false ? { wait: false } : {})
        })
      }
      return true
    }
    case 'agents.updated': {
      // The existing renderer stores one selected thread's registry. Background
      // runtime updates remain available through snapshots but must not replace it.
      // A note without the list (`registryListOf`) is not sent: the window reads the thread again instead.
      const agents = registryListOf(event.data, 'agents')
      if (isSelected && agents) broadcast('agents:updated', agents)
      return true
    }
    case 'tasks.updated': {
      const tasks = registryListOf(event.data, 'tasks')
      if (isSelected && tasks) broadcast('tasks:updated', tasks)
      return true
    }
    case 'agent.spawned': {
      if (isSelected) {
        const agent = (event.data as { agent?: unknown })?.agent ?? event.data
        broadcast('agent:spawned', agent)
      }
      return true
    }
    case 'terminal.activated': {
      if (isSelected) broadcast('pty:activated', event.data)
      return true
    }
    case 'pty.data': {
      broadcast('pty:data', event.data)
      return true
    }
    case 'pty.exit': {
      broadcast('pty:exit', event.data)
      return true
    }
    case 'pty.created': {
      // optional — UI may refresh list
      return true
    }
    case 'ui.quick-action-created': {
      broadcast('quickActions:created', event.data)
      return true
    }
    // The profile's quick actions for every project changed: every window reads them again.
    case 'quickActions.updated': {
      broadcast('quickActions:updated', event.data)
      return true
    }
    case 'ui.focus-intent': {
      // Electron main decides whether to focus a window
      return true
    }
    case 'ui.notify': {
      // The asks other computers made for editor connections changed: windows read the waiting ones again.
      const kind = (event.data as { kind?: unknown } | null)?.kind
      if (kind === 'remote-editor-ask' || kind === 'remote-editor-asks') broadcast('net:editor-asks', null)
      // The new networking of a profile changed (its switch, helper, a device or its connection): windows read it again.
      if (kind === 'net-engine') {
        const profileId = (event.data as { profileId?: unknown }).profileId
        broadcast('netEngine:changed', { profileId: typeof profileId === 'string' ? profileId : undefined })
      }
      // One computer's status changed: windows take it as it is, without reading the list again.
      if (kind === 'computer-status') {
        const { profileId, node, status } = event.data as { profileId?: unknown; node?: unknown; status?: unknown }
        if (typeof node === 'string')
          broadcast('netEngine:computerStatus', {
            profileId: typeof profileId === 'string' ? profileId : undefined,
            node,
            ...(status && typeof status === 'object' ? { status } : {})
          })
      }
      // Update everywhere of a profile changed: windows read its rollout again.
      if (kind === 'update-rollout') {
        const profileId = (event.data as { profileId?: unknown }).profileId
        broadcast('updates:rollout-changed', { profileId: typeof profileId === 'string' ? profileId : undefined })
      }
      return true
    }
    case 'net.updated': {
      broadcast('net:updated', event.data)
      return true
    }
    case 'scheduled.updated': {
      broadcast(
        'scheduled:updated',
        (event.data as { jobs?: unknown })?.jobs ?? event.data
      )
      return true
    }
    case 'secrets.requests.changed': {
      // Only the thread id: a window reads the thread's open secret cards itself.
      if (threadId != null) broadcast('secrets:requestsChanged', { threadId })
      return true
    }
    case 'secrets.shares.changed': {
      // Only the thread id: a window reads the thread's shared secrets (`/secform`) itself.
      if (threadId != null) broadcast('secrets:sharesChanged', { threadId })
      return true
    }
    case 'computerUse.setupRequest.changed': {
      // Only the thread id: a window reads the thread's setup card itself.
      if (threadId != null) broadcast('computerUse:setupRequestChanged', { threadId })
      return true
    }
    case 'secrets.changed': {
      broadcast('secrets:changed', {})
      return true
    }
    case 'pullRequests.updated': {
      broadcast('pullRequests:updated', event.data)
      return true
    }
    // A thread's history (or the workspace its Undo needs) changed: its prompts read their Undo and Edit state again.
    case 'actions.updated':
    case 'workspace.updated': {
      if (threadId != null) broadcast('actions:updated', { threadId })
      return true
    }
    // Another view changed what the next commit takes: the Changes tab reads it again.
    case 'git.selectionChanged': {
      broadcast('git:selectionChanged', event.data)
      return true
    }
    // Mousse changed these threads' branches: their cards read them again.
    case 'git.headsChanged': {
      broadcast('git:headsChanged', event.data)
      return true
    }
    case 'scheduled.status': {
      broadcast(
        'scheduled:status',
        (event.data as { status?: unknown })?.status ?? event.data
      )
      return true
    }
    // Storage cleanup could not finish a delete and put the thread back in Archived: the windows say why.
    case 'threads.deleteReturned': {
      broadcast('threads:deleteReturned', event.data)
      return true
    }
    case 'meetings.activeChanged': {
      broadcast('meetings:activeChanged', undefined)
      return true
    }
    case 'settings.changed': {
      broadcast(
        'settings:changed',
        (event.data as { settings?: unknown })?.settings ?? event.data
      )
      return true
    }
    case 'providers.install-event': {
      const data = event.data as { event?: unknown }
      if (data?.event) broadcast('providers:install:event', data.event)
      return true
    }
    case 'providers.snapshots': {
      broadcast('providers:snapshots', event.data)
      return true
    }
    case 'providers.operation': {
      const data = event.data as { event?: unknown }
      if (data?.event) broadcast('providers:operation', data.event)
      return true
    }
    // A provider's usage reading was kept (`usageReads.ts`): bot headers' usage rings follow it.
    case 'providers.usage': {
      broadcast('providers:usage', event.data)
      return true
    }
    case 'mcp.changed': {
      broadcast('mcp:changed', null)
      return true
    }
    // Installed extensions, registries, connections or settings changed: the windows refetch what they show.
    case 'extensions.changed': {
      broadcast('extensions:changed', event.data ?? {})
      return true
    }
    case 'bots.changed': {
      broadcast('bots:changed', event.data ?? {})
      return true
    }
    // A chat was created, sent to, answered or settled: the window reads the chats again.
    case 'chats.changed': {
      broadcast('chats:changed', null)
      return true
    }
    case 'bots.message': {
      broadcast('bots:message', event.data)
      return true
    }
    case 'bots.activity': {
      broadcast('bots:activity', event.data)
      return true
    }
    // A bot of another computer writing its reply, while a window shows its chat.
    case 'bots.reply': {
      broadcast('bots:reply', event.data)
      return true
    }
    // The usage of the provider a bot of another computer talks on, while a window shows its chat.
    case 'bots.usage': {
      broadcast('bots:usage', event.data)
      return true
    }
    case 'activity':
    case 'activity.snapshot': {
      // Prefer daemon-authoritative full map. Never broadcast a one-thread replacement
      // object — the renderer treats the payload as the complete activity snapshot.
      const activity =
        activitySnapshot ??
        (event.data as { activity?: Record<string, string> } | null)?.activity
      if (activity && typeof activity === 'object' && !Array.isArray(activity)) {
        broadcast('threads:activity', activity)
      }
      // Single-thread-only payloads are ignored here; registerGuiIpc turn handlers
      // merge into ThreadActivityTracker and rebroadcast the full snapshot.
      return true
    }
    case 'turn.started':
    case 'turn.completed':
    case 'turn.interrupted':
    case 'turn.aborted':
      return true
    case 'turn.state': {
      const raw = event.data as (TurnState & { state?: TurnState; snapshot?: TurnStateSnapshot }) | null
      const state = (raw as { state?: TurnState } | null)?.state ?? raw
      if ((state as TurnState | null)?.threadId) {
        broadcast('orchestrator:turn-state', state)
      }
      const snapshot =
        (event.data as { snapshot?: TurnStateSnapshot } | null)?.snapshot ??
        (event.data as { turns?: TurnStateSnapshot } | null)?.turns ??
        (raw as { snapshot?: TurnStateSnapshot } | null)?.snapshot
      if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
        broadcast('turns:state', snapshot)
      }
      return true
    }
    case 'turn.snapshot':
    case 'turns.state':
    case 'turns.snapshot': {
      const snapshot =
        (event.data as { snapshot?: TurnStateSnapshot } | null)?.snapshot ??
        (event.data as { turns?: TurnStateSnapshot } | null)?.turns ??
        (event.data as { activity?: TurnStateSnapshot } | null)?.activity ??
        (event.data as TurnStateSnapshot | null)
      if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
        broadcast('turns:state', snapshot)
      }
      return true
    }
    case 'thread.title-generation-failed': {
      const err = (event.data as { error?: string })?.error ?? 'Title generation failed'
      broadcast('threads:title-generation-failed', { threadId, error: err })
      console.error(`[title] generation failed for ${threadId}: ${err}`)
      return true
    }
    case 'steer.now': {
      const data = event.data as { requestId?: unknown; outcome?: unknown } | undefined
      if (typeof data?.requestId === 'string' && (data.outcome === 'applied' || data.outcome === 'stale'))
        broadcast('orchestrator:steer-now', { threadId, requestId: data.requestId, outcome: data.outcome })
      return true
    }
    case 'turn.steered': {
      const text = (event.data as { text?: string })?.text ?? ''
      broadcast('orchestrator:turn-steered', { threadId, text })
      return true
    }
    case 'turn-steered':
    case 'server.shutdown':
      return true
    case 'questions.cleared': {
      // A pending question resolved without this GUI answering it (answered
      // elsewhere, dismissed, timed out, or default-rejected by a preempting
      // send). Tell the shown thread's composer to drop the stale prompt —
      // otherwise the modal/inline approval lingers after the daemon moved on.
      if (isShown) {
        broadcast('orchestrator:questionsCleared', {
          requestId: (event.data as { requestId?: string })?.requestId,
          threadId
        })
      }
      return true
    }
    default:
      return false
  }
}

/** Apply an authoritative thread snapshot onto IPC channels (reload/resnapshot path). */
export function broadcastThreadSnapshot(
  threadId: string,
  snapshot: {
    messages: unknown
    queue: unknown
    connectionFailed?: boolean
    agents?: unknown
    tasks?: unknown
    /** Older messages the snapshot left out (a long thread of another computer). */
    earlier?: { before: string; count: number }
  },
  broadcast: BroadcastFn,
  presentation: PresentationState
): void {
  broadcast('queue:updated', { threadId, items: snapshot.queue })
  if (presentation.getActiveThreadId() !== threadId) {
    // Background resync: keep thread-scoped messages available for any listener.
    broadcast('orchestrator:thread-messages', {
      threadId,
      messages: snapshot.messages
    })
    return
  }
  // Selected thread: one combined view event so the renderer can apply
  // messages + agents + tasks in a single store update (avoids 3–4 paints).
  // Agents and tasks go only as lists: anything else is left out, and the window keeps the ones it shows (#3092).
  broadcast('thread:view', {
    threadId,
    messages: snapshot.messages,
    ...(Array.isArray(snapshot.agents) ? { agents: snapshot.agents } : {}),
    ...(Array.isArray(snapshot.tasks) ? { tasks: snapshot.tasks } : {}),
    ...(snapshot.earlier ? { earlier: snapshot.earlier } : {})
  })
  if (snapshot.connectionFailed) {
    broadcast('orchestrator:connection-failed', { threadId })
  }
}
