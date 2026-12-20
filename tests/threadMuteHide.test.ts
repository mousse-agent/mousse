// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  HIDE_DURATION_PRESETS,
  hideRefusal,
  hideUntilAfter,
  hideUntilLabel,
  isThreadUserHidden,
  parseThreadHide
} from '../src/shared/threadHide'
import { ThreadHideService } from '../src/mms/lifecycle/ThreadHideService'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { ThreadsContextMenu } from '../src/renderer/components/ThreadsContextMenu'
import type { Thread } from '../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('threadHide helpers', () => {
  const now = Date.parse('2026-12-20T12:00:00.000Z')

  it('defines the four exact presets', () => {
    expect(HIDE_DURATION_PRESETS.map((p) => [p.id, p.label])).toEqual([
      ['1h', 'For 1 hour'],
      ['4h', 'For 4 hours'],
      ['1d', 'For 1 day'],
      ['1w', 'For 1 week']
    ])
  })

  it('validates hideRefusal bounds and extra keys', () => {
    expect(hideRefusal({ mode: 'forever' }, now)).toBeUndefined()
    expect(hideRefusal({ mode: 'until_reply' }, now)).toBeUndefined()
    expect(hideRefusal(hideUntilAfter(60 * 60 * 1000, now), now)).toBeUndefined()
    expect(hideRefusal({ mode: 'forever', extra: true }, now)).toBeDefined()
    expect(hideRefusal({ mode: 'until_reply', until: new Date(now + 3600_000).toISOString() }, now)).toBeDefined()
    expect(hideRefusal({ mode: 'until', until: new Date(now + 30_000).toISOString() }, now)).toBeDefined()
    expect(hideRefusal({ mode: 'until', until: new Date(now + 400 * 86_400_000).toISOString() }, now)).toBeDefined()
    expect(hideRefusal({ mode: 'until', until: 'not-a-date' }, now)).toBeDefined()
    expect(hideRefusal({ mode: 'unknown' }, now)).toBeDefined()
  })

  it('checks isThreadUserHidden and formats labels', () => {
    expect(isThreadUserHidden({}, now)).toBe(false)
    expect(isThreadUserHidden({ hide: { mode: 'forever' } }, now)).toBe(true)
    expect(isThreadUserHidden({ hide: { mode: 'until_reply' } }, now)).toBe(true)
    expect(isThreadUserHidden({ hide: { mode: 'until', until: new Date(now + 3 * 3600_000).toISOString() } }, now)).toBe(true)
    expect(isThreadUserHidden({ hide: { mode: 'until', until: new Date(now - 1000).toISOString() } }, now)).toBe(false)

    expect(hideUntilLabel({ mode: 'forever' }, now)).toBe('Hidden')
    expect(hideUntilLabel({ mode: 'until_reply' }, now)).toBe('Hidden until reply')
    expect(hideUntilLabel({ mode: 'until', until: new Date(now + 3 * 3600_000).toISOString() }, now)).toBe('Hidden for 3h')
    expect(parseThreadHide({ mode: 'until', until: '2027-01-01T00:00:00.000Z' })).toEqual({
      mode: 'until',
      until: '2027-01-01T00:00:00.000Z'
    })
    expect(parseThreadHide({ mode: 'forever', extra: 1 })).toBeUndefined()
  })
})

