// @vitest-environment jsdom
/**
 * A thread whose worktree could not be set up (`Thread.setupFailure`): the composer's notice shows what Git said on the
 * line, not only in the tooltip, and for a folder Git refuses because another account owns it, the command that trusts
 * it, with Copy, and Trust folder and retry, which runs it for them (it changes their global Git config, so only when
 * pressed) and then sends the kept message again.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SetupFailureNotice } from '../../src/renderer/chat/components/SetupFailureNotice'
import { ComposerNoticeProvider, ComposerNoticeSlot } from '../../src/renderer/components/ComposerNotice'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Thread, ThreadSetupFailure } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = '2026-12-06T05:06:16.103Z'
const dubious: ThreadSetupFailure = {
  // As recorded before Mousse knew this case: the generic reason, with Git's words in the detail.
  reason: "Couldn't set up this thread's worktree.",
  detail: "fatal: detected dubious ownership in repository at 'C:/Users/me/Documents/Projects/repo'",
  at,
  retryable: true
}
const thread = (setupFailure: ThreadSetupFailure | undefined): Thread =>
  ({ id: 't', name: 'New Chat', projectId: 'p', createdAt: at, updatedAt: at, startedAt: at, order: 0, setupFailure }) as Thread

const original = Object.fromEntries((['projects', 'threads', 'activeThreadId'] as const).map((key) => [key, useAppStore.getState()[key]]))
let host: HTMLDivElement
let root: Root
let retrySetup: ReturnType<typeof vi.fn>
let trustSetupFolder: ReturnType<typeof vi.fn>
let writeText: ReturnType<typeof vi.fn>

beforeEach(() => {
  retrySetup = vi.fn(async () => ({}))
  trustSetupFolder = vi.fn(async () => ({ path: 'C:/Users/me/Documents/Projects/repo', added: true }))
  writeText = vi.fn(async () => undefined)
  ;(window as unknown as { mousse: unknown }).mousse = { orchestrator: { retrySetup, trustSetupFolder } }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  useAppStore.setState({ projects: [], threads: [thread(dubious)], activeThreadId: 't' })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(createElement(ComposerNoticeProvider, null, createElement(ComposerNoticeSlot), createElement(SetupFailureNotice, { threadId: 't' }))))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(original)
})

const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.composer-notice button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name)
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

describe('the notice of a folder Git refuses because another account owns it', () => {
  it('copies the command when asked, and runs nothing', async () => {
    act(() => button('Copy the command that trusts this folder')!.click())
    await flush()
    expect(writeText).toHaveBeenCalledWith('git config --global --add safe.directory C:/Users/me/Documents/Projects/repo')
    expect(button('Copied')).toBeDefined()
    expect(retrySetup).not.toHaveBeenCalled()
    expect(trustSetupFolder).not.toHaveBeenCalled()
  })

  it('does not retry when the thread failed again while trusting', async () => {
    trustSetupFolder.mockImplementationOnce(async () => {
      // Another window sent a new message meanwhile, and its setup failed too.
      useAppStore.setState({ threads: [thread({ ...dubious, at: '2026-12-06T05:09:00.000Z' })] })
      return { path: 'C:/Users/me/Documents/Projects/repo', added: true }
    })
    act(() => button('Trust folder and retry')!.click())
    await flush()
    await flush()
    expect(trustSetupFolder).toHaveBeenCalledWith('t', at)
    expect(retrySetup).not.toHaveBeenCalled()
  })
})
