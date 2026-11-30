// @vitest-environment jsdom
/**
 * "Working · Ns" counts from when the reply started, all through the reply: when the service's saved copy of the
 * prompt takes the place of the one shown on send (another id, a later time), when the first tool shows, and when the
 * answer lands, the time goes on from where it was. "Worked for" then reads the whole reply. A prompt sent here counts
 * from the click even when the service saves it minutes later (a new thread's workspace being set up).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import type { OpeningTurn } from '../../src/renderer/chat/components/agent-elements/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.parse('2026-11-13T10:00:00.000Z')
const iso = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()

const prompt = (id: string, seconds: number, turnId?: string): UIMessage =>
  ({ id, role: 'user', parts: [{ type: 'text', text: 'Fix the test' }], createdAt: iso(seconds), ...(turnId ? { turnId } : {}) }) as unknown as UIMessage
const command = (id: string, seconds: number): UIMessage =>
  ({ id, role: 'assistant', createdAt: iso(seconds), parts: [{ type: 'tool-Bash', toolCallId: id, state: 'output-available', input: { command: 'npm test' }, output: { stdout: 'ok', exitCode: 0 } }] }) as unknown as UIMessage
const answer = (id: string, seconds: number, completedSeconds?: number): UIMessage =>
  ({ id, role: 'assistant', createdAt: iso(seconds), ...(completedSeconds != null ? { completedAt: iso(completedSeconds) } : {}), parts: [{ type: 'text', text: 'The test passes now.' }] }) as unknown as UIMessage

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(T0)
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

const render = (messages: UIMessage[], status: 'submitted' | 'streaming' | 'ready', openingTurn?: OpeningTurn | null) =>
  act(() => root.render(createElement(MessageList, { messages, status, ...(openingTurn !== undefined ? { openingTurn } : {}) })))
const at = (seconds: number) => act(() => { vi.setSystemTime(T0 + seconds * 1000 - 1000); vi.advanceTimersByTime(1000) })
const labels = () => [...host.querySelectorAll('.turn-work-label')].map((node) => node.textContent?.replace(/\s+/g, ' ').trim() ?? '')
const label = () => labels().at(-1) ?? ''

describe('the time of a reply', () => {
  it('keeps counting from the start when the prompt is swapped for its saved copy and the reply goes on', () => {
    render([prompt('optimistic:1', 0)], 'streaming')
    at(3)
    expect(label()).toContain('3s')
    // The service's copy of the prompt, saved a few seconds later, takes the place of the one shown on send, and
    // the first tool shows.
    render([prompt('m1', 2), command('c1', 3)], 'streaming')
    at(5)
    expect(label()).toContain('5s')
    render([prompt('m1', 2), command('c1', 3), answer('a1', 6)], 'streaming')
    at(8)
    expect(label()).toContain('8s')
    render([prompt('m1', 2), command('c1', 3), answer('a1', 6)], 'ready')
    expect(label()).toMatch(/Worked for 8s/)
  })

  it("counts a new thread's first turn from the click, through the minutes before the service saved its prompt", () => {
    // Sent from a new chat: the turn has no state yet while its thread and workspace are set up.
    render([prompt('optimistic:1', 0)], 'ready')
    at(200)
    expect(label()).toContain('3m 20s')
    // The prompt is saved 210s after the click, before the turn reports running: the time goes on, then and after.
    render([prompt('m1', 210)], 'ready')
    at(211)
    expect(label()).toContain('3m 31s')
    render([prompt('m1', 210)], 'streaming')
    at(215)
    expect(label()).toContain('3m 35s')
    render([prompt('m1', 210), answer('a1', 218)], 'ready')
    expect(label()).toMatch(/Worked for 3m 3[58]s/)
  })

  it('keeps the previous turn settled and starts a fresh clock on a queued drain with opensTurn (with an idle render)', () => {
    const firstTurn = [prompt('m1', 0, 'run:1'), answer('a1', 9000, 9000)]
    render([prompt('m1', 0, 'run:1')], 'streaming')
    at(9000)
    render(firstTurn, 'ready')
    expect(labels()).toEqual(['Worked for 2h 30m'])

    // Queued run 2 is admitted at 9001s before its prompt is saved: the old turn stays finished,
    // and the Starting row counts from admission.
    at(9001)
    render(firstTurn, 'submitted', { runId: 'run:2', startedAt: iso(9001) })
    expect(labels()).toEqual(['Worked for 2h 30m', 'Working · 0s'])
    expect(host.querySelector('[data-turn-key="__starting__"]')).not.toBeNull()

    // Prompt m2 is saved 2s later at 9003s: hands off from Starting row and keeps counting from 9001s.
    at(9003)
    render([...firstTurn, prompt('m2', 9003, 'run:2')], 'streaming', { runId: 'run:2', startedAt: iso(9001) })
    expect(host.querySelector('[data-turn-key="__starting__"]')).toBeNull()
    expect(labels()).toEqual(['Worked for 2h 30m', 'Working · 2s'])

    at(9006)
    expect(labels()).toEqual(['Worked for 2h 30m', 'Working · 5s'])
    render([...firstTurn, prompt('m2', 9003, 'run:2'), answer('a2', 9006, 9006)], 'ready', null)
    expect(labels()).toEqual(['Worked for 2h 30m', 'Worked for 5s'])
  })

  it('keeps the previous turn settled and starts a fresh clock on a queued drain with opensTurn (without an idle render)', () => {
    const firstTurn = [prompt('m1', 0, 'run:1'), answer('a1', 9000, 9000)]
    render([prompt('m1', 0, 'run:1')], 'streaming')
    at(9000)
    render(firstTurn, 'streaming')
    expect(labels()).toEqual(['Working · 2h 30m'])

    // Next run admitted immediately without an idle commit between runs.
    at(9001)
    render(firstTurn, 'submitted', { runId: 'run:2', startedAt: iso(9001) })
    expect(labels()).toEqual(['Worked for 2h 30m', 'Working · 0s'])

    at(9003)
    render([...firstTurn, prompt('m2', 9003, 'run:2')], 'streaming', { runId: 'run:2', startedAt: iso(9001) })
    expect(labels()).toEqual(['Worked for 2h 30m', 'Working · 2s'])
  })

  it('clears the Starting row cleanly if setup fails or stops before the queued prompt is saved', () => {
    const firstTurn = [prompt('m1', 0, 'run:1'), answer('a1', 9000, 9000)]
    render([prompt('m1', 0, 'run:1')], 'streaming')
    at(9000)
    render(firstTurn, 'ready')
    at(9001)
    render(firstTurn, 'submitted', { runId: 'run:2', startedAt: iso(9001) })
    expect(labels()).toEqual(['Worked for 2h 30m', 'Working · 0s'])

    // Setup stops before m2 is saved: Starting row goes away and old turn keeps its settled time.
    at(9005)
    render(firstTurn, 'ready', null)
    expect(host.querySelector('[data-turn-key="__starting__"]')).toBeNull()
    expect(labels()).toEqual(['Worked for 2h 30m'])

    // A later send starts its own clock from its own time, not the aborted 9001s setup.
    at(9020)
    render([...firstTurn, prompt('m3', 9020, 'run:3')], 'streaming', { runId: 'run:3', startedAt: iso(9020) })
    expect(labels()).toEqual(['Worked for 2h 30m', 'Working · 0s'])
  })

  it('never carries the previous turn start onto a new saved turn even without opensTurn (older daemon fallback)', () => {
    const firstTurn = [prompt('m1', 0, 'run:1'), answer('a1', 9000, 9000)]
    render([prompt('m1', 0, 'run:1')], 'streaming')
    at(9000)
    render(firstTurn, 'ready')
    expect(labels()).toEqual(['Worked for 2h 30m'])

    // Without opensTurn, the old turn may briefly reopen before m2 arrives, but m2 must never
    // inherit m1's 2h 30m start, and m1's Worked for must not be inflated to 9003s.
    at(9001)
    render(firstTurn, 'submitted')
    at(9003)
    render([...firstTurn, prompt('m2', 9003, 'run:2')], 'streaming')
    expect(labels()).toEqual(['Worked for 2h 30m', 'Working · 0s'])

    // Same when m2 arrives directly while m1 was still streaming (no idle render).
    at(9004)
    render([...firstTurn, prompt('m2', 9003, 'run:2'), answer('a2', 9004, 9004), prompt('m3', 9004, 'run:3')], 'streaming')
    expect(labels()).toEqual(['Worked for 2h 30m', 'Worked for 1s', 'Working · 0s'])
  })

  it('does not show a duplicate Starting row when an optimistic prompt sent here matches an openingTurn', () => {
    const firstTurn = [prompt('m1', 0, 'run:1'), answer('a1', 10, 10)]
    render(firstTurn, 'ready')
    at(20)
    render([...firstTurn, prompt('optimistic:2', 20)], 'submitted', { runId: 'run:2', startedAt: iso(21) })
    expect(host.querySelector('[data-turn-key="__starting__"]')).toBeNull()
    expect(labels()).toEqual(['Worked for 10s', 'Working · 0s'])

    at(23)
    render([...firstTurn, prompt('m2', 22, 'run:2')], 'streaming', { runId: 'run:2', startedAt: iso(21) })
    expect(labels()).toEqual(['Worked for 10s', 'Working · 3s'])
  })
})