describe('ThreadHideService', () => {
  it('clears expired until hides on start and schedules earliest upcoming wake', () => {
    const now = Date.parse('2026-12-20T12:00:00.000Z')
    let threads: Thread[] = [
      { id: 'expired', name: 'A', createdAt: '', updatedAt: '', order: 0, hide: { mode: 'until', until: new Date(now - 5000).toISOString() } },
      { id: 'soon', name: 'B', createdAt: '', updatedAt: '', order: 0, hide: { mode: 'until', until: new Date(now + 10_000).toISOString() } },
      { id: 'reply', name: 'C', createdAt: '', updatedAt: '', order: 0, hide: { mode: 'until_reply' } },
      { id: 'forever', name: 'D', createdAt: '', updatedAt: '', order: 0, hide: { mode: 'forever' } }
    ]
    let scheduledDelay = -1
    let scheduledRun: (() => void) | undefined
    let clock = now
    const woke: string[][] = []
    const service = new ThreadHideService({
      listThreads: () => threads,
      unhide: (id) => {
        threads = threads.map((t) => (t.id === id ? { ...t, hide: undefined } : t))
      },
      onWoke: (ids) => woke.push([...ids]),
      now: () => clock,
      timers: {
        setTimeout: (run, ms) => {
          scheduledRun = run
          scheduledDelay = ms
          return 1
        },
        clearTimeout: () => {}
      }
    })

    service.start()
    expect(woke).toEqual([['expired']])
    expect(threads.find((t) => t.id === 'expired')?.hide).toBeUndefined()
    expect(threads.find((t) => t.id === 'soon')?.hide).toBeDefined()
    expect(threads.find((t) => t.id === 'reply')?.hide).toEqual({ mode: 'until_reply' })
    expect(threads.find((t) => t.id === 'forever')?.hide).toEqual({ mode: 'forever' })
    expect(scheduledDelay).toBe(10_000)

    clock = now + 10_000
    scheduledRun?.()
    expect(woke).toEqual([['expired'], ['soon']])
    expect(threads.find((t) => t.id === 'soon')?.hide).toBeUndefined()
  })
})

describe('ThreadDataStore mute and hide persistence', () => {
  it('persists muted and hide without changing updatedAt, and clears bot hidden on unhide', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-mute-hide-'))
    tempDirs.push(dir)
    const projects = new ProjectManager(dir)
    const store = new ThreadDataStore(projects, dir, { profileId: 'p1' })
    const created = store.createThread('Test thread', undefined, undefined, { hidden: true })
    const initialUpdatedAt = created.updatedAt

    const muted = store.setThreadMuted(created.id, true)
    expect(muted.muted).toBe(true)
    expect(muted.updatedAt).toBe(initialUpdatedAt)

    const hide = { mode: 'until_reply' as const }
    const hidden = store.setThreadHide(created.id, hide)
    expect(hidden.hide).toEqual(hide)
    expect(hidden.updatedAt).toBe(initialUpdatedAt)

    store.flushStandaloneIndex()
    const reloaded = new ThreadDataStore(new ProjectManager(dir), dir, { profileId: 'p1' }).getThread(created.id)
    expect(reloaded?.muted).toBe(true)
    expect(reloaded?.hide).toEqual(hide)
    expect(reloaded?.hidden).toBe(true)

    const unhidden = store.setThreadHide(created.id, null, { clearBotHidden: true })
    expect(unhidden.hide).toBeUndefined()
    expect(unhidden.hidden).toBeUndefined()
    store.setThreadMuted(created.id, false)
    store.flushStandaloneIndex()
    expect(new ThreadDataStore(new ProjectManager(dir), dir, { profileId: 'p1' }).getThread(created.id)?.muted).toBeUndefined()
  })
})

