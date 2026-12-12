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

const notice = () => host.querySelector<HTMLElement>('.composer-notice')
const title = () => notice()?.querySelector('.composer-notice-title')?.textContent
const detail = () => notice()?.querySelector('.composer-notice-detail')?.textContent
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.composer-notice button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name)
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

describe('the notice of a folder Git refuses because another account owns it', () => {
  it('says so and shows the command that trusts the folder, with the full wording on hover', () => {
    expect(title()).toBe("Git doesn't trust this project's folder")
    expect(detail()).toBe('git config --global --add safe.directory C:/Users/me/Documents/Projects/repo')
    const hover = notice()?.querySelector('.composer-notice-text')?.getAttribute('title') ?? ''
    expect(hover).toContain("Couldn't create the worktree: Git doesn't trust the project's folder.")
    expect(hover).toContain(`Git said: ${dubious.detail}`)
    expect(hover).toContain('Another account owns C:/Users/me/Documents/Projects/repo')
  })

  it('copies the command when asked, and runs nothing', async () => {
    act(() => button('Copy the command that trusts this folder')!.click())
    await flush()
    expect(writeText).toHaveBeenCalledWith('git config --global --add safe.directory C:/Users/me/Documents/Projects/repo')
    expect(button('Copied')).toBeDefined()
    expect(retrySetup).not.toHaveBeenCalled()
    expect(trustSetupFolder).not.toHaveBeenCalled()
  })

  it('asks for Trust folder and retry, which trusts the folder and then sends the message again', async () => {
    const trust = button('Trust folder and retry')!
    expect(trust.className).toContain('primary')
    expect(trust.getAttribute('title')).toBe('Adds C:/Users/me/Documents/Projects/repo to safe.directory in your global Git config, then sends the same message again')
    act(() => trust.click())
    await flush()
    await flush()
    expect(trustSetupFolder).toHaveBeenCalledWith('t', at)
    expect(retrySetup).toHaveBeenCalledWith('t')
    expect(trustSetupFolder.mock.invocationCallOrder[0]).toBeLessThan(retrySetup.mock.invocationCallOrder[0]!)
  })

  it('says why trusting failed, and does not retry', async () => {
    trustSetupFolder.mockRejectedValueOnce(new Error("Git couldn't trust C:/Users/me/Documents/Projects/repo: could not lock config file"))
    act(() => button('Trust folder and retry')!.click())
    await flush()
    await flush()
    expect(title()).toMatch(/could not lock config file/)
    expect(retrySetup).not.toHaveBeenCalled()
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

  it('only trusts when the message was not kept', async () => {
    act(() => useAppStore.setState({ threads: [thread({ ...dubious, retryable: false })] }))
    expect(button('Retry')).toBeUndefined()
    act(() => button('Trust this folder')!.click())
    await flush()
    expect(trustSetupFolder).toHaveBeenCalledWith('t', at)
    expect(retrySetup).not.toHaveBeenCalled()
  })

  it('says when Retry failed the same way', async () => {
    act(() => button('Retry')!.click())
    await flush()
    expect(retrySetup).toHaveBeenCalledWith('t')
    act(() => useAppStore.setState({ threads: [thread(undefined)] }))
    act(() => useAppStore.setState({ threads: [thread({ ...dubious, at: '2026-12-06T05:07:00.000Z' })] }))
    expect(title()).toBe("Failed again. Git doesn't trust this project's folder")
  })
  it('says Failed again after an update, when the retried failure has the new reason for the same Git error', async () => {
    // `dubious` was stored with the generic reason; the retry's failure gets the ownership reason.
    act(() => button('Retry')!.click())
    await flush()
    act(() => useAppStore.setState({ threads: [thread(undefined)] }))
    act(() => useAppStore.setState({ threads: [thread({ ...dubious, reason: "Couldn't create the worktree: Git doesn't trust the project's folder.", at: '2026-12-06T05:07:00.000Z' })] }))
    expect(title()).toBe("Failed again. Git doesn't trust this project's folder")
  })

  it('names the shell the command is written for', () => {
    expect(notice()?.querySelector('.composer-notice-text')?.getAttribute('title')).toContain('press Trust folder and retry, or run once in PowerShell:')
  })
})

describe('the notice of any other setup failure', () => {
  it('shows what Git said on the line, with Copy', async () => {
    const failure: ThreadSetupFailure = { reason: "Couldn't set up this thread's worktree.", detail: 'fatal: something unexpected', at, retryable: true }
    act(() => useAppStore.setState({ threads: [thread(failure)] }))
    expect(title()).toBe("Couldn't set up this thread's worktree.")
    expect(detail()).toBe('fatal: something unexpected')
    act(() => button('Copy what Git said')!.click())
    await flush()
    expect(writeText).toHaveBeenCalledWith('fatal: something unexpected')
    expect(button('Trust folder and retry')).toBeUndefined()
  })

  it('does not say Retry failed again when it failed for a new reason', async () => {
    act(() => useAppStore.setState({ threads: [thread({ reason: "Couldn't set up this thread's worktree.", detail: 'fatal: first', at, retryable: true })] }))
    act(() => button('Retry')!.click())
    await flush()
    act(() => useAppStore.setState({ threads: [thread(undefined)] }))
    act(() => useAppStore.setState({ threads: [thread({ reason: "Couldn't set up this thread's worktree.", detail: 'fatal: second', at: '2026-12-06T05:07:00.000Z', retryable: true })] }))
    expect(title()).toBe("Couldn't set up this thread's worktree.")
  })

  it('shows no detail and no Copy when Git said nothing', () => {
    act(() => useAppStore.setState({ threads: [thread({ reason: "Couldn't create the worktree: the disk is full.", at, retryable: false })] }))
    expect(detail()).toBeUndefined()
    expect(host.querySelectorAll('.composer-notice button')).toHaveLength(0)
  })
})
