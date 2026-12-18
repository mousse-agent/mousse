// @vitest-environment jsdom
/**
 * Copy link and a click on a reference link in the window (`docs/plans/computer-ids.md`, slice 6): the copied link is
 * the service's `cmp_` reference, and a click opens what `resolve` says, or shows its sentence, never "not connected".
 * Old plain and `nod_` links open as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
vi.mock('../../src/renderer/components/ui/Toast', () => ({ showToast: vi.fn() }))

import { showToast } from '../../src/renderer/components/ui/Toast'
import { copyThreadReference } from '../../src/renderer/lib/threadReference'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Thread } from '../../src/shared/types'

const at = '2026-12-15T10:00:00.000Z'
const thread = (id: string): Thread => ({ id, name: `Thread ${id}`, createdAt: at, updatedAt: at, order: 0, startedAt: at })
const PAIRING = `nod_${'p'.repeat(26)}`

let request: ReturnType<typeof vi.fn>
let get: ReturnType<typeof vi.fn>
let written: string[]
const initial = { threads: useAppStore.getState().threads, activeThreadId: useAppStore.getState().activeThreadId }

beforeEach(() => {
  written = []
  request = vi.fn()
  get = vi.fn(async () => null)
  const select = vi.fn(async (threadId: string) => useAppStore.getState().applyThreadView({ threadId, messages: [], agents: [], tasks: [] }))
  ;(window as unknown as { mousse: unknown }).mousse = { threads: { select, get }, platformRequest: { request }, platform: 'linux' }
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { written.push(text) } }, configurable: true })
  useAppStore.setState({ threads: [thread('t1'), thread('t2')], activeThreadId: 't1', sidebarMode: 'projects' })
  vi.mocked(showToast).mockClear()
})
afterEach(() => useAppStore.setState(initial))

describe('Copy link', () => {
  it('names a thread of another computer by the window’s id for it, and keeps the old link when the service can’t say', async () => {
    request.mockRejectedValue(new Error('older service'))
    await copyThreadReference('t9', PAIRING)
    expect(request).toHaveBeenCalledWith('refs.threadLink', { thread: `${PAIRING}:t9` })
    expect(written).toEqual([`mousse://thread/${PAIRING}:t9`])
  })
})
