// @vitest-environment jsdom
/**
 * The island above a thread's composer while it waits on background work (issue #1605): what it shows, what its list
 * holds and what each Stop stops. The data is what the daemon pushes (`thread.backgroundWork`) plus the thread's running subagents.
 */
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { backgroundLines } from '../../src/renderer/components/BackgroundWorkRow'
import { backgroundCounts, type BackgroundWorkItem, type ThreadBackgroundWork } from '../../src/shared/backgroundWork'
import { useAppStore } from '../../src/renderer/stores/appStore'

vi.mock('../../src/renderer/lib/sideThreadActions', () => ({ openSubagentThread: vi.fn(async () => undefined) }))

// The command's colours are a matter of looks (checked in the app); here it shows as plain text.
vi.mock('../../src/renderer/chat/components/agent-elements/code-highlighter', () => ({
  codeHighlighter: { highlight: () => null, getThemes: () => ['github-light', 'github-dark'] }
}))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const item = (id: string, kind: BackgroundWorkItem['kind'], description = id): BackgroundWorkItem => ({
  id, kind, description, startedAt: '2026-11-20T10:00:00.000Z', until: '2026-11-20T10:30:00.000Z'
})
const work = (items: BackgroundWorkItem[], providerWork = false): ThreadBackgroundWork => ({ threadId: 't1', items, providerWork })

describe('the background work line', () => {
  it('leaves out an item of a kind a newer version added, rather than counting it as a monitor', () => {
    const newer = work([item('mon-1', 'command'), { ...item('x-1', 'command'), kind: 'later_kind' as BackgroundWorkItem['kind'] }])
    expect(backgroundCounts(newer, 0)).toMatchObject({ monitors: 1 })
    expect(backgroundLines([], newer, { stopSubagent: vi.fn(), stopItem: vi.fn() }).map((line) => line.key)).toEqual(['mon-1'])
  })
})

describe('the row of a thread of another computer', () => {
  it('reads the picture again when its stream could only say that it changed (too large to send whole)', async () => {
    const { useBackgroundWork } = await import('../../src/renderer/hooks/useBackgroundWork')
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const id = 'nod_0123456789abcdefghjkmnpqrs:t1'
    let push!: (work: ThreadBackgroundWork) => void
    const whole = { ...work([item('mon-1', 'command', 'Watch the build')]), threadId: id }
    const backgroundWork = vi.fn(async () => ({ ...work([]), threadId: id }))
    ;(window as unknown as { mousse: unknown }).mousse = {
      threads: { backgroundWork, onBackgroundWork: (listener: typeof push) => { push = listener; return () => undefined } }
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    function Row() {
      const shown = useBackgroundWork(id)
      return createElement('span', null, shown ? shown.items.map((entry) => entry.description).join(',') : 'unread')
    }
    await act(async () => root.render(createElement(Row)))
    expect(host.textContent).toBe('unread')
    backgroundWork.mockResolvedValueOnce(whole)
    await act(async () => push({ threadId: id, omitted: true } as unknown as ThreadBackgroundWork))
    expect(backgroundWork).toHaveBeenLastCalledWith(id)
    expect(host.textContent).toBe('Watch the build')
    // A whole picture is taken as it comes: nothing runs any more.
    await act(async () => push({ ...work([]), threadId: id }))
    expect(host.textContent).toBe('unread')
    act(() => root.unmount())
    useAppStore.setState({ backgroundWorkByThread: {} })
  })
})
