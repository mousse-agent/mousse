// @vitest-environment jsdom
import { act, createElement, Fragment, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ComposerNoticeProvider, ComposerNoticeSlot } from '../../src/renderer/components/ComposerNotice'
import { PendingChangesNotice } from '../../src/renderer/components/PendingChangesNotice'
import type { PendingChangesDetails } from '../../src/shared/workspace'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const toasts: Array<{ message?: string; detail?: string }> = []
vi.mock('../../src/renderer/components/ui/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/components/ui/Toast')>()),
  showToast: (input: (typeof toasts)[number]) => { toasts.push(input); return toasts.length }
}))

let root: Root
let host: HTMLElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

const title = () => host.querySelector('.composer-notice-title')?.textContent
const byName = (scope: ParentNode, name: string) => Array.from(scope.querySelectorAll<HTMLButtonElement>('button'))
  .find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent) === name)
const render = (...children: ReactNode[]) => act(() => root.render(
  createElement(ComposerNoticeProvider, null, createElement(Fragment, null, createElement(ComposerNoticeSlot), ...children))
))

describe('Discard from a notice', () => {
  const details: PendingChangesDetails = { label: 'Thread workspace', path: '/w', files: ['a.ts', 'b.ts', 'c.ts'], count: 3, conflict: true, operation: 'merge', discard: true }

  it('Discard drops the changes in one click, says a copy is kept, and retries', async () => {
    toasts.length = 0
    const notice = 'A copy is kept for 7 days as refs/x. To bring a file back exactly as it was, run in /w: git restore --source=refs/x -- a.ts.'
    const discardPendingChanges = vi.fn(async () => ({ backupRef: 'refs/x', notice }))
    ;(window as unknown as { mousse: unknown }).mousse = { workspace: { discardPendingChanges } }
    const onResolved = vi.fn()
    render(createElement(PendingChangesNotice, { key: 'changes', threadId: 't1', message: 'Thread workspace /w has a merge in progress.', details, onResolved }))
    expect(title()).toBe('Thread workspace /w has a merge in progress.')

    await act(async () => { byName(host, 'Discard')!.click(); await Promise.resolve() })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(discardPendingChanges).toHaveBeenCalledExactlyOnceWith('t1')
    expect(toasts.at(-1)).toEqual({ message: 'Discarded · copy kept', detail: notice })
    expect(onResolved).toHaveBeenCalledTimes(1)
  })

  it('names the files that changed after Discard was pressed, and keeps Discard offered', async () => {
    const discardPendingChanges = vi.fn(async () => ({ backupRef: 'refs/x', notice: '', left: 'a.ts changed while discarding. It was left as it is.' }))
    ;(window as unknown as { mousse: unknown }).mousse = { workspace: { discardPendingChanges } }
    const onResolved = vi.fn()
    render(createElement(PendingChangesNotice, { key: 'changes', threadId: 't1', message: 'Conflict.', details, onResolved }))
    await act(async () => { byName(host, 'Discard')!.click(); await Promise.resolve() })
    expect(title()).toBe('a.ts changed while discarding. It was left as it is.')
    expect(byName(host, 'Discard')).toBeDefined()
    expect(onResolved).not.toHaveBeenCalled()
  })
})
