// @vitest-environment jsdom
/**
 * A thread its agent asked to archive at the end of its turn, kept open because it still runs something
 * (`Thread.archiveKept`): the composer's dock says what, Stop and archive archives it anyway (with `force`, which stops
 * it), and Dismiss asks the computer that runs it to forget the notice.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ArchiveKeptNotice } from '../../src/renderer/chat/components/ArchiveKeptNotice'
import { ComposerNoticeProvider, ComposerNoticeSlot } from '../../src/renderer/components/ComposerNotice'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = '2026-11-28T10:00:00.000Z'
const kept = {
  at,
  blockers: [
    { kind: 'command' as const, label: 'npm test' },
    { kind: 'provider' as const, label: 'Background work' }
  ]
}
const thread = (over: Partial<Thread> = {}): Thread =>
  ({ id: 'k', name: 'Run the suite', projectId: 'p', createdAt: at, updatedAt: at, startedAt: at, order: 0, archiveKept: kept, ...over }) as Thread

const original = Object.fromEntries((['projects', 'threads', 'activeThreadId'] as const).map((key) => [key, useAppStore.getState()[key]]))
let host: HTMLDivElement
let root: Root
let archive: ReturnType<typeof vi.fn>
let request: ReturnType<typeof vi.fn>

beforeEach(() => {
  archive = vi.fn(async () => thread({ archivedAt: at, archiveKept: undefined }))
  request = vi.fn(async () => ({ thread: thread({ archiveKept: undefined }) }))
  ;(window as unknown as { mousse: unknown }).mousse = { threads: { archive, select: vi.fn(async () => undefined) }, platformRequest: { request } }
  useAppStore.setState({ projects: [], threads: [thread()], activeThreadId: 'k' })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(createElement(ComposerNoticeProvider, null, createElement(ComposerNoticeSlot), createElement(ArchiveKeptNotice, { threadId: 'k' }))))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(original)
})

const notice = () => host.querySelector<HTMLElement>('.composer-notice')
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.composer-notice button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name)!
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

describe('the notice of an archive that was kept', () => {
  it('names the first thing that still runs, counts the rest, and lists them all on hover', () => {
    expect(notice()?.querySelector('.composer-notice-title')?.textContent).toBe('Not archived: npm test is still running')
    expect(notice()?.querySelector('.composer-notice-detail')?.textContent).toBe('and 1 more')
    expect(notice()?.querySelector('.composer-notice-text')?.getAttribute('title')).toBe('Archiving would stop:\n- npm test\n- Background work')
  })

  it('Stop and archive archives the thread with force, which stops what it runs', async () => {
    act(() => button('Stop and archive').click())
    await flush()
    expect(archive).toHaveBeenCalledWith('k', true, { force: true })
  })

  it('Dismiss asks the computer that runs the thread to forget it, and the notice goes', async () => {
    act(() => button('Dismiss').click())
    await flush()
    expect(request).toHaveBeenCalledWith('threads.dismissArchiveKept', { threadId: 'k' })
    expect(notice()).toBeNull()
    expect(archive).not.toHaveBeenCalled()
  })

  it('shows nothing for a thread whose archive was not kept', () => {
    act(() => useAppStore.setState({ threads: [thread({ archiveKept: undefined })] }))
    expect(notice()).toBeNull()
  })
})
