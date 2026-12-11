// @vitest-environment jsdom
/**
 * A bot message's files that are not pictures (a file the bot handed over with `files_attach`, a file the owner sent)
 * are pills a click opens in the chat's Files pane: a file of this computer as it is, a file of a bot of another
 * computer from its copy here, read from that computer first (docs/plans/handed-files.md, slice 2).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const remote = vi.hoisted(() => ({ read: vi.fn(async (_botId: string, ref: string) => ({ path: `C:\\copies\\${ref.split('/').pop()}` })) }))
vi.mock('../../src/renderer/stores/botsStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/stores/botsStore')>()),
  readRemoteFile: remote.read
}))

import { BotFilePreviews as BotOtherFiles } from '../../src/renderer/components/bots/BotFilePreviews'
import { BotFilesProvider } from '../../src/renderer/components/bots/BotFiles'
import { resetRemoteBotFiles } from '../../src/renderer/stores/remoteBotFiles'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
const open = vi.fn()
const failed = vi.fn()
const localOpen = vi.fn(async (_path: string): Promise<'file' | 'folder'> => 'file')

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  open.mockReset()
  failed.mockReset()
  remote.read.mockClear()
  localOpen.mockReset()
  localOpen.mockResolvedValue('file')
  ;(window as unknown as { mousse: unknown }).mousse = { localFiles: { open: localOpen } }
  resetRemoteBotFiles()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const show = (files: Parameters<typeof BotOtherFiles>[0]['files'], isRemote = false, messageId = 'bm_1') => act(() => root.render(
  createElement(BotFilesProvider, { botId: 'bot-1', open, failed, remote: isRemote, children: createElement(BotOtherFiles, { files, messageId }) })))
const pill = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="Open ${name}"]`)

describe('a bot message\'s file pills', () => {
  it('open a file of this computer in the chat', () => {
    show([{ name: 'report.csv', path: 'C:\\bots\\files\\bot-1\\sent\\2026-12-04\\report.csv' }])
    act(() => pill('report.csv')!.click())
    expect(open).toHaveBeenCalledWith('C:\\bots\\files\\bot-1\\sent\\2026-12-04\\report.csv')
  })

  it('open a file of a bot of another computer from its copy here, read from there first', async () => {
    show([{ name: 'report.csv', path: '', remote: 'sent/2026-12-04/report.csv' }], true)
    await act(async () => { pill('report.csv')!.click() })
    // The message it is opened from goes with the read: this computer checks its copy against it.
    expect(remote.read).toHaveBeenCalledWith('bot-1', 'sent/2026-12-04/report.csv', undefined, undefined, 'bm_1')
    expect(open).toHaveBeenCalledWith('C:\\copies\\report.csv')
  })

  it('say why when the file could not be read from the other computer', async () => {
    remote.read.mockRejectedValueOnce(new Error('report.csv is too large to open here. Open it on the computer.'))
    show([{ name: 'report.csv', path: '', remote: 'sent/2026-12-04/report.csv' }], true)
    await act(async () => { pill('report.csv')!.click() })
    expect(open).not.toHaveBeenCalled()
    expect(failed).toHaveBeenCalledWith('report.csv is too large to open here. Open it on the computer.')
  })

  it('stay plain names where there is nothing to open', () => {
    show([{ name: 'gone.txt', path: '' }])
    expect(pill('gone.txt')).toBeNull()
    expect(host.textContent).toContain('gone.txt')
  })

  it('read a file again for a newer message that hands it at the same place, and not again for the same message', async () => {
    const file = { name: 'report.csv', path: '', remote: 'sent/2026-12-04/report.csv' }
    show([file], true, 'bm_1')
    await act(async () => { pill('report.csv')!.click() })
    await act(async () => { pill('report.csv')!.click() })
    expect(remote.read).toHaveBeenCalledTimes(1)
    show([file], true, 'bm_2')
    await act(async () => { pill('report.csv')!.click() })
    expect(remote.read).toHaveBeenCalledTimes(2)
    expect(remote.read).toHaveBeenLastCalledWith('bot-1', 'sent/2026-12-04/report.csv', undefined, undefined, 'bm_2')
  })

  it('remember the message a copy was read for with the copy itself, when two opens from two messages overlap', async () => {
    const file = { name: 'report.csv', path: '', remote: 'sent/2026-12-04/report.csv' }
    remote.read.mockImplementationOnce(async () => ({ path: 'C:\\copies\\one\\report.csv' }))
    remote.read.mockImplementationOnce(async () => ({ path: 'C:\\copies\\two\\report.csv' }))
    // Each open checks its copy is there; message 2's check answers first, message 1's last.
    const checks: Array<() => void> = []
    localOpen.mockImplementation(() => new Promise((resolve) => { checks.push(() => resolve('file')) }))
    show([file], true, 'bm_1')
    await act(async () => { pill('report.csv')!.click() })
    show([file], true, 'bm_2')
    await act(async () => { pill('report.csv')!.click() })
    expect(checks).toHaveLength(2)
    await act(async () => { checks[1]!() })
    await act(async () => { checks[0]!() })
    expect(remote.read).toHaveBeenCalledTimes(2)
    // The copy kept is message 2's: opened from message 1 again, it is read again.
    localOpen.mockResolvedValue('file')
    show([file], true, 'bm_1')
    await act(async () => { pill('report.csv')!.click() })
    expect(remote.read).toHaveBeenCalledTimes(3)
    expect(remote.read).toHaveBeenLastCalledWith('bot-1', 'sent/2026-12-04/report.csv', undefined, undefined, 'bm_1')
  })

  // A copy read for an earlier message is the file as that message had it: the bot may have written it over since.
  it.each([['report.csv'], ['report.pdf']])('open %s through its newer message even once a copy from an earlier one is here', async (name) => {
    const file = { name, path: '', remote: `sent/2026-12-04/${name}` }
    show([file], true, 'bm_1')
    await act(async () => { pill(name)!.click() })
    expect(remote.read).toHaveBeenCalledTimes(1)
    // The chat now places that copy on every message naming the file.
    show([{ ...file, path: `C:\\copies\\${name}` }], true, 'bm_2')
    await act(async () => { pill(name)!.click() })
    expect(remote.read).toHaveBeenCalledTimes(2)
    expect(remote.read).toHaveBeenLastCalledWith('bot-1', `sent/2026-12-04/${name}`, undefined, undefined, 'bm_2')
  })

  it('read a file again once when its copy here is gone', async () => {
    const file = { name: 'report.csv', path: '', remote: 'sent/2026-12-04/report.csv' }
    show([file], true)
    await act(async () => { pill('report.csv')!.click() })
    localOpen.mockRejectedValueOnce(new Error('Can\'t find report.csv. It may have been moved or deleted.'))
    await act(async () => { pill('report.csv')!.click() })
    expect(remote.read).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenLastCalledWith('C:\\copies\\report.csv')
    expect(failed).not.toHaveBeenCalled()
  })
})
