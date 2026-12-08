/**
 * A project whose folder is gone (deleted, moved, or on a drive that is not connected) is marked `folderMissing` by the
 * computer that holds it, in its windows' list and in the list it sends the user's other computers. The mark is never
 * saved, and clears when the folder is back or the project is pointed at another folder.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsListsSource } from '../src/mms/bridge/remote/MmsListsSource'
import type { ProtocolEventRequest } from '../src/mms/events'
import type { Project } from '../src/shared/types'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'mousse-folder-missing-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

const folder = (name: string): string => {
  const path = join(home, name)
  mkdirSync(path, { recursive: true })
  return path
}

describe('checkFolders', () => {
  // What can be at the project's path, and the mark it gets.
  const rows: Array<[string, (path: string) => void, boolean]> = [
    ['a folder', () => {}, false],
    ['nothing (deleted or moved)', (path) => rmSync(path, { recursive: true }), true],
    ['a file in its place', (path) => { rmSync(path, { recursive: true }); writeFileSync(path, '') }, true]
  ]
  it.each(rows)('marks a project whose path holds %s', async (_kind, make, missing) => {
    const projects = new ProjectManager(home)
    const path = folder('app')
    const project = projects.openProject(path)
    make(path)
    expect(await projects.checkFolders()).toBe(missing)
    expect(projects.getProject(project.id)!.folderMissing).toBe(missing || undefined)
    // Looking again with nothing new changes nothing.
    expect(await projects.checkFolders()).toBe(false)
  })

  it('clears the mark when the folder is back, and never saves it', async () => {
    const projects = new ProjectManager(home)
    const path = folder('app')
    const project = projects.openProject(path)
    rmSync(path, { recursive: true })
    await projects.checkFolders()
    projects.setProjectPinned(project.id, true)
    const saved = JSON.parse(readFileSync(join(home, 'projects.json'), 'utf8')) as Project[]
    expect(saved[0]).not.toHaveProperty('folderMissing')
    expect(new ProjectManager(home).getProject(project.id)!.folderMissing).toBeUndefined()

    mkdirSync(path)
    expect(await projects.checkFolders()).toBe(true)
    expect(projects.getProject(project.id)!.folderMissing).toBeUndefined()
  })

  it('clears the mark when the project is pointed at another folder', async () => {
    const projects = new ProjectManager(home)
    const path = folder('app')
    const project = projects.openProject(path)
    rmSync(path, { recursive: true })
    await projects.checkFolders()
    projects.setProjectPath(project.id, folder('moved'))
    expect(projects.getProject(project.id)!.folderMissing).toBeUndefined()
  })

  it('tells the watcher only when a mark changes', async () => {
    const projects = new ProjectManager(home)
    const path = folder('app')
    projects.openProject(path)
    const changed = vi.fn()
    const stop = projects.watchFolders(changed, 20)
    try {
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(changed).not.toHaveBeenCalled()
      rmSync(path, { recursive: true })
      await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(changed).toHaveBeenCalledTimes(1)
    } finally {
      stop()
    }
  })
})

describe('a project whose folder is gone when Mousse starts', () => {
  afterEach(() => { delete process.env.MOUSSE_HOME })

  it("is marked in this computer's windows and in the list sent to the user's other computers", async () => {
    process.env.MOUSSE_HOME = home
    const path = folder('calur')
    const project = new ProjectManager(home).openProject(path)
    rmSync(path, { recursive: true })

    const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    const pushed: ProtocolEventRequest[] = []
    mms.events.on('protocol:event', (event) => pushed.push(event as ProtocolEventRequest))
    try {
      await mms.start()
      // The windows hear it as a `projects.updated`, as a request that changed the projects would raise.
      await vi.waitFor(() => {
        const update = pushed.find((event) => event.type === 'projects.updated')
        expect((update?.data as { projects: Project[] } | undefined)?.projects).toMatchObject([{ id: project.id, folderMissing: true }])
      })
      for (const options of [{}, { private: true }]) {
        const lists = new MmsListsSource(mms, undefined, options).snapshot()
        expect(lists.projects, JSON.stringify(options)).toMatchObject([{ id: project.id, folderMissing: true }])
      }
    } finally {
      await mms.stop()
    }
  }, 30_000)
})
