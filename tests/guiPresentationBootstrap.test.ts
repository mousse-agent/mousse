import { describe, expect, it, vi } from 'vitest'
import type { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { PresentationState } from '../src/main/mms/PresentationState'
import { bootstrapPresentation } from '../src/main/mms/bootstrapPresentation'
import { MmsProtocolError } from '../src/mms/protocol/client'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const snapshot = {
  messages: [{ id: 'restored', content: 'Restored chat' }],
  queue: [],
  agents: [],
  tasks: [],
  pendingQuestions: [{ requestId: 'question', questions: ['Continue?'] }]
}

function controller(snapshotRequest = vi.fn(async () => snapshot)) {
  return {
    request: vi.fn(async (method: string) => {
      if (method === 'threads.list') return { threads: [{ id: 'existing' }] }
      if (method === 'projects.list') return { projects: [] }
      throw new Error(`Unexpected request: ${method}`)
    }),
    snapshotThread: snapshotRequest
  }
}

describe('subscribed window presentation bootstrap', () => {
  it('selects before restoring the view and forwards pending questions with their thread', async () => {
    const gui = controller()
    const state = new PresentationState()
    let selected: string | null = null
    const view = vi.fn()
    const questions = vi.fn()
    const onTurnSnapshot = vi.fn()
    await bootstrapPresentation(gui as unknown as GuiMmsController, state, (channel, data) => {
      if (channel === 'thread:selected') selected = (data as { id: string }).id
      // Model the renderer's selected-thread event filter.
      if (channel === 'thread:view' && (data as { threadId: string }).threadId === selected) view(data)
      if (channel === 'orchestrator:questionsPending') questions(data)
    }, { onTurnSnapshot })
    expect(selected).toBe('existing')
    expect(view).toHaveBeenCalledWith(expect.objectContaining({ messages: snapshot.messages }))
    expect(questions).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'existing' }))
    expect(onTurnSnapshot).toHaveBeenCalledWith(snapshot)
    expect(gui.snapshotThread).toHaveBeenCalledTimes(1)
  })

  describe('startup selection', () => {
    const subagent = (id: string, parentThreadId: string) => ({ id, lineage: { parentThreadId, rootThreadId: parentThreadId, relationship: 'subagent' } })
    const selectFrom = async (threads: unknown[], saved?: string, preferThreadId?: string) => {
      const gui = controller()
      gui.request.mockImplementation(async (method: string) => method === 'threads.list' ? { threads } : { projects: [] })
      const state = new PresentationState()
      if (saved) state.setActiveThreadId(saved)
      await bootstrapPresentation(gui as unknown as GuiMmsController, state, vi.fn(), { preferThreadId })
      return state.getActiveThreadId()
    }

    it('never selects a subagent when it picks the first thread', async () => {
      expect(await selectFrom([subagent('child', 'parent'), subagent('grandchild', 'child'), { id: 'parent' }])).toBe('parent')
    })

    it('still selects a subagent whose parent is gone, as the list shows it', async () => {
      expect(await selectFrom([subagent('orphan', 'trashed'), { id: 'other' }])).toBe('orphan')
    })

    it('keeps a restored selection that is a subagent', async () => {
      expect(await selectFrom([{ id: 'parent' }, subagent('child', 'parent')], 'child')).toBe('child')
    })

    // The thread this profile's window showed last time (the warm start shows it before the service answers).
    it.each([
      ['opens it when it is still open', [{ id: 'newest' }, { id: 'last-shown' }], undefined, 'last-shown'],
      ['opens the first thread when it was archived since', [{ id: 'newest' }, { id: 'last-shown', archivedAt: '2026-11-20T00:00:00Z' }], undefined, 'newest'],
      ['opens the first thread when it was deleted since', [{ id: 'newest' }], undefined, 'newest'],
      ['opens the first thread rather than a subagent', [{ id: 'newest' }, { id: 'parent' }, subagent('last-shown', 'parent')], undefined, 'newest'],
      ['keeps the selection the window restored itself', [{ id: 'newest' }, { id: 'last-shown' }, { id: 'restored' }], 'restored', 'restored'],
      // An incognito chat left over from a crash waits for the service's startup pass to delete it: never reopened.
      ['opens the first thread that is not incognito, never an incognito chat', [{ id: 'newest', incognito: true }, { id: 'next' }, { id: 'last-shown', incognito: true }], undefined, 'next'],
      // A window that still shows one (the service restarted under it) keeps it.
      ['keeps an incognito chat the window still shows', [{ id: 'newest' }, { id: 'shown', incognito: true }], 'shown', 'shown']
    ])('the thread shown last time: %s', async (_case, threads, saved, expected) => {
      expect(await selectFrom(threads, saved, 'last-shown')).toBe(expected)
    })
  })

  // The window leaves an incognito chat (the blank new chat, `threads:showNone`) while a bootstrap still waits for the
  // thread list: the bootstrap, finishing late, reads the cleared selection and never takes the chat back, so the
  // service still deletes it (#3164). A reload keeps the selection, and the new page shows that chat again.
  it('finishing after the window left an incognito chat, never selects or focuses it again', async () => {
    const list = deferred<{ threads: unknown[] }>()
    const gui = controller()
    gui.request.mockImplementation(async (method: string) => {
      if (method === 'threads.list') return list.promise
      if (method === 'projects.list') return { projects: [] }
      return {}
    })
    const state = new PresentationState()
    state.setActiveThreadId('inc')
    const selected: unknown[] = []
    const boot = bootstrapPresentation(gui as unknown as GuiMmsController, state, (channel, data) => {
      if (channel === 'thread:selected') selected.push((data as { id: unknown }).id)
    }, { preferThreadId: 'inc' })
    // The window shows the blank new chat.
    state.setActiveThreadId(null)
    list.resolve({ threads: [{ id: 'inc', incognito: true, localOnly: true }, { id: 'other' }] })
    await boot
    expect(selected).toEqual(['other'])
    expect(state.getActiveThreadId()).toBe('other')
    const focused = gui.request.mock.calls.filter(([method, params]) => method === 'threads.focus' && (params as { focused?: boolean }).focused === true)
    expect(focused.map(([, params]) => (params as { threadId: string }).threadId)).toEqual(['other'])
  })

  it('does not overwrite a manual selection while restoration is in flight', async () => {
    const pending = deferred<typeof snapshot>()
    const requested = deferred<void>()
    const gui = controller(vi.fn(() => { requested.resolve(); return pending.promise }))
    const state = new PresentationState()
    const broadcast = vi.fn()
    const onTurnSnapshot = vi.fn()
    const boot = bootstrapPresentation(gui as unknown as GuiMmsController, state, broadcast, { onTurnSnapshot })
    await requested.promise
    state.setActiveThreadId('manually-selected')
    pending.resolve(snapshot)
    await boot
    expect(state.getActiveThreadId()).toBe('manually-selected')
    expect(broadcast.mock.calls.some(([channel]) => channel === 'thread:view')).toBe(false)
    expect(onTurnSnapshot).not.toHaveBeenCalled()
  })

  it('preserves a newly created manual selection that was absent from the initial list', async () => {
    const pending = deferred<{ threads: { id: string }[] }>()
    const gui = controller()
    gui.request.mockImplementation((method) => method === 'threads.list' ? pending.promise : Promise.resolve({ projects: [] }))
    const state = new PresentationState()
    const boot = bootstrapPresentation(gui as unknown as GuiMmsController, state, vi.fn())
    state.setActiveThreadId('new-manual-thread')
    pending.resolve({ threads: [{ id: 'existing' }] })
    await boot
    expect(state.getActiveThreadId()).toBe('new-manual-thread')
    expect(gui.snapshotThread).toHaveBeenCalledWith('new-manual-thread')
  })

  it('discards old-profile snapshots after the window binding changes', async () => {
    const pending = deferred<typeof snapshot>()
    const requested = deferred<void>()
    const gui = controller(vi.fn(() => { requested.resolve(); return pending.promise }))
    const broadcast = vi.fn()
    let current = true
    const boot = bootstrapPresentation(gui as unknown as GuiMmsController, new PresentationState(), broadcast, { isCurrent: () => current })
    await requested.promise
    current = false
    broadcast.mockClear()
    pending.resolve(snapshot)
    await boot
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('opens on a thread of an offline computer, telling the window its transcript could not be read', async () => {
    const remote = 'nod_0123456789abcdefghjkmnpqrs:thr_far'
    const offline = new MmsProtocolError('computer_offline', 'Laptop is offline.')
    const gui = controller(vi.fn(async () => { throw offline }))
    gui.request.mockImplementation(async (method: string) => method === 'threads.list' ? { threads: [{ id: 'local' }, { id: remote }] } : method === 'projects.list' ? { projects: [] } : undefined)
    const state = new PresentationState()
    const sent: Array<[string, unknown]> = []
    await bootstrapPresentation(gui as unknown as GuiMmsController, state, (channel, data) => { sent.push([channel, data]) }, { preferThreadId: remote })
    expect(state.getActiveThreadId()).toBe(remote)
    expect(sent.map(([channel]) => channel)).toEqual(['projects:updated', 'threads:updated', 'thread:selected', 'thread:view-failed'])
    // The window gets the failure's kind with its words, so it says why without reading them.
    expect(sent.at(-1)?.[1]).toEqual({ threadId: remote, reason: 'Laptop is offline.', kind: 'offline' })
  })

  it('still rejects a computer error for a thread of this computer', async () => {
    const gui = controller(vi.fn(async () => { throw new MmsProtocolError('computer_offline', 'Laptop is offline.') }))
    await expect(bootstrapPresentation(gui as unknown as GuiMmsController, new PresentationState(), vi.fn())).rejects.toThrow('Laptop is offline.')
  })

  it('rejects restoration failures so the renderer can offer a retry', async () => {
    const gui = controller(vi.fn(async () => { throw new Error('Disconnected') }))
    await expect(bootstrapPresentation(gui as unknown as GuiMmsController, new PresentationState(), vi.fn())).rejects.toThrow('Disconnected')
  })
})
