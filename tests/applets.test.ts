import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Script } from 'node:vm'
import { join } from 'node:path'
import { APPLET_SOURCE_LIMIT, APPLET_STATE_LIMIT, extractAppletParts, validateAppletSubmission } from '../src/shared/applets'
import { AppletStore, exportAppletHtml } from '../src/mms/applets/AppletStore'
import {
  publishAppletPresentation,
  recoverAppletPresentation
} from '../src/mms/applets/publishPresentation'
const source = {
  schemaVersion: 1,
  title: 'Calculator',
  description: 'Illustrative costs',
  html: '<main>Costs</main>',
  css: 'main{color:red}',
  js: 'document.body.dataset.ready="true"'
}
const fence = (value: unknown) => '```mousse-applet\n' + JSON.stringify(value) + '\n```\n'
const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'mousse-applets-'))
  directories.push(home)
  const resolve = (threadId: string) => {
    if (!['one', 'two', 'three'].includes(threadId)) throw new Error('Unknown thread')
    return join(home, threadId)
  }
  return { home, store: new AppletStore(home, resolve), resolve }
}
describe('explicit applet extraction', () => {
  it('keeps ordinary code and partial streaming inert', () => {
    const content = '```html\n<script>alert(1)</script>\n```\n' + fence(source)
    expect(extractAppletParts(content, false)).toEqual([{ type: 'text', text: content }])
    expect(extractAppletParts(content, true).map((part) => part.type)).toEqual([
      'text',
      'submission'
    ])
    expect(extractAppletParts('```mousse-applet\n{}', true)[0].type).toBe('text')
  })
  it('rejects ownership fields, unsafe update paths, oversize input and circular JSON', () => {
    expect(() => validateAppletSubmission({ ...source, profileId: 'other' })).toThrow('unsupported')
    expect(() =>
      validateAppletSubmission({ ...source, appletId: '../other', expectedRevision: 'revision' })
    ).toThrow('Invalid')
    expect(() =>
      validateAppletSubmission({ ...source, html: 'x'.repeat(APPLET_SOURCE_LIMIT) })
    ).toThrow('512 KiB')
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() => validateAppletSubmission({ ...source, data: circular })).toThrow('JSON')
  })
})
describe('durable applet publication', () => {
  it('survives restart, deduplicates retries and preserves immutable revisions', () => {
    const { home, store, resolve } = fixture()
    const input = { threadId: 'one', messageId: 'message1', turnId: 'turn1', submission: source }
    const first = store.publish(input)
    const restarted = new AppletStore(home, resolve)
    expect(restarted.publish(input)).toEqual(first)
    expect(() =>
      restarted.publish({ ...input, submission: { ...source, title: 'Changed' } })
    ).toThrow('retry changed')
    const second = restarted.publish({
      ...input,
      messageId: 'message2',
      turnId: 'turn2',
      submission: {
        ...source,
        title: 'Updated',
        appletId: first.appletId,
        expectedRevision: first.revisionId
      }
    })
    expect(restarted.load('one', first.appletId, first.revisionId).title).toBe('Calculator')
    expect(second.previousRevisionId).toBe(first.revisionId)
    expect(restarted.list('one')[0].revisionId).toBe(second.revisionId)
    expect(() =>
      restarted.publish({
        ...input,
        messageId: 'message3',
        turnId: 'turn3',
        submission: { ...source, appletId: first.appletId, expectedRevision: first.revisionId }
      })
    ).toThrow('revision changed')
  })
  it('rejects cross-thread access and tampered source', () => {
    const { home, store } = fixture()
    const first = store.publish({
      threadId: 'one',
      messageId: 'm',
      turnId: 't',
      submission: source
    })
    expect(() => store.load('two', first.appletId, first.revisionId)).toThrow()
    expect(() => store.load('one', '../one', first.revisionId)).toThrow('identifier')
    const path = join(home, 'one', 'applets', first.appletId, `${first.revisionId}.json`)
    const corrupt = JSON.parse(readFileSync(path, 'utf8'))
    corrupt.source.js = 'corrupted'
    writeFileSync(path, JSON.stringify(corrupt))
    expect(() => store.load('one', first.appletId, first.revisionId)).toThrow('integrity')
  })
  it('retains compatible state, rejects stale saves, and resets incompatible revisions', () => {
    const { store } = fixture()
    const first = store.publish({
      threadId: 'one',
      messageId: 'm1',
      turnId: 't1',
      submission: source
    })
    store.saveState('one', first.appletId, first.revisionId, { slider: 10 })
    expect(() =>
      store.saveState('one', first.appletId, first.revisionId, 'x'.repeat(APPLET_STATE_LIMIT))
    ).toThrow('64 KiB')
    const second = store.publish({
      threadId: 'one',
      messageId: 'm2',
      turnId: 't2',
      submission: { ...source, appletId: first.appletId, expectedRevision: first.revisionId }
    })
    expect(store.loadState('one', second.appletId, second.revisionId)).toEqual({ slider: 10 })
    expect(() => store.saveState('one', first.appletId, first.revisionId, {})).toThrow('stale')
    store.saveState('one', second.appletId, second.revisionId, { slider: 20 })
    expect(store.loadState('one', first.appletId, first.revisionId)).toEqual({ slider: 10 })
    const third = store.publish({
      threadId: 'one',
      messageId: 'm3',
      turnId: 't3',
      submission: {
        ...source,
        stateVersion: 2,
        appletId: second.appletId,
        expectedRevision: second.revisionId
      }
    })
    expect(store.loadState('one', third.appletId, third.revisionId)).toBeNull()
  })
  it('exports offline sandboxed HTML without injecting supplied source into host markup', () => {
    const exported = exportAppletHtml(
      validateAppletSubmission({ ...source, title: '</script><script>evil()</script>' })
    )
    const hostScript = exported.slice(
      exported.indexOf('<script>') + 8,
      exported.lastIndexOf('</script>')
    )
    expect(() => new Script(hostScript)).not.toThrow()
    expect(exported).toContain('sandbox="allow-scripts"')
    expect(exported).toContain("connect-src 'none'")
    expect(exported).not.toContain('</script><script>evil()')
  })
})

