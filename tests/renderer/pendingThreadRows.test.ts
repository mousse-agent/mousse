// @vitest-environment jsdom
/**
 * A send that starts a thread lists its sidebar row at once (`lib/pendingThreadRows`): named from the prompt, Working
 * and open, before the service has made the thread. The thread's own row takes its place without a second row, a move
 * or a remount, whichever comes first of the service's answer and a pushed list, and a send that stops takes it away.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const actions = vi.hoisted(() => ({
  selectThread: vi.fn(async () => undefined),
  createAndSelectThread: vi.fn(async () => undefined),
  createAndSelectProjectThread: vi.fn(async () => undefined)
}))
vi.mock('../../src/renderer/lib/threadActions', () => actions)
vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useReadAloudStore } = await import('../../src/renderer/readAloud/readAloudStore')
const {
  addPendingThreadRow, claimPendingThreadRow, dropPendingThreadRows, holdNewChat, pendingThreadRow, pruneRowKeys, servedPendingRows, typedAfterSend, usePendingThreadRows, withPendingRows
} = await import('../../src/renderer/lib/pendingThreadRows')

const at = '2026-11-05T10:00:00.000Z'
const thread = (id: string, name: string, over: Partial<Thread> = {}): Thread =>
  ({ id, name, createdAt: at, updatedAt: at, order: 0, startedAt: at, projectId: 'p1', ...over })

const listed = [thread('a', 'Fix tests', { order: -1 }), thread('b', 'Ship it', { order: -2 })]
const now = Date.parse('2026-11-05T11:00:00.000Z')

describe('the hold on a new chat', () => {
  it('lets one preparation hold a chat at a time, and each release only its own hold', () => {
    const first = holdNewChat('default', 'd1')!
    expect(first).toBeTypeOf('function')
    expect(holdNewChat('default', 'd1')).toBeNull()
    expect(holdNewChat('default', 'd2')).not.toBeNull()
    first()
    const second = holdNewChat('default', 'd1')!
    // A stale release from the first holder leaves the second hold in place.
    first()
    expect(holdNewChat('default', 'd1')).toBeNull()
    second()
    expect(holdNewChat('default', 'd1')).not.toBeNull()
  })
})
