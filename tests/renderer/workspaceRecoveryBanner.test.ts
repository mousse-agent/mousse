// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recoveryOf, WorkspaceRecoveryBanner, WorkspaceRecoveryBannerView, type WorkspaceRecoveryBannerViewProps } from '../../src/renderer/chat/components/WorkspaceRecoveryBanner'
import type { WorkspaceRecovery } from '../../src/shared/workspace'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const paused: WorkspaceRecovery = { kind: 'paused', reason: "error: Entry 'value.txt' not uptodate. Cannot merge.", operationId: 'undo-1', operationType: 'undo' }
const merge: WorkspaceRecovery = {
  kind: 'merge',
  reason: 'A merge from an earlier version of Mousse is still in progress in /work/app. Abort it, or finish it with Git.',
  folder: '/work/app', operationId: 'old-publish', operationType: 'publish'
}
const publish: WorkspaceRecovery = { kind: 'publish', reason: 'A Publish did not finish.', operationId: 'publish-1', operationType: 'publish' }

let root: Root
let host: HTMLElement
const mousse = { workspace: { getStatus: vi.fn() }, operations: { recover: vi.fn(), abort: vi.fn() } }

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mousse.workspace.getStatus.mockReset()
  mousse.operations.recover.mockReset()
  mousse.operations.abort.mockReset()
  ;(window as unknown as { mousse: unknown }).mousse = mousse
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

const text = () => host.textContent ?? ''
const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
const click = (target: Element) => act(() => { (target as HTMLElement).click() })
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

function view(recovery: WorkspaceRecovery, patch: Partial<WorkspaceRecoveryBannerViewProps> = {}) {
  const props: WorkspaceRecoveryBannerViewProps = { recovery, busy: null, error: null, onRecover: vi.fn(), onAbort: vi.fn(), ...patch }
  act(() => root.render(createElement(WorkspaceRecoveryBannerView, props)))
  return props
}

describe('the workspace recovery banner', () => {
  it('waits for a running turn and says so, instead of pressing into it', () => {
    const props = view(paused, { turnRunning: true })
    expect(text()).toContain('Waiting for the current turn to finish.')
    expect(buttons()[0].getAttribute('aria-disabled')).toBe('true')
    click(buttons()[0])
    expect(props.onRecover).not.toHaveBeenCalled()
  })
})

describe('reading the recovery of a workspace status', () => {
  it('keeps the kind, the reason, the operation and the folder, and ignores anything malformed', () => {
    expect(recoveryOf({ recovery: paused })).toEqual(paused)
    expect(recoveryOf({ recovery: merge })).toEqual(merge)
    expect(recoveryOf({ recovery: publish })).toEqual(publish)
    // A merge without the operation to abort cannot offer its button.
    expect(recoveryOf({ recovery: { kind: 'merge', reason: 'x' } })).toBeUndefined()
    // A kind this build does not know, or none, is a notice: said, never acted on, and not a pause.
    expect(recoveryOf({ recovery: { kind: 'quarantine', reason: 'x', operationId: 'op' } })).toEqual({ kind: 'notice', reason: 'x' })
    expect(recoveryOf({ recovery: { reason: 'x', branch: { expected: 'a', actual: 'b' } } })).toEqual({ kind: 'notice', reason: 'x' })
    expect(recoveryOf({ recovery: { operationId: 'x' } })).toBeUndefined()
    expect(recoveryOf({ metadata: {} })).toBeUndefined()
    expect(recoveryOf(null)).toBeUndefined()
  })
})

describe('the banner of a thread', () => {
  it('aborts a left merge with one press, by its operation, then goes away', async () => {
    mousse.workspace.getStatus.mockResolvedValueOnce({ recovery: merge }).mockResolvedValue({ metadata: { lifecycle: 'ready' } })
    mousse.operations.abort.mockResolvedValue({ ok: true })
    act(() => root.render(createElement(WorkspaceRecoveryBanner, { threadId: 't1' })))
    await settle()
    click(buttons()[0])
    await settle()
    await settle()
    expect(mousse.operations.abort).toHaveBeenCalledExactlyOnceWith({ threadId: 't1', operationId: 'old-publish' })
    expect(mousse.operations.recover).not.toHaveBeenCalled()
    expect(host.querySelector('.chat-workspace-recovery')).toBeNull()
  })
})