describe('completed-message applet presentation', () => {
  it('keeps ordinary prose unchanged and durably publishes ordered references across restart', () => {
    const { home, store, resolve } = fixture()
    const input = {
      threadId: 'one',
      messageId: 'm',
      turnId: 't',
      content: 'Before\n' + fence(source) + 'After'
    }
    expect(publishAppletPresentation(store, { ...input, content: 'Ordinary text' })).toBeUndefined()
    const parts = publishAppletPresentation(store, input)
    expect(parts?.map((part) => part.type)).toEqual(['text', 'applet', 'text'])
    expect(publishAppletPresentation(new AppletStore(home, resolve), input)).toEqual(parts)
  })
  it('preserves malformed or conflicting source without failing the assistant turn', () => {
    const { store } = fixture()
    const input = { threadId: 'one', messageId: 'm', turnId: 't', content: fence(source) }
    publishAppletPresentation(store, input)
    const failed = publishAppletPresentation(store, {
      ...input,
      content: fence({ ...source, title: 'Changed retry' })
    })
    expect(failed?.[0].type).toBe('text')
    expect(JSON.stringify(failed)).toContain('publication failed')
    expect(JSON.stringify(failed)).toContain('Changed retry')
    const invalid = publishAppletPresentation(store, {
      ...input,
      content: '```mousse-applet\ninvalid\n```'
    })
    expect(JSON.stringify(invalid)).toContain('invalid JSON')
  })
})

