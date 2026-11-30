/**
 * `publish_applet` from a vendor runtime (PR 2 §2): the turn stages applets for its response when an
 * applet store is set, and the runtime is told about applets in its session text and turn preamble. Its parts may be
 * files in the thread's folder (#761).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppletStore } from '../../src/mms/applets/AppletStore'
import { appletFromFiles, appletTools } from '../../src/mms/run/mcp/appTools/applets'
import { APPLET_SOURCE_LIMIT } from '../../src/shared/applets'
import { APPLET_GENERATION_GUIDANCE } from '../../src/shared/appletGuidance'
import { refusalOf } from './appToolsFixture'
import { callTool, VendorAdapter, vendorDaemon, type ToolCallResult, type VendorDaemon } from './appToolVendorFixture'

const applet = (title: string) => ({
  schemaVersion: 1,
  title,
  description: `${title} chart`,
  html: `<h1>${title}</h1>`,
  css: 'h1 { color: teal; }',
  js: 'void 0'
})

const fences = (text: string) => text.split('```mousse-applet').length - 1

describe('publish_applet from a vendor turn', () => {
  let d: VendorDaemon | undefined
  afterEach(async () => {
    await d?.dispose()
    d = undefined
  })

  it('stages up to three applets per response into the transcript; an invalid one or a fourth is an error result', async () => {
    const results: ToolCallResult[] = []
    const vendor = new VendorAdapter(async ({ input, mcp }) => {
      if (input.prompt !== 'Chart it') return 'Revised.'
      results.push(await callTool(mcp!, 'publish_applet', { ...applet('Broken'), schemaVersion: 2 }))
      results.push(await callTool(mcp!, 'publish_applet', { ...applet('Viewport'), css: 'main { min-height: 100dvh }' }))
      for (const title of ['One', 'Two', 'Three', 'Four']) results.push(await callTool(mcp!, 'publish_applet', applet(title)))
      return 'Here are the charts.'
    })
    d = await vendorDaemon([vendor])
    d.orch.setAppletStore(new AppletStore(d.home, (threadId) => join(d!.home, 'applet-threads', threadId)))
    await d.send('Chart it')

    for (const result of results) expect(result.error).toBeUndefined()
    expect(refusalOf(results[0])).toMatchObject({ message: 'Unsupported applet schema version.' })
    // An applet sized to the viewport is refused with the reason, and stages nothing.
    expect(refusalOf(results[1])?.message).toMatch(/sizes itself to the viewport.*Use content-driven heights or pixel heights/)
    expect(results.slice(2, 5).map((result) => [result.isError, JSON.parse(result.text!)])).toEqual([
      [undefined, { queued: true, title: 'One' }],
      [undefined, { queued: true, title: 'Two' }],
      [undefined, { queued: true, title: 'Three' }]
    ])
    expect(refusalOf(results[5])).toMatchObject({ message: 'Only three applets may be published per response.' })

    // The reply in the transcript carries one fence per staged applet, after the model's text.
    const reply = d.orch.getMessages(d.thread.id).filter((message) => message.role === 'assistant').at(-1)!
    expect(reply.content.startsWith('Here are the charts.')).toBe(true)
    expect(fences(reply.content)).toBe(3)
    for (const title of ['One', 'Two', 'Three']) expect(reply.content).toContain(`"title":"${title}"`)
    expect(reply.content).not.toContain('"title":"Four"')
    expect(reply.content).not.toContain('"title":"Broken"')
    expect(reply.content).not.toContain('"title":"Viewport"')
    expect(reply.presentationParts?.filter((part) => part.type === 'applet')).toHaveLength(3)

    // Session text carries the generation guidance; the next turn's preamble lists the published applets.
    expect(vendor.bridges[0].sessionInstructions).toContain(APPLET_GENERATION_GUIDANCE.trim())
    expect(vendor.bridges[0].turnPreamble).not.toContain('## Applets')
    await d.send('Make the second one bigger')
    const preamble = vendor.bridges[1].turnPreamble
    expect(preamble).toContain('## Applets')
    expect(preamble).toContain('Existing applets in this conversation')
    for (const title of ['One', 'Two', 'Three']) expect(preamble).toContain(`"title":"${title}"`)
    expect(vendor.bridges[1].sessionInstructions).toBe(vendor.bridges[0].sessionInstructions)
  }, 30_000)

  it('a later turn reads a published applet in pages and revises it with edits, without resending its source', async () => {
    const results: Record<string, ToolCallResult> = {}
    let shown: { appletId: string; revisionId: string } | undefined
    const vendor = new VendorAdapter(async ({ input, mcp }) => {
      if (input.prompt === 'Chart it') {
        await callTool(mcp!, 'publish_applet', { ...applet('Costs'), data: { rows: 3 }, stateVersion: 2 })
        return 'Here is the chart.'
      }
      const { appletId, revisionId } = shown!
      if (input.prompt === 'Revise it again') {
        // The newest revision's reply was undone: neither it nor the one before it can be built on, and its id stays unnamed.
        results.hiddenHead = await callTool(mcp!, 'publish_applet', { schemaVersion: 1, appletId, expectedRevision: revisionId, edits: [{ part: 'js', old_str: 'void 0', new_str: '' }] })
        return 'Could not.'
      }
      results.sizes = await callTool(mcp!, 'read_applet', { appletId })
      results.page = await callTool(mcp!, 'read_applet', { appletId, part: 'html', offset: 1, limit: 3 })
      results.search = await callTool(mcp!, 'read_applet', { appletId, part: 'css', search: 'teal' })
      results.unknown = await callTool(mcp!, 'read_applet', { appletId: 'applet_missing' })
      results.missing = await callTool(mcp!, 'publish_applet', { schemaVersion: 1, appletId, expectedRevision: revisionId, edits: [{ part: 'css', old_str: 'navy', new_str: 'red' }] })
      results.stale = await callTool(mcp!, 'publish_applet', { schemaVersion: 1, appletId, expectedRevision: 'rev_old', edits: [{ part: 'css', old_str: 'teal', new_str: 'red' }] })
      results.both = await callTool(mcp!, 'publish_applet', { schemaVersion: 1, appletId, expectedRevision: revisionId, html: '<p/>', edits: [{ part: 'css', old_str: 'teal', new_str: 'red' }] })
      results.edited = await callTool(mcp!, 'publish_applet', {
        schemaVersion: 1, appletId, expectedRevision: revisionId,
        edits: [{ part: 'css', old_str: 'teal', new_str: 'crimson' }, { part: 'html', old_str: 'Costs</h1>', new_str: 'Costs</h1><p>2026</p>' }]
      })
      results.again = await callTool(mcp!, 'publish_applet', { schemaVersion: 1, appletId, expectedRevision: revisionId, edits: [{ part: 'js', old_str: 'void 0', new_str: '' }] })
      return 'Made it red.'
    })
    d = await vendorDaemon([vendor])
    const store = new AppletStore(d.home, (threadId) => join(d!.home, 'applet-threads', threadId))
    d.orch.setAppletStore(store)
    await d.send('Chart it')
    const first = d.orch.getMessages(d.thread.id).flatMap((message) => message.presentationParts ?? []).find((part) => part.type === 'applet')
    if (first?.type !== 'applet') throw new Error('No published applet')
    shown = first.reference
    await d.send('Make it red')

    for (const result of Object.values(results)) expect(result.error).toBeUndefined()
    expect(JSON.parse(results.sizes.text!)).toMatchObject({ revisionId: shown.revisionId, parts: { html: { chars: '<h1>Costs</h1>'.length, lines: 1 } } })
    expect(JSON.parse(results.page.text!)).toMatchObject({ part: 'html', offset: 1, text: 'h1>', nextOffset: 4 })
    expect(JSON.parse(results.search.text!)).toMatchObject({ matches: [{ line: 1, text: 'h1 { color: teal; }' }], totalMatches: 1 })
    expect(refusalOf(results.unknown)?.message).toMatch(/No applet applet_missing is shown/)
    expect(refusalOf(results.missing)?.message).toMatch(/Edit 1 \(css\): old_str was not found/)
    expect(refusalOf(results.stale)?.message).toMatch(new RegExp(`is at revision ${shown.revisionId}, not rev_old`))
    expect(refusalOf(results.both)?.message).toMatch(/Give edits or html, not both/)
    expect(JSON.parse(results.edited.text!)).toEqual({ queued: true, title: 'Costs' })
    expect(refusalOf(results.again)?.message).toMatch(/already revises that applet/)

    // The revision is the edited source; what the edits left out (title, data, state version) is the first revision's.
    const head = store.head(d.thread.id, shown.appletId)!
    expect(head.revisionId).not.toBe(shown.revisionId)
    const revised = store.load(d.thread.id, shown.appletId, head.revisionId)
    expect(revised.previousRevisionId).toBe(shown.revisionId)
    expect(revised.source).toMatchObject({ title: 'Costs', description: 'Costs chart', html: '<h1>Costs</h1><p>2026</p>', css: 'h1 { color: crimson; }', js: 'void 0', data: { rows: 3 }, stateVersion: 2 })

    // Undo hides the reply that shows the new revision.
    const undone = d.orch.getMessages(d.thread.id).find((message) => message.presentationParts?.some((part) => part.type === 'applet' && part.reference.revisionId === head.revisionId))!
    undone.hidden = true
    await d.send('Revise it again')
    expect(refusalOf(results.hiddenHead)?.message).toMatch(/newest revision is not shown in this conversation/)
    expect(refusalOf(results.hiddenHead)?.message).not.toContain(head.revisionId)
    expect(store.head(d.thread.id, shown.appletId)!.revisionId).toBe(head.revisionId)
  }, 30_000)

  it('without an applet store the call returns "Applets are off for this turn." and nothing is staged', async () => {
    let result: ToolCallResult | undefined
    const vendor = new VendorAdapter(async ({ mcp }) => {
      result = await callTool(mcp!, 'publish_applet', applet('One'))
      return 'No charts.'
    })
    d = await vendorDaemon([vendor])
    await d.send('Chart it')
    expect(result!.error).toBeUndefined()
    expect(refusalOf(result)).toMatchObject({ message: 'Applets are off for this turn.' })
    const reply = d.orch.getMessages(d.thread.id).filter((message) => message.role === 'assistant').at(-1)!
    expect(reply.content).toBe('No charts.')
    expect(vendor.bridges[0].sessionInstructions).not.toContain('In-thread applets')
    expect(vendor.bridges[0].turnPreamble).not.toContain('## Applets')
    expect(vendor.bridges[0].turnPreamble).not.toMatch(/Usable now: .*publish_applet/)
  }, 30_000)

  it('an unstamped call (no turn token) is refused before it can stage anything', async () => {
    let result: ToolCallResult | undefined
    const vendor = new VendorAdapter(async ({ mcp }) => {
      result = await callTool({ url: mcp!.url, token: mcp!.token }, 'publish_applet', applet('One'))
      return 'Plain.'
    })
    d = await vendorDaemon([vendor])
    d.orch.setAppletStore(new AppletStore(d.home, (threadId) => join(d!.home, 'applet-threads', threadId)))
    await d.send('Chart it')
    expect(result!.error).toMatchObject({ data: { reason: 'mousse_caller_not_live' } })
    const reply = d.orch.getMessages(d.thread.id).filter((message) => message.role === 'assistant').at(-1)!
    expect(fences(reply.content)).toBe(0)
  }, 30_000)

  it('preview_applet checks a draft as publishing would, stages nothing, and says when this service cannot render', async () => {
    const results: Record<string, ToolCallResult> = {}
    const vendor = new VendorAdapter(async ({ mcp }) => {
      results.viewport = await callTool(mcp!, 'preview_applet', { ...applet('Viewport'), css: 'main { min-height: 100dvh }' })
      results.publishViewport = await callTool(mcp!, 'publish_applet', { ...applet('Viewport'), css: 'main { min-height: 100dvh }' })
      results.frames = await callTool(mcp!, 'preview_applet', { ...applet('Frames'), frames: ['phone'] })
      results.draft = await callTool(mcp!, 'preview_applet', applet('Draft'))
      return 'Checked.'
    })
    d = await vendorDaemon([vendor])
    d.orch.setAppletStore(new AppletStore(d.home, (threadId) => join(d!.home, 'applet-threads', threadId)))
    await d.send('Chart it')

    expect(refusalOf(results.viewport)?.message).toBe(refusalOf(results.publishViewport)?.message)
    expect(refusalOf(results.frames)?.message).toMatch(/frames must name one to three of chat, panel, narrow/)
    // The test runs the service on plain Node: no Electron to render with, so the agent is told to publish without it.
    expect(results.draft.isError).toBeFalsy()
    expect(results.draft.text).toMatch(/^Preview is not available here: .*Publish without it\.$/)
    const reply = d.orch.getMessages(d.thread.id).filter((message) => message.role === 'assistant').at(-1)!
    expect(fences(reply.content)).toBe(0)
    expect(reply.presentationParts ?? []).toEqual([])
  }, 30_000)
})

describe('preview_applet renders what publishing would stage', () => {
  const page = applet('Costs')
  const report = { frames: [{ name: 'chat', width: 736, heights: [{ ms: 50, height: 120 }], ready: true, unsettled: false, errors: ['x is not defined'], console: [] }], image: { png: 'iVBORw0KGgo=', width: 736, height: 120, cropped: false }, ms: 1500 }
  const setup = (toolImages: boolean) => {
    const requests: unknown[] = []
    const prepared: Array<Record<string, unknown>> = []
    const tools = appletTools({
      appletPreview: () => ({ preview: async (request) => (requests.push(request), { result: report as never }) }),
      appearance: () => ({ get: () => ({ theme: 'light', accentColor: '#ff8800' }) as never })
    })
    const tool = tools.find((candidate) => candidate.name === 'preview_applet')!
    const onPrepareApplet = (args: Record<string, unknown>) => (prepared.push(args), { ...page, ...args, html: `${String(args.html)}<p>edited</p>`, stateVersion: 1 })
    const ctx = { signal: new AbortController().signal, turn: { toolImages, onPrepareApplet } } as unknown as Parameters<typeof tool.handler>[1]
    return { tool, ctx, requests, prepared }
  }

  it('sends the prepared source, not the arguments, and returns the report with a screenshot only when asked', async () => {
    const { tool, ctx, requests, prepared } = setup(true)
    const plain = await tool.handler({ ...page, frames: ['chat'] }, ctx)
    expect(prepared[0]).not.toHaveProperty('frames')
    expect(requests[0]).toMatchObject({ source: { html: '<h1>Costs</h1><p>edited</p>' }, frames: ['chat'], appearance: { colorScheme: 'light', tokens: { '--accent': '#ff8800' } } })
    expect(requests[0]).not.toHaveProperty('screenshot')
    expect(plain.text).toMatch(/^preview "Costs" · theme light · 1\.5 s\nchat 736: height 120\nflags: 1\n! error: x is not defined/)
    expect(plain.images).toBeUndefined()
    const shot = await tool.handler({ ...page, frames: ['chat'], screenshot: 'panel' }, ctx)
    expect(requests[1]).toMatchObject({ frames: ['chat', 'panel'], screenshot: 'panel' })
    expect(shot.images).toEqual([{ data: 'iVBORw0KGgo=', mimeType: 'image/png' }])
  })

  it('takes no screenshot a model cannot read, and still gives it the report', async () => {
    const { tool, ctx, requests } = setup(false)
    const result = await tool.handler({ ...page, screenshot: 'chat' }, ctx)
    expect(requests[0]).not.toHaveProperty('screenshot')
    expect(result.text).toMatch(/^preview "Costs"[\s\S]*\nscreenshot: none, this model cannot read images in tool results$/)
    expect(result.images).toBeUndefined()
  })
})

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

  it('publish_applet stages from files exactly what the same content inline stages, and refuses a part given twice', async () => {
    const at = folder()
    const page = applet('From files')
    writeFileSync(join(at, 'page.html'), page.html)
    writeFileSync(join(at, 'page.css'), page.css)
    writeFileSync(join(at, 'page.js'), page.js)
    const staged: unknown[] = []
    const [tool] = appletTools()
    const ctx = { turn: { projectPath: at, onPublishApplet: (args: unknown) => (staged.push(args), { queued: true }) } } as unknown as Parameters<typeof tool.handler>[1]
    const { html: _html, css: _css, js: _js, ...rest } = page
    expect((await tool.handler({ ...rest, htmlPath: 'page.html', cssPath: 'page.css', jsPath: join(at, 'page.js') }, ctx)).isError).toBeUndefined()
    await tool.handler(page, ctx)
    expect(staged).toHaveLength(2)
    expect(staged[0]).toEqual(staged[1])
    expect(refusalOf(await tool.handler({ ...rest, html: page.html, htmlPath: 'page.html' }, ctx))?.refused).toMatchObject({ code: 'invalid_arguments', message: 'Give html or htmlPath, not both.' })
    expect(staged).toHaveLength(2)
  })

  it('leaves an inline call as it is', () => {
    const args = { ...head, html: '<p>x</p>', css: '', js: '' }
    expect(appletFromFiles(args, undefined)).toEqual({ args })
  })

  it('reads a path relative to the thread\'s folder, and a part given neither way is empty', () => {
    expect(appletFromFiles({ ...head, htmlPath: 'page.html' }, folder())).toEqual({ args: { ...head, html: '<p>hi</p>', css: '', js: '' } })
  })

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

  it('refuses a file over the applet source limit, and a turn with no folder', () => {
    const at = folder()
    writeFileSync(join(at, 'big.js'), 'x'.repeat(APPLET_SOURCE_LIMIT + 1))
    expect(appletFromFiles({ ...head, jsPath: 'big.js' }, at)).toEqual({ refused: expect.stringMatching(/an applet's source is at most 512 KiB/) })
    expect(appletFromFiles({ ...head, htmlPath: 'page.html' }, undefined)).toEqual({ refused: expect.stringMatching(/no folder to read htmlPath from/) })
  })
})
