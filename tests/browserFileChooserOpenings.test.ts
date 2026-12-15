/**
 * The browser worker's own last check on files for a page's picker (`HumanInputDriver`, `files` input): each time the
 * page asks for files it is one opening with its own number, told with the picker. Files or a Cancel for an earlier
 * opening are refused and the picker asking now stays open; an input that names no opening (an older host) answers the
 * picker open now, as before.
 *
 * Inputs listed: the opening shown now, an earlier one (an identical picker asked again), none named, and no picker.
 */
import { describe, expect, it } from 'vitest'
import { HumanInputDriver, type HumanInputTab } from '../src/browser-worker/session/humanInput'
import type { CdpTransport } from '../src/browser-worker/cdp/transport'
import type { BrowserFileChooser } from '../src/shared/browser/types'

function driver() {
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = []
  const cdp = {
    connected: true,
    async send(method: string, params?: Record<string, unknown>) {
      sent.push({ method, ...(params ? { params } : {}) })
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame_1', url: 'https://upload.test/form' } } }
      return {}
    },
    on() {},
    off() {}
  } as unknown as CdpTransport
  const told: Array<BrowserFileChooser | undefined> = []
  const input = new HumanInputDriver({ cdp: () => cdp, sizeSeq: () => 0, readsHits: () => false, navigate: async () => ({}) as never, onChooser: (_session, chooser) => told.push(chooser) })
  const tab = { cdpSessionId: 'cdp_1', page: 'doc_1', frameId: 'frame_1', url: 'https://upload.test/form' } as HumanInputTab
  /** The page asks for files: an identical picker each time (same element, kind and site). */
  const ask = async () => {
    input.chooserOpened('cdp_1', { backendNodeId: 7, mode: 'selectSingle', frameId: 'frame_1' }, () => true)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
  }
  const given = () => sent.filter((call) => call.method === 'DOM.setFileInputFiles')
  return { input, tab, told, ask, given }
}

describe('files for a page\'s picker, at the browser', () => {
  it('refuses files and a Cancel for an earlier opening, leaving the picker asking now open; takes its own', async () => {
    const { input, tab, told, ask, given } = driver()
    await ask()
    const first = told.at(-1)!.opening!
    await ask()
    const second = told.at(-1)!.opening!
    expect(second).not.toBe(first)
    expect(told.at(-1)).toMatchObject({ multiple: false, site: 'upload.test' })
    expect(await input.one(tab, { kind: 'files', paths: ['/tmp/a.txt'], opening: first }, undefined)).toMatchObject({ applied: false, code: 'page_changed' })
    expect(await input.one(tab, { kind: 'files', paths: [], opening: first }, undefined)).toMatchObject({ applied: false, code: 'page_changed' })
    expect(given()).toEqual([])
    // Still asking: its own files go in.
    expect(await input.one(tab, { kind: 'files', paths: ['/tmp/a.txt'], opening: second }, undefined)).toEqual({ applied: true })
    expect(given()).toEqual([{ method: 'DOM.setFileInputFiles', params: { files: ['/tmp/a.txt'], backendNodeId: 7 } }])
    // Answered: no picker asks now.
    expect(await input.one(tab, { kind: 'files', paths: [], opening: second }, undefined)).toMatchObject({ applied: false, code: 'no_chooser' })
  })

  it('answers the picker open now when the input names no opening (an older host)', async () => {
    const { input, tab, ask, given } = driver()
    await ask()
    await ask()
    expect(await input.one(tab, { kind: 'files', paths: ['/tmp/a.txt'] }, undefined)).toEqual({ applied: true })
    expect(given()).toHaveLength(1)
  })
})
