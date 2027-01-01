/**
 * `publish_applet` from a vendor runtime (PR 2 §2): the turn stages applets for its response when an
 * applet store is set, and the runtime is told about applets in its session text and turn preamble. Its parts may be
 * files in the thread's folder (#761).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appletFromFiles, appletTools, prepareAppletArgs } from '../../src/mms/run/mcp/appTools/applets'
import { appletDocument } from '../../src/shared/appletDocument'
import { APPLET_SOURCE_LIMIT, validateAppletSubmission } from '../../src/shared/applets'
import type { AppletPreviewOutcome } from '../../src/mms/applets/preview/AppletPreviewService'
import type { AppletPreviewRequest } from '../../src/shared/appletPreview'
import type { WebPictures } from '../../src/mms/webPictures/WebPictures'
import type { AppToolTurn, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { appTurn, refusalOf } from './appToolsFixture'

describe('an applet\'s parts from files (#761)', () => {
  const folders: string[] = []
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
  })
  const folder = () => {
    const base = mkdtempSync(join(tmpdir(), 'mousse-applet-files-'))
    folders.push(base)
    mkdirSync(join(base, 'thread'))
    writeFileSync(join(base, 'thread', 'page.html'), '<p>hi</p>')
    writeFileSync(join(base, 'outside.html'), '<p>out</p>')
    return join(base, 'thread')
  }
  const head = { schemaVersion: 1, title: 'T', description: 'D' }

  it.each([
    ['a path outside the folder', { htmlPath: '../outside.html' }, /outside this thread's folder/],
    ['a file that is not there', { htmlPath: 'missing.html' }, /no file at htmlPath missing\.html/],
    ['the folder itself', { htmlPath: '.' }, /outside this thread's folder/],
    ['a part given both ways', { css: 'p{}', cssPath: 'page.html' }, /Give css or cssPath, not both/],
    ['a path that is not text', { jsPath: 3 }, /jsPath must be a file path/]
  ])('refuses %s with the reason', (_name, extra, reason) => {
    const read = appletFromFiles({ ...head, ...extra }, folder())
    expect('refused' in read && read.refused).toMatch(reason)
  })
})

describe('applet creation vs revision validation', () => {
  const base = { schemaVersion: 1, title: 'T', description: 'D' }
  const ctx = (onPublishApplet: AppToolTurn['onPublishApplet']): ToolCallContext => ({
    caller: { threadId: 't1', runId: 'r1', provider: 'pi', accessLevel: 'manage' },
    turn: { turnToken: 'tok', ...appTurn({ threadId: 't1', runId: 'r1', onPublishApplet }) },
    toolCallId: 'c1',
    signal: new AbortController().signal,
    transport: 'mcp'
  })

  it('defaults omitted parts on creation and labels creation vs revision results', async () => {
    const published: unknown[] = []
    const tool = appletTools().find((t) => t.name === 'publish_applet')!
    const create = await tool.handler({ ...base, html: '<p>hi</p>' }, ctx((value) => {
      published.push(value)
      return { title: (value as { title: string }).title, shows: 'right under this reply' }
    }))
    expect(create.isError).toBeUndefined()
    expect(JSON.parse(create.text)).toMatchObject({ title: 'T', shows: 'right under this reply', operation: 'create' })
    expect(published[0]).toMatchObject({ html: '<p>hi</p>', css: '', js: '' })

    const revise = await tool.handler(
      { schemaVersion: 1, appletId: 'app-1', expectedRevision: 'rev-1', edits: [{ part: 'html', old_str: 'hi', new_str: 'bye' }] },
      ctx((value) => {
        published.push(value)
        return { title: 'T', shows: 'right under this reply' }
      })
    )
    expect(revise.isError).toBeUndefined()
    expect(JSON.parse(revise.text)).toMatchObject({ title: 'T', shows: 'right under this reply', operation: 'revision', appletId: 'app-1', expectedRevision: 'rev-1' })
  })

  // A bot reads the applet guidance only when it opens the "showing" group; without it a small model invented a Submit
  // call of its own, so the page said "Submitted" and nothing reached the chat.
  it('names the calls an applet needs to send something back and to keep its state, as the page has them', () => {
    // On the argument, which a bot that calls the tool before loading it is shown too; the description it is not.
    const { inputSchema } = appletTools().find((t) => t.name === 'publish_applet')!
    const { js } = (inputSchema as { properties: Record<string, { description: string }> }).properties
    const named = [...js!.description.matchAll(/window\.mousseApplet\.(\w+)/g)].map((match) => match[1]!)
    expect(named).toEqual(expect.arrayContaining(['requestConversationInput', 'saveState', 'state']))
    const page = appletDocument({ html: '', css: '', js: '' })
    const api = page.slice(page.indexOf("defineProperty(window,'mousseApplet'"))
    for (const call of named) expect(api).toMatch(new RegExp(`[{,]${call}:`))
  })

  it('refuses mismatched revision fields and edits mixed with full parts before publishing', () => {
    expect(prepareAppletArgs({ ...base, appletId: 'app-1' }, undefined)).toMatchObject({ refused: expect.stringMatching(/both appletId and expectedRevision/) })
    expect(prepareAppletArgs({ ...base, expectedRevision: 'rev-1' }, undefined)).toMatchObject({ refused: expect.stringMatching(/both appletId and expectedRevision/) })
    expect(prepareAppletArgs({ ...base, edits: [] }, undefined)).toMatchObject({ refused: expect.stringMatching(/edits requires both appletId and expectedRevision/) })
    expect(prepareAppletArgs({ ...base, appletId: 'app-1', expectedRevision: 'rev-1', html: '<p/>', edits: [] }, undefined)).toMatchObject({ refused: expect.stringMatching(/Give edits or html, not both/) })
    expect(prepareAppletArgs({ ...base, appletId: 'app-1', expectedRevision: 'rev-1', htmlPath: 'page.html', edits: [] }, undefined)).toMatchObject({ refused: expect.stringMatching(/Give edits or htmlPath, not both/) })
    const rev = prepareAppletArgs({ ...base, appletId: 'app-1', expectedRevision: 'rev-1', html: '<p/>' }, undefined)
    expect('args' in rev && rev.mode).toBe('revision')
    expect('args' in rev && rev.args.css).toBeUndefined()
  })

  it('explains field and byte limits in validateAppletSubmission and returns invalid_arguments from publish_applet', async () => {
    const valid = { ...base, html: '', css: '', js: '' }
    expect(() => validateAppletSubmission({ ...valid, title: '   ' })).toThrow(/title cannot be empty/)
    expect(() => validateAppletSubmission({ ...valid, title: 'a'.repeat(121) })).toThrow(/title is 121 characters; the maximum is 120/)
    expect(() => validateAppletSubmission({ ...valid, description: 'a'.repeat(1001) })).toThrow(/description is 1001 characters; the maximum is 1000/)
    expect(() => validateAppletSubmission({ ...valid, html: 'x'.repeat(APPLET_SOURCE_LIMIT) })).toThrow(/512 KiB.*bytes/)
    const tool = appletTools().find((t) => t.name === 'publish_applet')!
    const failed = await tool.handler({ ...base, appletId: 'app-1' }, ctx(() => ({ title: 'T' })))
    expect(refusalOf(failed)?.code).toBe('invalid_arguments')
  })
})

describe('a preview of an applet with pictures from the web', () => {
  const HOUSE = 'https://pictures.example/house.png'
  const GONE = 'https://pictures.example/gone.png'
  /** Previews a draft with both pictures as `bot` (or a thread's agent): what was fetched, what was drawn with, the report. */
  async function preview(bot?: { appTools: ReadonlySet<string> }, settingsOff?: string) {
    const fetched: string[] = []
    let drawn: AppletPreviewRequest | undefined
    const tool = appletTools({
      appletPreview: () => ({ preview: async (request) => { drawn = request; return { result: { frames: [], ms: 1 } } } }),
      webPictures: () => ({ get: async (_scope: unknown, address: string) => {
        fetched.push(address)
        if (address === GONE) throw new Error('The site has no such picture.')
        return { path: '/kept/house', size: 1, mimeType: 'image/png' }
      } }) as unknown as WebPictures
    }).find((t) => t.name === 'preview_applet')!
    const out = await tool.handler({ schemaVersion: 1, title: 'T', description: 'D', html: `<img src="${HOUSE}"><img src="${GONE}">` }, {
      caller: { threadId: 't1', runId: 'r1', provider: 'pi', accessLevel: 'manage' },
      turn: { turnToken: 'tok', ...appTurn({ threadId: 't1', runId: 'r1', onPrepareApplet: validateAppletSubmission, settingsEnabled: (name) => name !== settingsOff, ...(bot ? { bot: bot as AppToolTurn['bot'] } : {}) }) },
      toolCallId: 'c1',
      signal: new AbortController().signal,
      transport: 'mcp'
    })
    return { fetched, drawn: drawn?.pictures, report: out.text }
  }

  it.each([
    ["a thread's agent", undefined],
    ['a bot with the web', { appTools: new Set(['preview_applet', 'web_fetch']) }]
  ])('is drawn with the ones that can be read for %s, and says which can’t', async (_who, bot) => {
    const { fetched, drawn, report } = await preview(bot)
    expect(fetched).toEqual([HOUSE, GONE])
    expect(drawn).toEqual([{ address: HOUSE, path: '/kept/house', mimeType: 'image/png' }])
    expect(report).toContain(`The site has no such picture. ${GONE}`)
    expect(report).not.toContain(HOUSE)
  })

  it.each([
    ['a bot without the web', { appTools: new Set(['preview_applet']) }, undefined],
    ["a thread's agent with web_fetch off in Settings", undefined, 'web_fetch']
  ])('fetches nothing for %s, since nobody has been shown the applet', async (_who, bot, off) => {
    const { fetched, drawn, report } = await preview(bot, off)
    expect([fetched, drawn]).toEqual([[], undefined])
    expect(report).toContain(HOUSE)
  })
})