describe('threads.setMute and threads.setHide RPC handlers', () => {
  it('validates params, rejects subagents and archived threads, and clears bot hidden on unhide', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-mute-hide-rpc-'))
    tempDirs.push(dir)
    const projects = new ProjectManager(dir)
    const store = new ThreadDataStore(projects, dir, { profileId: 'p1' })
    const root = store.createThread('Root', undefined, undefined, { hidden: true })
    const subagent = store.createThread('Helper', undefined, undefined, {
      lineage: { parentThreadId: root.id, rootThreadId: root.id, relationship: 'subagent' }
    })
    const archived = store.createThread('Old', undefined, undefined)
    store.setThreadArchived(archived.id, true)
    const rescheduled = vi.fn()
    const emitted: string[] = []
    const ctx = {
      mms: { threads: store, threadHide: { reschedule: rescheduled } },
      connection: { clientType: 'gui' },
      emitEvent: (type: string) => emitted.push(type)
    } as unknown as HandlerContext

    await expect(dispatchMethod(ctx, 'threads.setMute', { threadId: root.id, muted: 'yes' })).rejects.toMatchObject({ code: 'invalid_params' })
    const muted = (await dispatchMethod(ctx, 'threads.setMute', { threadId: root.id, muted: true })) as { thread: Thread }
    expect(muted.thread.muted).toBe(true)

    await expect(dispatchMethod(ctx, 'threads.setHide', { threadId: subagent.id, hide: { mode: 'forever' } })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(dispatchMethod(ctx, 'threads.setHide', { threadId: archived.id, hide: { mode: 'forever' } })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(dispatchMethod(ctx, 'threads.setHide', { threadId: root.id, hide: { mode: 'until', until: 'bad' } })).rejects.toMatchObject({ code: 'invalid_params' })

    const hidden = (await dispatchMethod(ctx, 'threads.setHide', { threadId: root.id, hide: { mode: 'until_reply' } })) as { thread: Thread }
    expect(hidden.thread.hide).toEqual({ mode: 'until_reply' })
    expect(rescheduled).toHaveBeenCalledTimes(1)

    const unhidden = (await dispatchMethod(ctx, 'threads.setHide', { threadId: root.id, hide: null })) as { thread: Thread }
    expect(unhidden.thread.hide).toBeUndefined()
    expect(unhidden.thread.hidden).toBeUndefined()
    expect(emitted).toContain('threads.updated')
  })
})

function renderMenu(props: Parameters<typeof ThreadsContextMenu>[0]): { text: string; cleanup: () => void } {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => {
    root.render(createElement(ThreadsContextMenu, props))
  })
  const text = document.body.textContent ?? ''
  return {
    text,
    cleanup: () => {
      act(() => root.unmount())
      host.remove()
    }
  }
}

describe('ThreadsContextMenu mute and hide items', () => {
  const noop = vi.fn()

  it('renders Mute, Hide trigger, and Unhide when hidden', () => {
    const { text, cleanup } = renderMenu({
      x: 0,
      y: 0,
      target: {
        type: 'thread',
        id: 't1',
        name: 'Thread',
        pinned: false,
        muted: false,
        hide: { mode: 'forever' },
        canHide: true
      },
      onClose: noop,
      onPin: noop,
      onArchive: noop,
      onRegenerateTitle: noop,
      onRename: noop,
      onRemove: noop,
      onMute: noop,
      onHide: noop
    })
    try {
      expect(text).toContain('Mute')
      expect(text).toContain('Hide')
      expect(text).toContain('Unhide')
    } finally {
      cleanup()
    }
  })

  it('renders Unmute when muted and hides Mute/Hide on archived threads', () => {
    const muted = renderMenu({
      x: 0,
      y: 0,
      target: { type: 'thread', id: 't1', name: 'Thread', pinned: false, muted: true, canHide: true },
      onClose: noop,
      onPin: noop,
      onArchive: noop,
      onRegenerateTitle: noop,
      onRename: noop,
      onRemove: noop,
      onMute: noop,
      onHide: noop
    })
    try {
      expect(muted.text).toContain('Unmute')
      expect(muted.text).not.toContain('Unhide')
    } finally {
      muted.cleanup()
    }

    const archived = renderMenu({
      x: 0,
      y: 0,
      target: { type: 'thread', id: 't1', name: 'Thread', pinned: false, archived: true, canHide: true },
      onClose: noop,
      onPin: noop,
      onArchive: noop,
      onRegenerateTitle: noop,
      onRename: noop,
      onRemove: noop,
      onMute: noop,
      onHide: noop
    })
    try {
      expect(archived.text).not.toContain('Mute')
      expect(archived.text).not.toContain('Hide')
    } finally {
      archived.cleanup()
    }
  })
})
