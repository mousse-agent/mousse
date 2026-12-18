/**
 * `publish_applet` from a vendor runtime (PR 2 §2): the turn stages applets for its response when an
 * applet store is set, and the runtime is told about applets in its session text and turn preamble. Its parts may be
 * files in the thread's folder (#761).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appletFromFiles } from '../../src/mms/run/mcp/appTools/applets'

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
