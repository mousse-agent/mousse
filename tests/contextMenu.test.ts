/**
 * The window's right-click menu (attachContextMenu in src/main/contextMenu.ts): what it offers for a link, a picture and
 * text, and what Copy link puts on the clipboard.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Item = { label?: string; role?: string; type?: string; click?: () => void }
const electron = vi.hoisted(() => ({
  writeText: vi.fn(),
  built: [] as Item[][]
}))

vi.mock('electron', () => ({
  clipboard: { writeText: electron.writeText },
  nativeImage: {},
  Menu: { buildFromTemplate: (template: Item[]) => { electron.built.push(template); return { popup: () => undefined } } }
}))

import { attachContextMenu } from '../src/main/contextMenu'

type Params = { linkURL: string; mediaType: string; hasImageContents: boolean; srcURL: string; x: number; y: number; editFlags: Record<string, boolean> }
const noEdit = { canCut: false, canCopy: false, canPaste: false, canSelectAll: false }

function rightClick(params: Partial<Params>): Item[] | undefined {
  let listener: ((event: unknown, params: Params) => void) | undefined
  const webContents = { on: (_name: string, handler: typeof listener) => { listener = handler }, copyImageAt: vi.fn(), downloadURL: vi.fn() }
  attachContextMenu(webContents as never)
  electron.built.length = 0
  listener!({}, { linkURL: '', mediaType: 'none', hasImageContents: false, srcURL: '', x: 0, y: 0, editFlags: noEdit, ...params })
  return electron.built[0]
}
const labels = (menu: Item[] | undefined) => menu?.map((item) => item.label ?? item.role ?? item.type)

beforeEach(() => electron.writeText.mockClear())

describe('right-click menu', () => {
  it('offers Copy link on a link, which copies its address', () => {
    const menu = rightClick({ linkURL: 'https://github.com/mousse-agent/mousse/pull/1', editFlags: { ...noEdit, canSelectAll: true } })
    expect(labels(menu)).toEqual(['Copy link', 'separator', 'selectAll'])
    menu![0].click!()
    expect(electron.writeText).toHaveBeenCalledWith('https://github.com/mousse-agent/mousse/pull/1')
  })

  it('offers the picture items, then Copy link, on a linked picture', () => {
    const menu = rightClick({ linkURL: 'https://example.com/', mediaType: 'image', hasImageContents: true, srcURL: 'https://example.com/a.png' })
    expect(labels(menu)).toEqual(['Copy image', 'Save image as…', 'separator', 'Copy link'])
  })

  it('offers no Copy link off a link', () => {
    expect(labels(rightClick({ editFlags: { ...noEdit, canCopy: true, canSelectAll: true } }))).toEqual(['copy', 'separator', 'selectAll'])
  })
})