describe('publication crash recovery', () => {
  it('recovers a committed bundle when the transcript reference or index was not saved', () => {
    const { home, store, resolve } = fixture()
    const input = {
      threadId: 'one',
      messageId: 'm1',
      turnId: 't1',
      content: 'Before\n' + fence(source) + 'After'
    }
    const first = store.publish({ ...input, submission: source })
    rmSync(join(home, 'one', 'applets', 'index.json'))
    const restarted = new AppletStore(home, resolve)
    const recovered = recoverAppletPresentation(restarted, input)
    expect(recovered?.map((part) => part.type)).toEqual(['text', 'applet', 'text'])
    const part = recovered?.[1]
    expect(part?.type === 'applet' ? part.reference.revisionId : null).toBe(first.revisionId)
    expect(restarted.list('one')[0].revisionId).toBe(first.revisionId)
    expect(restarted.publish({ ...input, submission: source })).toEqual(first)
  })
  it('never creates a bundle for historical source without a matching durable publication', () => {
    const { store } = fixture()
    const input = { threadId: 'one', messageId: 'm1', turnId: 't1', content: fence(source) }
    expect(recoverAppletPresentation(store, input)).toBeUndefined()
    expect(store.list('one')).toEqual([])
    store.publish({ ...input, submission: source })
    expect(recoverAppletPresentation(store, { ...input, messageId: 'different' })).toBeUndefined()
    expect(recoverAppletPresentation(store, { ...input, turnId: 'different' })).toBeUndefined()
    expect(
      recoverAppletPresentation(store, { ...input, content: fence({ ...source, js: 'changed' }) })
    ).toBeUndefined()
  })
  it('recovers an orphan old revision without rewinding a newer durable head', () => {
    const { home, store } = fixture()
    const firstInput = { threadId: 'one', messageId: 'm1', turnId: 't1', submission: source }
    const first = store.publish(firstInput)
    const updated = store.publish({
      threadId: 'one',
      messageId: 'm2',
      turnId: 't2',
      submission: { ...source, appletId: first.appletId, expectedRevision: first.revisionId }
    })
    const path = join(home, 'one', 'applets', 'index.json')
    const index = JSON.parse(readFileSync(path, 'utf8'))
    index.receipts = {}
    writeFileSync(path, JSON.stringify(index))
    expect(store.recoverPublication(firstInput)?.revisionId).toBe(first.revisionId)
    expect(store.list('one')[0].revisionId).toBe(updated.revisionId)
  })
})

