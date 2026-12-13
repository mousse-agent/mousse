// @vitest-environment jsdom
// #595: the transcript row of a `secret_request` reads the secret's name from the tool's real result text, so a
// secret that was given shows as given, in the current wording and in threads saved with the one before.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SecretRequestRow, secretNameFromResult } from '../../src/renderer/components/secrets/SecretRequestRow'
import { secretOutcomeText, type SecretRequestOutcome } from '../../src/mms/secrets/SecretRequests'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function show(output: unknown, status: string): string {
  act(() => root.render(createElement(SecretRequestRow, { input: { label: 'GitHub token' }, output, status } as never)))
  return host.querySelector('[data-testid="secret-request-row"]')?.textContent ?? ''
}

const OUTCOMES: Array<[string, SecretRequestOutcome]> = [
  ['stored with a file', { kind: 'stored', name: 'GITHUB_TOKEN', keep: 'day', file: '/home/me/.mousse/secrets/threads/t1/GITHUB_TOKEN' }],
  ['stored without a file', { kind: 'stored', name: 'GITHUB_TOKEN', keep: 'thread' }],
  ['a saved one reused', { kind: 'saved_reused', name: 'GITHUB_TOKEN', file: '/f' }]
]

describe('a secret request in the transcript', () => {
  it.each(OUTCOMES)('reads the name from the result of a secret %s', (_what, outcome) => {
    expect(secretNameFromResult(secretOutcomeText(outcome).text)).toBe('GITHUB_TOKEN')
    expect(secretNameFromResult([{ type: 'text', text: secretOutcomeText(outcome).text }])).toBe('GITHUB_TOKEN')
  })

  it('reads no name from a result that stored nothing', () => {
    for (const outcome of [{ kind: 'declined' }, { kind: 'waiting' }, { kind: 'ended', why: 'stopped' }] as SecretRequestOutcome[]) {
      expect(secretNameFromResult(secretOutcomeText(outcome).text)).toBeUndefined()
    }
  })

  it.each(OUTCOMES)('shows a secret %s as given, under its name', (_what, outcome) => {
    expect(show(secretOutcomeText(outcome).text, 'success')).toContain('Given. Kept out of the chat as GITHUB_TOKEN.')
  })

  it('reads a result saved in the earlier wording, and as content parts', () => {
    const earlier = 'The user gave the secret. It is kept by Mousse as GITHUB_TOKEN (for 24 hours); you never see its value.'
    expect(show(earlier, 'success')).toContain('as GITHUB_TOKEN.')
    expect(show([{ type: 'text', text: secretOutcomeText(OUTCOMES[0][1]).text }], 'success')).toContain('as GITHUB_TOKEN.')
  })

  it('shows a request the agent stopped waiting on as not answered in time, without pointing at a card', () => {
    const line = show(secretOutcomeText({ kind: 'waiting' }).text, 'success')
    expect(line).toContain('Not answered in time.')
    expect(line).not.toContain('card above')
  })

  it('shows a declined request as not given', () => {
    expect(show(secretOutcomeText({ kind: 'declined' }).text, 'error')).toContain('Not given.')
  })
})

describe('a secret request of a thread on another computer', () => {
  it('names that computer while it waits, whether or not the thread has a project', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const previous = useAppStore.getState()
    useComputersStore.setState({ loaded: true, routed: true, byNode: { [node]: { node, name: 'Laptop', online: true } }, devices: [] })
    ;(window as unknown as { mousse: unknown }).mousse = {}
    const at = new Date().toISOString()
    useAppStore.setState({ activeThreadId: `${node}:t1`, threads: [{ id: `${node}:t1`, name: 'T', createdAt: at, updatedAt: at, order: 0, node }] as never })
    expect(show(undefined, 'pending')).toContain('Answer it on Laptop.')
    // This computer's own thread: the card above the message box.
    useAppStore.setState({ activeThreadId: 't2', threads: [{ id: 't2', name: 'T', createdAt: at, updatedAt: at, order: 0 }] as never })
    expect(show(undefined, 'pending')).toContain('enter it in the card above the message box')
    useAppStore.setState({ activeThreadId: previous.activeThreadId, threads: previous.threads })
  })
})
