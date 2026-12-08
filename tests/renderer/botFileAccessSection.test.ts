// @vitest-environment jsdom
/**
 * Sandbox settings → Files (docs/bots.md "File access"), as the owner uses it: the places a bot reaches on its computer
 * read from there, each change sent with the revision shown, and a change made elsewhere meanwhile shown as it is now.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotSandboxControls } from '../../src/renderer/components/bots/BotSandboxSettings'
import { BOT_FILE_ACCESS_STALE, useBotFileAccess } from '../../src/renderer/stores/botFileAccessStore'
import { setBotsClient, useBotsStore } from '../../src/renderer/stores/botsStore'
import type { BotFileAccessView } from '../../src/shared/bots/personal/fileAccess'
import { fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const COMMANDS = 'Commands can read and change any file your account can.'

const view = (revision: number, entries: BotFileAccessView['entries']): BotFileAccessView => ({
  computer: 'Desktop',
  platform: 'win32',
  setting: { scope: { kind: 'folders', folders: [] }, revision },
  entries: [{ kind: 'files', path: 'C:\\Users\\me\\.mousse\\bots\\files\\inbox', access: 'readWrite' }, ...entries],
  commandLines: [COMMANDS]
})

let root: Root
let host: HTMLElement
let fake: FakeBots
let pickFolder: ReturnType<typeof vi.fn>
const botsInitial = useBotsStore.getInitialState()
const fileInitial = useBotFileAccess.getInitialState()

const rows = () => [...host.querySelectorAll<HTMLElement>('[data-testid="bot-file-access-row"]')]
const row = (name: string) => rows().find((item) => item.querySelector('.settings-item-title')?.textContent === name)!
const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button, [role="radio"]')]
  .find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)!
const click = async (element: Element) => { await act(async () => { (element as HTMLElement).click() }); await act(async () => {}) }
const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const sets = () => fake.calls.filter(([name]) => name === 'setFileAccess')

async function mount() {
  // As the Sandbox dialog shows it: its controls, with the made bot's id handed to the Files section.
  await act(async () => root.render(createElement(BotSandboxControls, { value: { sandbox: 'on', network: { kind: 'public' } }, onChange: () => {}, botId: 'inbox' })))
  await settle()
}

beforeEach(() => {
  fake = fakeBots({ bots: [summary('inbox', { name: 'Inbox helper' })] })
  pickFolder = vi.fn(async () => 'D:\\Invoices')
  installPreload(fake, { dialog: { pickFolder } })
  setBotsClient(fake.client)
  useBotsStore.setState({ bots: fake.bots })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useBotsStore.setState(botsInitial)
  useBotFileAccess.setState(fileInitial, true)
})

describe('the Files section', () => {
  it('lists the files folder, granted and unavailable folders, and what commands reach; each change goes with the revision shown', async () => {
    fake.fileAccess.inbox = view(4, [
      { kind: 'folder', path: 'F:\\Photos', access: 'read' },
      { kind: 'folder', path: 'E:\\Old', access: 'readWrite', unavailable: true }
    ])
    await mount()
    expect(rows().map((item) => item.querySelector('.settings-item-title')?.textContent)).toEqual(['Files folder', 'F:\\Photos', 'E:\\Old'])
    // The files folder: always read and write, nothing to change.
    expect(row('Files folder').textContent).toContain('Read and write')
    expect(row('Files folder').querySelector('button, [role="radio"]')).toBeNull()
    // A granted folder: its access as a choice, and Remove.
    expect(button('Read only', row('F:\\Photos')).getAttribute('aria-checked')).toBe('true')
    // A folder no longer there: Unavailable, and Remove only.
    expect(row('E:\\Old').textContent).toContain('Unavailable')
    expect(row('E:\\Old').querySelector('[role="radio"]')).toBeNull()
    expect(host.textContent).toContain(COMMANDS)

    await click(button('Read and write', row('F:\\Photos')))
    await click(button('Remove E:\\Old'))
    await click(button('Add folder…'))
    await click(button('Whole computer'))
    expect(sets()).toEqual([
      ['setFileAccess', 'inbox', { access: { path: 'F:\\Photos', access: 'readWrite' } }, 4],
      ['setFileAccess', 'inbox', { remove: 'E:\\Old' }, 5],
      // Read only to start, for a picked folder and the whole computer.
      ['setFileAccess', 'inbox', { add: { path: 'D:\\Invoices', access: 'read' } }, 6],
      ['setFileAccess', 'inbox', { add: { path: 'C:\\', scope: 'wholeComputer', access: 'read' } }, 7]
    ])
  })

  it('a cancelled folder pick changes nothing', async () => {
    fake.fileAccess.inbox = view(1, [])
    pickFolder.mockResolvedValueOnce(null)
    await mount()
    await click(button('Add folder…'))
    expect(sets()).toEqual([])
  })

  it('the whole computer shows as one row with its access and Remove, and no Add', async () => {
    fake.fileAccess.inbox = { ...view(2, [{ kind: 'wholeComputer', path: 'This computer', access: 'read' }]), setting: { scope: { kind: 'wholeComputer', access: 'read' }, revision: 2 } }
    await mount()
    expect(button('Read only', row('Whole computer')).getAttribute('aria-checked')).toBe('true')
    expect(host.textContent).not.toContain('Add folder')
    await click(button('Remove Whole computer'))
    expect(sets()).toEqual([['setFileAccess', 'inbox', { remove: 'wholeComputer' }, 2]])
  })

  // This computer refuses with `stale`; another computer's refusal reaches the window as a conflict carrying `stale`.
  it.each([
    ['on this computer', undefined],
    ['on another computer', { code: 'conflict', details: { reason: 'stale' } }]
  ])('a change made on another device meanwhile (%s): the section reads it again and says so in one line', async (_where, refusal) => {
    fake.fileAccess.inbox = view(3, [{ kind: 'folder', path: 'F:\\Photos', access: 'read' }])
    await mount()
    // Another device removed the folder and added one since this was read.
    fake.fileAccess.inbox = view(5, [{ kind: 'folder', path: 'G:\\Music', access: 'read' }])
    if (refusal) vi.mocked(fake.client.setFileAccess).mockImplementationOnce(async (...args) => {
      fake.calls.push(['setFileAccess', ...args])
      throw Object.assign(new Error('File access changed on another device.'), refusal)
    })
    await click(button('Read and write', row('F:\\Photos')))
    await settle()
    expect(sets()).toEqual([['setFileAccess', 'inbox', { access: { path: 'F:\\Photos', access: 'readWrite' } }, 3]])
    expect(rows().map((item) => item.querySelector('.settings-item-title')?.textContent)).toEqual(['Files folder', 'G:\\Music'])
    expect(host.querySelector('[role="status"]')?.textContent).toBe(BOT_FILE_ACCESS_STALE)
    // The next change goes with the revision now shown.
    await click(button('Read and write', row('G:\\Music')))
    expect(sets().at(-1)).toEqual(['setFileAccess', 'inbox', { access: { path: 'G:\\Music', access: 'readWrite' } }, 5])
    expect(host.querySelector('[role="status"]')).toBeNull()
  })

  it('a refused change says why', async () => {
    fake.fileAccess.inbox = view(1, [])
    vi.mocked(fake.client.setFileAccess).mockRejectedValueOnce(Object.assign(new Error("D:\\Invoices holds Mousse's own settings or your sign-ins, so a bot can't be given it."), { code: 'invalid_file_access' }))
    await mount()
    await click(button('Add folder…'))
    expect(host.querySelector('[role="status"]')?.textContent).toBe("D:\\Invoices holds Mousse's own settings or your sign-ins, so a bot can't be given it.")
  })
})