describe('an applet as the person left it (read_applet, part screen)', () => {
  const source = validateAppletSubmission({ schemaVersion: 1, title: 'Sudoku', description: 'D', html: '<p>Board</p>', css: '', js: '' })
  const PAGE = { frames: [{ name: 'chat' as const, width: 736, heights: [], ready: true, unsettled: false, errors: [], console: [], text: { text: 'Row 1: 5 3', truncated: false } }], image: { png: 'cGljdHVyZQ==', width: 736, height: 400, cropped: false }, ms: 1 }
  async function look(seen: { saved?: { state: unknown; at: string }; saves: boolean }, options: { toolImages?: boolean; outcome?: AppletPreviewOutcome } = {}) {
    let drawn: AppletPreviewRequest | undefined
    const tool = appletTools({ appletPreview: () => ({ preview: async (request) => { drawn = request; return options.outcome ?? { result: PAGE } } }) }).find((t) => t.name === 'read_applet')!
    const out = await tool.handler({ appletId: 'a1', part: 'screen' }, {
      caller: { threadId: 't1', runId: 'r1', provider: 'pi', accessLevel: 'manage' },
      turn: { turnToken: 'tok', ...appTurn({ threadId: 't1', runId: 'r1', toolImages: options.toolImages ?? true, onReadApplet: () => ({}), onSeeApplet: () => ({ threadId: 't1', source, look: { appletId: 'a1', title: 'Sudoku', ...seen } }) }) },
      toolCallId: 'c1',
      signal: new AbortController().signal,
      transport: 'mcp'
    })
    return { ...out, drawn }
  }
  const saved = { state: { rows: ['53..7....'] }, at: '2027-01-01T10:00:00.000Z' }

  it('is drawn from what was saved, and comes with its picture, its text and the saved data', async () => {
    const { text, images, drawn } = await look({ saved, saves: true })
    expect(drawn).toMatchObject({ state: saved.state, screenshot: 'chat' })
    expect(images).toEqual([{ data: 'cGljdHVyZQ==', mimeType: 'image/png' }])
    expect(text).toContain('Row 1: 5 3')
    expect(text).toContain('{"rows":["53..7...."]}')
  })

  it('never passes a fresh page off as what the person sees when the applet saves nothing', async () => {
    expect((await look({ saves: false })).text).toMatch(/NOT as the person sees it/)
    expect((await look({ saves: true })).text).toMatch(/nothing has been saved in it yet/)
    expect((await look({ saved, saves: true })).text).not.toMatch(/as it starts/)
  })

  it('reads its pictures from the web only in a turn that may read the web, and says when they are left out', async () => {
    for (const [web, want] of [[true, 1], [false, 0]] as const) {
      const fetched: string[] = []
      const tool = appletTools({
        appletPreview: () => ({ preview: async () => ({ result: PAGE }) }),
        webPictures: () => ({ get: async (_scope: unknown, address: string) => { fetched.push(address); return { path: '/kept', size: 1, mimeType: 'image/png' } } }) as unknown as WebPictures
      }).find((t) => t.name === 'read_applet')!
      const pictured = validateAppletSubmission({ schemaVersion: 1, title: 'House', description: 'D', html: '<img src="https://pictures.example/house.png">', css: '', js: '' })
      const { text } = await tool.handler({ part: 'screen' }, {
        caller: { threadId: 't1', runId: 'r1', provider: 'pi', accessLevel: 'manage' },
        turn: { turnToken: 'tok', ...appTurn({ threadId: 't1', runId: 'r1', settingsEnabled: (name) => web || name !== 'web_fetch', onReadApplet: () => ({}), onSeeApplet: () => ({ threadId: 't1', source: pictured, look: { appletId: 'a1', title: 'House', saves: false } }) }) },
        toolCallId: 'c1',
        signal: new AbortController().signal,
        transport: 'mcp'
      })
      expect(fetched).toHaveLength(want)
      expect(/left out/.test(text)).toBe(!web)
    }
  })

  it('still tells what was saved when there is no picture: the model reads none, or this computer draws none', async () => {
    const blind = await look({ saved, saves: true }, { toolImages: false })
    expect(blind.images).toBeUndefined()
    expect(blind.drawn?.screenshot).toBeUndefined()
    const undrawn = await look({ saved, saves: true }, { outcome: { unavailable: 'No renderer here.' } })
    expect(undrawn.text).toContain('No renderer here.')
    for (const { text } of [blind, undrawn]) expect(text).toContain('53..7....')
  })
})
