// @vitest-environment jsdom
/**
 * "Syncing…" on the thread's live line while it catches up with its computer: dots and shimmer, the computer named
 * after a while, a tooltip saying what it checks. When the thread turns out to be working, the same `.turn-live`
 * element shows the turn's step (with a fade), rather than being replaced. The jump control's words for what arrived.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TurnProgressContext, TurnProgressRow, type ThreadSyncLine } from '../../src/renderer/chat/components/agent-elements/turn-progress'
import { arrivedLabel } from '../../src/renderer/chat/components/agent-elements/message-list'
import { setReplyPacing } from '../../src/renderer/lib/replyPacingSetting'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
beforeEach(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  setReplyPacing(false)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setReplyPacing(true)
})

const working = (): UIMessage =>
  ({ id: 'a1', role: 'assistant', parts: [{ type: 'tool-Bash', toolCallId: 'b1', state: 'input-available', input: { command: 'npm test' } }] }) as unknown as UIMessage

/** The line as the last turn draws it: `phase` set while the turn is under way, quiet (no step of its own) otherwise. */
function render(messages: UIMessage[], syncing: ThreadSyncLine | undefined, phase?: string) {
  const state = phase ? ({ phase } as never) : null
  act(() => root.render(createElement(TurnProgressContext.Provider, { value: state }, createElement(TurnProgressRow, { messages, standalone: true, quiet: !phase, syncing }))))
}

describe('the live line while a thread catches up', () => {
  it('says Syncing…, names the computer later, and turns into the working step in place', () => {
    render([], { phase: 'shown', named: false, name: 'Studio' })
    const line = host.querySelector<HTMLElement>('.turn-live')!
    expect(line.hidden).toBe(false)
    expect(host.querySelector('[data-turn-progress="syncing"]')!.textContent).toBe('Syncing…')
    expect(host.querySelector('[data-turn-progress="syncing"]')!.getAttribute('title')).toBe('Checking Studio for new messages')
    expect(host.querySelector('.turn-progress-icon')).toBeNull()
    render([], { phase: 'shown', named: true, name: 'Studio' })
    expect(host.querySelector('.turn-syncing .turn-progress-detail')!.textContent).toBe('Studio')
    render([working()], { phase: 'shown', named: true, name: 'Studio' }, 'streaming')
    expect(host.querySelector('.turn-live')).toBe(line)
    expect(host.querySelector('[data-turn-progress="syncing"]')).toBeNull()
    expect(host.querySelector('[data-swap-in]')).not.toBeNull()
  })

  it('says nothing once there is nothing to catch up', () => {
    render([], undefined)
    expect(host.querySelector<HTMLElement>('.turn-live')!.hidden).toBe(true)
  })

  it('names what arrived for a reader scrolled up', () => {
    expect(arrivedLabel(1, true)).toBe('New reply')
    expect(arrivedLabel(1, false)).toBe('1 new message')
    expect(arrivedLabel(3, false)).toBe('3 new messages')
  })
})
