// @vitest-environment jsdom
/**
 * A bot message's files that are not pictures (a file the bot handed over with `files_attach`, a file the owner sent)
 * are cards a click opens in the chat's Files pane: a file of this computer as it is, a file of a bot of another
 * computer from its copy here, read from that computer first (docs/plans/handed-files.md, slice 2).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const remote = vi.hoisted(() => ({
  read: vi.fn(async (_botId: string, ref: string) => ({ path: `C:\\copies\\${ref.split('/').pop()}` })),
  info: vi.fn(async (_botId: string, _ref: string): Promise<{ size: number; start?: { title?: string; text: string } }> => ({ size: 2048 }))
}))
vi.mock('../../src/renderer/stores/botsStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/stores/botsStore')>()),
  readRemoteFile: remote.read,
  readRemoteFileInfo: remote.info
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
const card = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="Open ${name}"]`)

describe('a bot message\'s file cards', () => {
  it('show how a file of a bot of another computer starts without copying it here, and copy only a small PDF to draw it', async () => {
    remote.info.mockImplementation(async (_botId, ref) => ref.endsWith('.pdf') ? { size: ref.includes('big') ? 40 * 1024 * 1024 : 2048 } : { size: 2048, start: { title: 'Trip', text: 'Bring the blue folder' } })
    await act(async () => show([
      { name: 'trip.md', path: '', remote: 'out/trip.md' }, { name: 'big.pdf', path: '', remote: 'out/big.pdf' }, { name: 'small.pdf', path: '', remote: 'out/small.pdf' }
    ], true))
    expect(card('trip.md')!.textContent).toContain('Bring the blue folder')
    expect(remote.read.mock.calls.map((call) => call[1])).toEqual(['out/small.pdf'])
  })

  it('open a file of a bot of another computer from its copy here, read from there first', async () => {
    show([{ name: 'report.csv', path: '', remote: 'sent/2026-12-04/report.csv' }], true)
    await act(async () => { card('report.csv')!.click() })
    // The message it is opened from goes with the read: this computer checks its copy against it.
    expect(remote.read).toHaveBeenCalledWith('bot-1', 'sent/2026-12-04/report.csv', undefined, undefined, 'bm_1')
    expect(open).toHaveBeenCalledWith('C:\\copies\\report.csv')
  })

  it('read a file again for a newer message that hands it at the same place, and not again for the same message', async () => {
    const file = { name: 'report.csv', path: '', remote: 'sent/2026-12-04/report.csv' }
    show([file], true, 'bm_1')
    await act(async () => { card('report.csv')!.click() })
    await act(async () => { card('report.csv')!.click() })
    expect(remote.read).toHaveBeenCalledTimes(1)
    show([file], true, 'bm_2')
    await act(async () => { card('report.csv')!.click() })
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
    await act(async () => { card('report.csv')!.click() })
    show([file], true, 'bm_2')
    await act(async () => { card('report.csv')!.click() })
    expect(checks).toHaveLength(2)
    await act(async () => { checks[1]!() })
    await act(async () => { checks[0]!() })
    expect(remote.read).toHaveBeenCalledTimes(2)
    // The copy kept is message 2's: opened from message 1 again, it is read again.
    localOpen.mockResolvedValue('file')
    show([file], true, 'bm_1')
    await act(async () => { card('report.csv')!.click() })
    expect(remote.read).toHaveBeenCalledTimes(3)
    expect(remote.read).toHaveBeenLastCalledWith('bot-1', 'sent/2026-12-04/report.csv', undefined, undefined, 'bm_1')
  })

  // A copy read for an earlier message is the file as that message had it: the bot may have written it over since.
  it.each([['report.csv'], ['report.pdf']])('open %s through its newer message even once a copy from an earlier one is here', async (name) => {
    const file = { name, path: '', remote: `sent/2026-12-04/${name}` }
    show([file], true, 'bm_1')
    await act(async () => { card(name)!.click() })
    expect(remote.read).toHaveBeenCalledTimes(1)
    // The chat now places that copy on every message naming the file.
    show([{ ...file, path: `C:\\copies\\${name}` }], true, 'bm_2')
    await act(async () => { card(name)!.click() })
    expect(remote.read).toHaveBeenCalledTimes(2)
    expect(remote.read).toHaveBeenLastCalledWith('bot-1', `sent/2026-12-04/${name}`, undefined, undefined, 'bm_2')
  })

  it.each([['note.mp3'], ['tour.mp4']])('ask for %s again at the next Play once copying it here failed', async (name) => {
    remote.info.mockResolvedValue({ size: 40 * 1024 * 1024 })
    for (let times = 0; times < 2; times += 1) remote.read.mockRejectedValueOnce(new Error('Studio is offline.'))
    await act(async () => show([{ name, path: '', remote: `out/${name}` }], true))
    const play = () => host.querySelector<HTMLButtonElement>(`button[aria-label="Play ${name}"]`)!
    await act(async () => { play().click() })
    expect(failed).toHaveBeenCalledTimes(1)
    expect(play().getAttribute('aria-busy')).toBeNull()
    await act(async () => { play().click() })
    expect(failed).toHaveBeenCalledTimes(2)
  })

  it('read a file again once when its copy here is gone', async () => {
    const file = { name: 'report.csv', path: '', remote: 'sent/2026-12-04/report.csv' }
    show([file], true)
    await act(async () => { card('report.csv')!.click() })
    localOpen.mockRejectedValueOnce(new Error('Can\'t find report.csv. It may have been moved or deleted.'))
    await act(async () => { card('report.csv')!.click() })
    expect(remote.read).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenLastCalledWith('C:\\copies\\report.csv')
    expect(failed).not.toHaveBeenCalled()
  })
})
