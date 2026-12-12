/**
 * One ownership pass (`withLifecyclePassScope`) checks each folder for links once, not once per record under it, and
 * can keep a log of what it read (`LifecycleReadLog`) that a later moment checks instead of reading it all again.
 * These cases pin what that must keep:
 * - a link is rejected at every component of a path, even after folders beside it were checked in the same pass;
 * - nothing a pass remembers outlives it: the next pass checks every folder again;
 * - the log reads as fresh only when nothing it noted changed, and sees a record replaced, added or removed, a folder
 *   swapped for a link, a file noted too soon after it changed, and a record this process wrote through any store.
 */
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { assertLifecyclePath, LIFECYCLE_READ_RACY_MS, LifecyclePassScope, LifecycleReadLog, ResourceLifecycleStore, withLifecyclePassScope } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { registerThreadLifecycleGate } from '../src/mms/queue/ThreadLifecycleAdmission'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const tempRoot = (): string => { const root = mkdtempSync(join(tmpdir(), 'lifecycle-pass-')); roots.push(root); return root }
const link = (target: string, path: string): void => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
/** Past the time within which a change can't be told from the one before it by its signature. */
const settle = (): Promise<void> => new Promise((resume) => setTimeout(resume, LIFECYCLE_READ_RACY_MS + 50))

describe('link checks within one pass', () => {
  it('checks each folder once per pass, and every folder again in the next pass', () => {
    const root = tempRoot()
    const folder = join(root, 'a', 'b', 'c')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'x.json'), '{}')
    writeFileSync(join(folder, 'y.json'), '{}')
    const pass = new LifecyclePassScope()
    withLifecyclePassScope(pass, () => assertLifecyclePath(root, join(folder, 'x.json')))
    // The file, its three folders and the root.
    expect(pass.linkChecks).toBe(5)
    withLifecyclePassScope(pass, () => assertLifecyclePath(root, join(folder, 'y.json')))
    // Only the new file: its folders were checked.
    expect(pass.linkChecks).toBe(6)
    const next = new LifecyclePassScope()
    withLifecyclePassScope(next, () => assertLifecyclePath(root, join(folder, 'y.json')))
    expect(next.linkChecks).toBe(5)
  })

  it.each([0, 1, 2, 3])('rejects a link at component %i even after the folders beside it were checked', (depth) => {
    const root = tempRoot()
    const names = ['a', 'b', 'c', 'd']
    const parent = join(root, ...names.slice(0, depth))
    const real = join(root, 'real')
    mkdirSync(join(real, ...names.slice(depth + 1)), { recursive: true })
    mkdirSync(join(parent, 'beside'), { recursive: true })
    link(real, join(parent, names[depth]!))
    const pass = new LifecyclePassScope()
    withLifecyclePassScope(pass, () => {
      assertLifecyclePath(root, join(parent, 'beside', 'missing.json'))
      expect(() => assertLifecyclePath(root, join(root, ...names, 'record.json'))).toThrow('link')
      // A rejected path is never remembered as checked.
      expect(() => assertLifecyclePath(root, join(root, ...names, 'record.json'))).toThrow('link')
    })
  })

  it('a folder swapped for a link after one pass checked it is rejected by the next', () => {
    const root = tempRoot()
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    withLifecyclePassScope(new LifecyclePassScope(), () => assertLifecyclePath(root, join(root, 'a', 'b', 'x.json')))
    renameSync(join(root, 'a', 'b'), join(root, 'a', 'b-real'))
    link(join(root, 'a', 'b-real'), join(root, 'a', 'b'))
    expect(() => withLifecyclePassScope(new LifecyclePassScope(), () => assertLifecyclePath(root, join(root, 'a', 'b', 'x.json')))).toThrow('link')
  })
})

describe('the read log of a pass', () => {
  async function records() {
    const root = tempRoot()
    const folder = join(root, 'records')
    mkdirSync(folder)
    writeFileSync(join(folder, 'a.json'), '{"v":1}')
    await settle()
    const log = new LifecycleReadLog()
    log.noteFile(folder)
    log.noteFile(join(folder, 'a.json'))
    return { root, folder, log }
  }

  it('reads as fresh when nothing it noted changed', async () => {
    const { log } = await records()
    expect(log.racy).toBeUndefined()
    expect(log.size).toBe(2)
    expect(log.check()).toBe('fresh')
  })

  it('sees a record replaced through a rename', async () => {
    const { folder, log } = await records()
    writeFileSync(join(folder, 'a.json.tmp'), '{"v":2}')
    renameSync(join(folder, 'a.json.tmp'), join(folder, 'a.json'))
    expect(log.check()).toEqual({ changed: expect.any(String) })
  })

  it('sees a record added beside the ones it read', async () => {
    const { folder, log } = await records()
    writeFileSync(join(folder, 'b.json'), '{}')
    expect(log.check()).toEqual({ changed: folder })
  })

  it('sees a record removed', async () => {
    const { folder, log } = await records()
    rmSync(join(folder, 'a.json'))
    expect(log.check()).toEqual({ changed: expect.any(String) })
  })

  it('sees a folder a link check passed swapped for a link', async () => {
    const root = tempRoot()
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    writeFileSync(join(root, 'a', 'b', 'x.json'), '{}')
    await settle()
    const log = new LifecycleReadLog()
    withLifecyclePassScope(new LifecyclePassScope(log), () => assertLifecyclePath(root, join(root, 'a', 'b', 'x.json')))
    expect(log.check()).toBe('fresh')
    renameSync(join(root, 'a', 'b'), join(root, 'a', 'b-real'))
    link(join(root, 'a', 'b-real'), join(root, 'a', 'b'))
    expect(log.check()).toEqual({ changed: join(root, 'a', 'b') })
  })

  it('reads a file noted right after it changed as changed', () => {
    const root = tempRoot()
    const path = join(root, 'fresh.json')
    writeFileSync(path, '{}')
    const log = new LifecycleReadLog()
    log.noteFile(path)
    expect(log.racy).toBe(path)
    expect(log.check()).toEqual({ changed: path })
  })

  it('reads as changed once this process writes a lifecycle record through any store', async () => {
    const home = tempRoot()
    const store = new ResourceLifecycleStore({ profileId: 'profile-a', profileHome: home })
    registerThreadLifecycleGate(home, store)
    await settle()
    const log = new LifecycleReadLog()
    expect(log.check()).toBe('fresh')
    store.registerTask({ taskId: 'task', location: join(home, 'thread-data', 'standalone', 'task'), creating: true })
    expect(log.check()).toEqual({ changed: expect.stringContaining('this process wrote') })
  })
})