describe('forking applets', () => {
  it('copies revisions up to the fork point, isolates state, survives source deletion, and forks a fork', () => {
    const { home, store } = fixture()
    const rev1 = store.publish({ threadId: 'one', messageId: 'm1', turnId: 't1', submission: source })
    store.saveState('one', rev1.appletId, rev1.revisionId, { slider: 10 })
    const rev2 = store.publish({
      threadId: 'one',
      messageId: 'm2',
      turnId: 't2',
      submission: { ...source, title: 'Rev 2', appletId: rev1.appletId, expectedRevision: rev1.revisionId }
    })
    store.saveState('one', rev2.appletId, rev2.revisionId, { slider: 20 })
    // A revision created after the fork point in the source must never become the fork's head.
    const rev3 = store.publish({
      threadId: 'one',
      messageId: 'm3',
      turnId: 't3',
      submission: { ...source, title: 'Rev 3', appletId: rev1.appletId, expectedRevision: rev2.revisionId }
    })
    store.saveState('one', rev3.appletId, rev3.revisionId, { slider: 30 })

    const refOf = (bundle: typeof rev1) => ({
      appletId: bundle.appletId,
      revisionId: bundle.revisionId,
      sourceHash: bundle.sourceHash,
      title: bundle.title,
      description: bundle.description
    })

    // Empty references create no directory.
    store.forkApplets('one', 'two', [])
    expect(existsSync(join(home, 'two', 'applets'))).toBe(false)

    // Fork at rev2 with cloned message ids.
    store.forkApplets('one', 'two', [
      { reference: refOf(rev1), messageId: 'fork-m1' },
      { reference: refOf(rev2), messageId: 'fork-m2' }
    ])
    expect(store.head('two', rev1.appletId)?.revisionId).toBe(rev2.revisionId)
    expect(store.load('two', rev1.appletId, rev1.revisionId)).toMatchObject({
      threadId: 'two',
      messageId: 'fork-m1',
      turnId: 't1',
      title: 'Calculator'
    })
    expect(store.load('two', rev2.appletId, rev2.revisionId)).toMatchObject({
      threadId: 'two',
      messageId: 'fork-m2',
      turnId: 't2',
      previousRevisionId: rev1.revisionId
    })
    expect(() => store.load('two', rev3.appletId, rev3.revisionId)).toThrow()
    expect(store.loadState('two', rev2.appletId, rev2.revisionId)).toEqual({ slider: 20 })
    const forkIndex = JSON.parse(readFileSync(join(home, 'two', 'applets', 'index.json'), 'utf8'))
    expect(forkIndex.receipts).toEqual({})

    // State mutations are isolated between fork and source.
    store.saveState('two', rev2.appletId, rev2.revisionId, { slider: 99 })
    expect(store.loadState('one', rev2.appletId, rev2.revisionId)).toEqual({ slider: 20 })
    expect(store.loadState('one', rev3.appletId, rev3.revisionId)).toEqual({ slider: 30 })

    // Forking a fork works, and deleting the original source leaves both intact.
    store.forkApplets('two', 'three', [{ reference: refOf(rev2), messageId: 'fork2-m2' }])
    rmSync(join(home, 'one'), { recursive: true, force: true })
    expect(store.load('two', rev2.appletId, rev2.revisionId).threadId).toBe('two')
    expect(store.loadState('two', rev2.appletId, rev2.revisionId)).toEqual({ slider: 99 })
    expect(store.load('three', rev2.appletId, rev2.revisionId).threadId).toBe('three')
    expect(store.loadState('three', rev2.appletId, rev2.revisionId)).toEqual({ slider: 99 })
    expect(store.head('three', rev2.appletId)?.revisionId).toBe(rev2.revisionId)
  })

  it('carries ancestor revisions and saved state when only a newer revision is referenced (e.g. across /clear)', () => {
    const { store } = fixture()
    const rev1 = store.publish({ threadId: 'one', messageId: 'm1', turnId: 't1', submission: source })
    store.saveState('one', rev1.appletId, rev1.revisionId, { count: 7 })
    const rev2 = store.publish({
      threadId: 'one',
      messageId: 'm2',
      turnId: 't2',
      submission: { ...source, title: 'Rev 2', appletId: rev1.appletId, expectedRevision: rev1.revisionId }
    })

    store.forkApplets('one', 'two', [
      {
        reference: {
          appletId: rev2.appletId,
          revisionId: rev2.revisionId,
          sourceHash: rev2.sourceHash,
          title: rev2.title,
          description: rev2.description
        },
        messageId: 'fork-m2'
      }
    ])

    expect(store.load('two', rev1.appletId, rev1.revisionId)).toMatchObject({
      threadId: 'two',
      messageId: 'm1'
    })
    expect(store.load('two', rev2.appletId, rev2.revisionId)).toMatchObject({
      threadId: 'two',
      messageId: 'fork-m2',
      previousRevisionId: rev1.revisionId
    })
    expect(store.loadState('two', rev2.appletId, rev2.revisionId)).toEqual({ count: 7 })
  })

  it('skips missing source bundles and absent source applet directories cleanly', () => {
    const { home, store } = fixture()
    const rev1 = store.publish({ threadId: 'one', messageId: 'm1', turnId: 't1', submission: source })
    rmSync(join(home, 'one', 'applets', rev1.appletId, `${rev1.revisionId}.json`))
    store.forkApplets('one', 'two', [
      {
        reference: {
          appletId: rev1.appletId,
          revisionId: rev1.revisionId,
          sourceHash: rev1.sourceHash,
          title: rev1.title,
          description: rev1.description
        }
      }
    ])
    expect(existsSync(join(home, 'two', 'applets'))).toBe(false)

    // Source thread without an applets/ directory is a clean no-op.
    store.forkApplets('two', 'three', [
      {
        reference: {
          appletId: rev1.appletId,
          revisionId: rev1.revisionId,
          sourceHash: rev1.sourceHash,
          title: rev1.title,
          description: rev1.description
        }
      }
    ])
    expect(existsSync(join(home, 'three', 'applets'))).toBe(false)
  })
})
