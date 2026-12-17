// @vitest-environment jsdom
/**
 * The Localstaging checklist as the owner uses it: the navigation rail (as App mounts it) and the toast stack, with
 * the window's bridge answered by main's own checklist (src/main/localstaging/localstagingPanel.ts) over marks kept in
 * memory and a recording `gh`. Only the IPC hop is skipped; nothing reaches GitHub.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalstagingManifest, LocalstagingMark } from '../../src/shared/localstaging'
import { installPreload, fakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
vi.mock('../../src/renderer/components/downloads/DownloadsIndicator', () => ({ DownloadsIndicator: () => null }))
vi.mock('electron', () => ({ ipcMain: { handle: () => undefined, removeHandler: () => undefined } }))

const { NavigationRail } = await import('../../src/renderer/components/NavigationRail')
const { ToastHost, dismissToast } = await import('../../src/renderer/components/ui/Toast')
const { LocalstagingPanel } = await import('../../src/main/localstaging/localstagingPanel')

const BASE = '41b9d47aa0c3e5f1b2d4c6e8a0b2c4d6e8f0a1b2'
const MANIFEST: LocalstagingManifest = {
  id: '20261217-1430-1a2b3c4',
  version: '0.3.1-localstaging.1',
  base: BASE,
  commit: 'f'.repeat(40),
  builtAt: '2026-12-17T14:30:00.000Z',
  repo: 'mousse-agent/mousse',
  included: [
    { number: 3298, title: 'fix(settings): hide all hides every model of a long list', summary: 'Hide all left half the models on.', url: 'https://github.com/mousse-agent/mousse/pull/3298', head: 'a'.repeat(40), files: ['src/a.tsx'], nothingToTry: false },
    { number: 3295, title: "fix(usage): Antigravity's limits show after a failed version check", url: 'https://github.com/mousse-agent/mousse/pull/3295', head: 'b'.repeat(40), files: ['src/b.ts'], nothingToTry: false },
    { number: 3261, title: 'test(codex): cut-note test', url: 'https://github.com/mousse-agent/mousse/pull/3261', head: 'c'.repeat(40), files: ['tests/c.test.ts'], nothingToTry: true }
  ],
  leftOut: [{ number: 3299, title: 'One Allow lets a phone on your account in', url: 'https://github.com/mousse-agent/mousse/pull/3299', reason: 'clash-pr', line: '#3299 clashes with #3314 in native/net-helper/ENGINE_COMMIT' }]
}

let host: HTMLDivElement
let root: Root
let gh: { args: string[] }[]

function install(manifest: LocalstagingManifest | null) {
  let marks: Record<string, LocalstagingMark> = {}
  gh = []
  const panel = manifest && new LocalstagingPanel({
    manifest,
    store: { read: () => structuredClone(marks), write: (next) => { marks = structuredClone(next) } },
    runGh: async (_executable, args) => {
      gh.push({ args: [...args] })
      return { stdout: args.includes('POST') ? JSON.stringify({ id: 77, url: 'https://github.com/mousse-agent/mousse/pull/3295#issuecomment-77' }) : '', stderr: '' }
    }
  })
  installPreload(fakeBots(), {
    storage: { policy: async () => ({}) },
    localstaging: {
      get: async () => panel?.state() ?? null,
      mark: async (pr: number, verdict: 'works' | 'broken' | null) => panel!.mark(pr, verdict),
      note: async (pr: number, note: string) => panel!.note(pr, note),
      send: async (pr: number, note: string) => panel!.send(pr, note),
      undoSend: async (pr: number) => panel!.undoSend(pr)
    }
  })
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => dismissToast())
  act(() => root.unmount())
  host.remove()
})

const render = () => act(async () => { root.render(createElement('div', null, createElement(NavigationRail), createElement(ToastHost))) })
const railLabels = () => [...host.querySelectorAll('.navigation-rail-button')].map((button) => button.getAttribute('aria-label'))
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-labelledby]')!
const click = (element: Element | null | undefined) => act(async () => { (element as HTMLElement).click() })
const row = (number: number) => [...dialog().querySelectorAll<HTMLElement>('.localstaging-row')].find((item) => item.textContent?.includes(`#${number}`))
const button = (scope: ParentNode, label: string) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const buttonWithText = (scope: ParentNode, text: string) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text)
const shownRows = () => [...dialog().querySelectorAll('.localstaging-prs .localstaging-row .localstaging-num')].map((num) => num.textContent)
const tallyText = () => dialog().querySelector('.localstaging-tally')?.textContent?.replace(/\s+/g, ' ').trim()
const type = (field: HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
  field.dispatchEvent(new Event('input', { bubbles: true }))
})

async function openPanel() {
  install(MANIFEST)
  await render()
  await click(button(host, 'Localstaging'))
  // The dialog's code loads on the first open.
  await vi.waitFor(async () => {
    await act(async () => { await vi.dynamicImportSettled() })
    expect(dialog()).toBeTruthy()
  })
}

describe('the Localstaging rail item', () => {
  it('is not there in normal Mousse, which answers that it has no checklist', async () => {
    install(null)
    await render()
    expect(railLabels()).toEqual(['Home', 'Search everything', 'Automations', 'Extensions', 'Subscription usage', 'Settings'])
  })

  it('opens the checklist of the build: version, master, PR count, then the PRs to try', async () => {
    await openPanel()
    expect(railLabels()).toContain('Localstaging')
    const build = dialog().querySelector('.localstaging-build')?.textContent
    expect(build).toContain('20261217-1430-1a2b3c4')
    expect(build).toContain('master 41b9d47')
    expect(build).toContain('3 PRs')
    expect(shownRows()).toEqual(['#3298', '#3295'])
    expect(row(3298)?.textContent).toContain('Hide all hides every model of a long list')
    expect(row(3298)?.textContent).toContain('Hide all left half the models on.')
    expect(tallyText()).toBe('0 works 0 broken 2 not tried')
    // Only tests changed: listed apart, nothing to mark.
    const quiet = dialog().querySelector('.localstaging-quiet')!
    expect(quiet.textContent).toContain('Nothing to try in the app · 1')
    expect(quiet.textContent).toContain('#3261')
    expect(button(quiet, 'Works')).toBeNull()
    // Left out: collapsed, with the script's reason.
    const leftOut = dialog().querySelector<HTMLDetailsElement>('details')!
    expect(leftOut.open).toBe(false)
    expect(leftOut.querySelector('summary')?.textContent).toBe('Left out · 1')
    expect(leftOut.textContent).toContain('Clashes with #3314 in native/net-helper/ENGINE_COMMIT')
    expect(button(leftOut, 'Open #3299 on GitHub')).toBeTruthy()
  })
})

describe('marking', () => {
  it('marks works, shows it by the name and in the tally, and the same press again clears it', async () => {
    await openPanel()
    await click(button(row(3298)!, 'Works'))
    expect(button(row(3298)!, 'Works')?.getAttribute('aria-pressed')).toBe('true')
    expect(row(3298)?.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Works')
    expect(tallyText()).toBe('1 works 0 broken 1 not tried')

    await click(buttonWithText(dialog(), 'Not tried'))
    expect(shownRows()).toEqual(['#3295'])
    await click(buttonWithText(dialog(), 'Broken'))
    expect(shownRows()).toEqual([])
    expect(dialog().textContent).toContain('Nothing is marked broken.')
    await click(buttonWithText(dialog(), 'All'))

    await click(button(row(3298)!, 'Works'))
    expect(button(row(3298)!, 'Works')?.getAttribute('aria-pressed')).toBe('false')
    expect(row(3298)?.querySelector('[role="img"]')).toBeNull()
    expect(tallyText()).toBe('0 works 0 broken 2 not tried')
  })

  it('Broken opens a note; Send posts it on that PR with Undo, and Undo takes the comment back', async () => {
    await openPanel()
    await click(button(row(3295)!, 'Broken'))
    const field = row(3295)!.querySelector('textarea')!
    expect(document.activeElement).toBe(field)
    const sendButton = () => buttonWithText(row(3295)!, 'Send to #3295')!
    expect(sendButton().disabled).toBe(true)
    await type(field, 'The limits row stays empty.')
    expect(gh).toEqual([])

    await click(sendButton())
    expect(gh).toHaveLength(1)
    expect(gh[0].args.slice(0, 4)).toEqual(['api', '-X', 'POST', 'repos/mousse-agent/mousse/issues/3295/comments'])
    expect(gh[0].args.find((arg) => arg.startsWith('body='))).toContain('The limits row stays empty.')
    expect(row(3295)?.querySelector('textarea')).toBeNull()
    expect(row(3295)?.textContent).toContain('Sent to #3295')
    const toast = [...document.querySelectorAll<HTMLElement>('.ui-toast')].find((item) => item.textContent?.includes('Sent to #3295'))!
    expect(toast).toBeTruthy()

    await click(buttonWithText(toast, 'Undo'))
    expect(gh[1].args).toEqual(['api', '-X', 'DELETE', 'repos/mousse-agent/mousse/issues/comments/77'])
    expect(row(3295)?.textContent).not.toContain('Sent to #3295')
    // Still broken, with the note back in its field for another try.
    expect(row(3295)?.querySelector('textarea')?.value).toBe('The limits row stays empty.')
    expect(tallyText()).toBe('0 works 1 broken 1 not tried')
  })
})
