// @vitest-environment jsdom
/**
 * The Steer block while its steer is held for a running tool (docs/design/steer-and-interruptions.md §2.10): the wait
 * line and its tooltip, Send now, "Sending…" until the steer goes in, a stale click, and a hold that clears or changes.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SteerGroup } from '../../src/renderer/chat/components/agent-elements/steer-group'
import { HeldSteerContext, type HeldSteerState } from '../../src/renderer/chat/components/agent-elements/steer-hold'
import type { HeldSteer } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let steerNow: ReturnType<typeof vi.fn>
let outcome: ((payload: { threadId?: string; requestId: string; outcome: 'applied' | 'stale' }) => void) | undefined
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  steerNow = vi.fn(async () => ({ ok: true }))
  outcome = undefined
  vi.stubGlobal('mousse', {
    orchestrator: {
      steerNow,
      onSteerNow: (cb: typeof outcome) => {
        outcome = cb
        return () => { if (outcome === cb) outcome = undefined }
      }
    }
  })
  ;(window as unknown as { mousse: unknown }).mousse = (globalThis as unknown as { mousse: unknown }).mousse
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const steered = (id: string, text: string, steerItemId?: string): UIMessage => ({
  id, role: 'user', parts: [{ type: 'text', text }], metadata: { steered: true, ...(steerItemId ? { steerItemId } : {}) }
} as UIMessage)
const UserMessage = ({ message }: { message: UIMessage }) => createElement('div', { className: 'bubble' }, (message.parts[0] as { text: string }).text)
const hold = (patch: Partial<HeldSteer> = {}): HeldSteer => ({
  waitsFor: 'Bash', detail: 'npm test', tools: 1, since: '2026-11-12T10:00:00.000Z', holdGeneration: 3, itemIds: ['item-1'], runId: 'run-1', ...patch
})

function show(state: HeldSteerState | null, messages: UIMessage[] = [steered('m1', 'use pnpm, not npm', 'item-1')]) {
  act(() => root.render(createElement(HeldSteerContext.Provider, { value: state },
    createElement(SteerGroup, { messages, UserMessageComponent: UserMessage as never }))))
}
const wait = () => host.querySelector<HTMLElement>('.steer-hold-wait')
const button = () => host.querySelector<HTMLButtonElement>('.steer-hold-send')

describe('the Steer block of a held steer', () => {
  it('while a call waits for the person\'s answer, the line says the steer waits for it, and offers no Send now', () => {
    show({ threadId: 't1', held: hold({ waitsFor: 'answer', detail: undefined, tools: 0, untilAnswered: true }) })
    expect(wait()!.textContent).toBe('Waits for your answer')
    expect(button()).toBeNull()
  })

  it('Send now names the run, the hold and its items, reads "Sending…", and the line clears once the steer goes in', async () => {
    show({ threadId: 't1', held: hold() })
    await act(async () => button()!.click())
    expect(steerNow).toHaveBeenCalledExactlyOnceWith({ threadId: 't1', runId: 'run-1', holdGeneration: 3, itemIds: ['item-1'], clientRequestId: expect.any(String) })
    expect(button()!.textContent).toBe('Sending…')
    // Unavailable while it sends, but still focusable: `aria-disabled`, not `disabled`, so keyboard focus stays on it.
    expect(button()!.disabled).toBe(false)
    expect(button()!.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement === button() || button()!.tabIndex >= 0).toBe(true)
    // A second click while sending sends nothing.
    await act(async () => button()!.click())
    expect(steerNow).toHaveBeenCalledTimes(1)
    act(() => outcome?.({ threadId: 't1', requestId: steerNow.mock.calls[0]![0].clientRequestId, outcome: 'applied' }))
    show({ threadId: 't1' })
    expect(wait()).toBeNull()
    expect(button()).toBeNull()
  })

  it('a stale click gives the button back for the hold shown then', async () => {
    show({ threadId: 't1', held: hold() })
    await act(async () => button()!.click())
    expect(button()!.textContent).toBe('Sending…')
    act(() => outcome?.({ requestId: 'someone-else', outcome: 'stale' }))
    expect(button()!.textContent).toBe('Sending…')
    act(() => outcome?.({ requestId: steerNow.mock.calls[0]![0].clientRequestId, outcome: 'stale' }))
    expect(button()!.textContent).toBe('Send now')
  })
})
