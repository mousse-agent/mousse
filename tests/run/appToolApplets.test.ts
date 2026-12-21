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
import { APPLET_SOURCE_LIMIT, validateAppletSubmission } from '../../src/shared/applets'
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
      return { queued: true, title: (value as { title: string }).title }
    }))
    expect(create.isError).toBeUndefined()
    expect(JSON.parse(create.text)).toMatchObject({ queued: true, title: 'T', operation: 'create' })
    expect(published[0]).toMatchObject({ html: '<p>hi</p>', css: '', js: '' })

    const revise = await tool.handler(
      { schemaVersion: 1, appletId: 'app-1', expectedRevision: 'rev-1', edits: [{ part: 'html', old_str: 'hi', new_str: 'bye' }] },
      ctx((value) => {
        published.push(value)
        return { queued: true, title: 'T' }
      })
    )
    expect(revise.isError).toBeUndefined()
    expect(JSON.parse(revise.text)).toMatchObject({ queued: true, title: 'T', operation: 'revision', appletId: 'app-1', expectedRevision: 'rev-1' })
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
    const failed = await tool.handler({ ...base, appletId: 'app-1' }, ctx(() => ({ queued: true })))
    expect(refusalOf(failed)?.code).toBe('invalid_arguments')
  })
})
