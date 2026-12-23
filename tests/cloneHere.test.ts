import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cloneHere, type CloneHereServices } from '../src/mms/sourceControl/cloneHere'
import type { Project } from '../src/shared/types'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
const action = { via: 'device', label: 'Clone repository' } as const

let root: string
let source: string
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'clone-here-')))
  // The repository "on GitHub": main, and a branch the other computer's draft is on.
  source = join(root, 'source')
  mkdirSync(source)
  git(source, 'init', '-q', '-b', 'main')
  git(source, 'config', 'user.email', 'test@example.com')
  git(source, 'config', 'user.name', 'Test')
  writeFileSync(join(source, 'README.md'), 'main')
  writeFileSync(join(source, '.gitattributes'), 'z-checkout.txt filter=retry-fixture\n')
  writeFileSync(join(source, 'z-checkout.txt'), 'checkout')
  git(source, 'add', '.')
  git(source, 'commit', '-q', '-m', 'main')
  git(source, 'switch', '-q', '-c', 'feature')
  writeFileSync(join(source, 'feature.txt'), 'feature')
  git(source, 'add', '.')
  git(source, 'commit', '-q', '-m', 'feature')
  git(source, 'switch', '-q', 'main')
})
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A clone from the local repository, where `gh repo clone` would fetch from GitHub; projects are kept in a list. */
function services(overrides: Partial<CloneHereServices> = {}): CloneHereServices & { projects: Project[] } {
  const projects: Project[] = []
  return {
    projects,
    clone: async ({ destination }) => {
      execFileSync('git', ['clone', '-q', source, destination], { windowsHide: true })
      return destination
    },
    openProject: (path) => {
      const project = { id: `p${projects.length}`, name: 'web-app', path, createdAt: '', order: 0 }
      projects.push(project)
      return project
    },
    homes: [join(root, 'mousse-home')],
    ...overrides
  }
}

describe('a clone for a window of this computer', () => {
  it('goes into a hidden folder, which another computer may not name', async () => {
    const path = join(root, '.hidden', 'web-app')
    const input = { repository: 'acme/web-app', path }
    await expect(cloneHere(input, services(), action)).rejects.toMatchObject({ code: 'project_refused' })
    expect((await cloneHere(input, services({ local: true }), action)).project.path).toBe(path)
  })
})

describe('a clone for another computer', () => {
  it.each([
    ['a branch the repository has', 'feature', 'feature', 'feature'],
    ['a branch it does not have', 'gone', 'main', undefined],
    ['a missing branch named like a file', 'README.md', 'main', undefined],
    ['no branch', undefined, 'main', undefined]
  ])('with %s, checks out %s', async (_label, branch, head, reported) => {
    const path = join(root, `web-app-${branch ?? 'none'}`)
    const here = services()
    const result = await cloneHere({ repository: 'acme/web-app', path, ...(branch ? { branch } : {}) }, here, action)
    expect(git(path, 'branch', '--show-current')).toBe(head)
    expect(result.branch).toBe(reported)
    expect(here.projects.map((project) => project.path)).toEqual([path])
  })

  // Git can leave .git and checked-out files when a required filter fails. The final path must stay usable.
  it('retries at the same path after a real failed checkout leaves a partial clone', async () => {
    const parent = join(root, 'retry')
    const path = join(parent, 'web-app')
    mkdirSync(path, { recursive: true })
    const normal = services()
    const failing = services({ clone: async ({ destination }) => {
      try {
        git(parent, '-c', 'filter.retry-fixture.smudge=git not-a-fixture-command',
          '-c', 'filter.retry-fixture.required=true', 'clone', '-q', source, destination)
      } catch (error) {
        expect(existsSync(join(destination, '.git'))).toBe(true)
        expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('main')
        throw error
      }
      throw new Error('The fixture checkout should fail')
    } })
    const input = { repository: 'acme/web-app', path }
    await expect(cloneHere(input, failing, action)).rejects.toMatchObject({
      code: 'clone_failed', details: { reason: 'checkout', gitOutput: expect.arrayContaining([expect.stringContaining('external filter')]) }
    })
    expect(readdirSync(parent)).toEqual(['web-app'])
    expect(readdirSync(path)).toEqual([])
    expect(failing.projects).toEqual([])

    await expect(cloneHere(input, normal, action)).resolves.toMatchObject({ project: { path } })
    expect(git(path, 'rev-parse', 'HEAD')).toBe(git(source, 'rev-parse', 'HEAD'))
    expect(git(path, 'status', '--porcelain')).toBe('')
    expect(readFileSync(join(path, 'z-checkout.txt'), 'utf8')).toBe('checkout')
    expect(readdirSync(parent)).toEqual(['web-app'])
  })

  it('keeps a complete, usable clone when project registration fails', async () => {
    const parent = join(root, 'register')
    const path = join(parent, 'web-app')
    const here = services({ openProject: (folder) => {
      writeFileSync(join(folder, 'notes.txt'), 'mine')
      throw new Error('no database')
    } })
    await expect(cloneHere({ repository: 'acme/web-app', path }, here, action)).rejects.toMatchObject({
      code: 'project_registration_failed', message: expect.stringContaining('Open the cloned folder')
    })
    expect(git(path, 'branch', '--show-current')).toBe('main')
    expect(readFileSync(join(path, 'notes.txt'), 'utf8')).toBe('mine')
    expect(readdirSync(parent)).toEqual(['web-app'])
  })

  it('leaves the destination unpublished if switching to an existing branch fails', async () => {
    const path = join(root, 'locked', 'web-app')
    const normal = services()
    const here = services({ clone: async (input, requested) => {
      await normal.clone(input, requested)
      writeFileSync(join(input.destination, '.git', 'index.lock'), '')
      return input.destination
    } })
    await expect(cloneHere({ repository: 'acme/web-app', path, branch: 'feature' }, here, action)).rejects.toMatchObject({
      code: 'clone_failed', message: expect.stringContaining('index.lock')
    })
    expect(existsSync(path)).toBe(false)
    expect(here.projects).toEqual([])
  })

  it.each(['missing', 'empty'])('preserves files that appear in a %s destination during the clone', async (prior) => {
    const parent = join(root, `race-${prior}`)
    const path = join(parent, 'web-app')
    mkdirSync(prior === 'empty' ? path : parent, { recursive: true })
    const normal = services()
    const here = services({ clone: async (input, requested) => {
      await normal.clone(input, requested)
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, 'notes.txt'), 'mine')
      return input.destination
    } })
    await expect(cloneHere({ repository: 'acme/web-app', path }, here, action)).rejects.toMatchObject({ code: 'project_refused' })
    expect(readdirSync(parent)).toEqual(['web-app'])
    expect(readdirSync(path)).toEqual(['notes.txt'])
    expect(readFileSync(join(path, 'notes.txt'), 'utf8')).toBe('mine')
    expect(here.projects).toEqual([])
  })

  it('makes the missing parent folders and removes them again if Git fails', async () => {
    const path = join(root, 'new', 'deeper', 'web-app')
    const here = services()
    await cloneHere({ repository: 'acme/web-app', path }, here, action)
    expect(git(path, 'branch', '--show-current')).toBe('main')
    expect(here.projects.map((project) => project.path)).toEqual([path])

    mkdirSync(join(root, 'kept'))
    const failing = services({ clone: async () => { throw new Error('gh failed') } })
    await expect(cloneHere({ repository: 'acme/web-app', path: join(root, 'kept', 'made', 'web-app') }, failing, action)).rejects.toThrow()
    expect(readdirSync(join(root, 'kept'))).toEqual([])
  })

  it('a failed clone removes only the folders it made that are empty again: another clone in the same new folder keeps its project', async () => {
    mkdirSync(join(root, 'code'))
    // While this clone runs, another clone into the same new folder puts its project there.
    const meanwhile: Partial<CloneHereServices> = {
      clone: async () => {
        mkdirSync(join(root, 'code', 'new', 'other-app'), { recursive: true })
        writeFileSync(join(root, 'code', 'new', 'other-app', 'README.md'), 'theirs')
        throw new Error('gh failed')
      }
    }
    await expect(cloneHere({ repository: 'acme/web-app', path: join(root, 'code', 'new', 'deeper', 'web-app') }, services(meanwhile), action)).rejects.toThrow()
    // Its own empty folder went; the shared one stays with the other project in it, and so does the folder above.
    expect(existsSync(join(root, 'code', 'new', 'deeper'))).toBe(false)
    expect(readdirSync(join(root, 'code', 'new'))).toEqual(['other-app'])
    expect(readdirSync(join(root, 'code', 'new', 'other-app'))).toEqual(['README.md'])
  })

  it('refuses before cloning or making a folder: one with files, one in the data folder, a file in the way, and a new hidden folder', async () => {
    const full = join(root, 'full')
    mkdirSync(full)
    writeFileSync(join(full, 'mine.txt'), 'mine')
    writeFileSync(join(root, 'a-file'), 'file')
    mkdirSync(join(root, 'mousse-home'), { recursive: true })
    const clone = vi.fn(async () => '')
    const refused = [full, join(root, 'mousse-home', 'new', 'web-app'), join(root, 'a-file', 'new', 'web-app'), join(root, 'out', '.hidden', 'web-app')]
    // Windows: the folder "streamed" by its stream's spelling, which name checks would not know.
    if (process.platform === 'win32') refused.push(join(root, 'streamed::$INDEX_ALLOCATION', 'web-app'))
    for (const path of refused) {
      await expect(cloneHere({ repository: 'acme/web-app', path }, services({ clone }), action), path).rejects.toThrow()
    }
    expect(clone).not.toHaveBeenCalled()
    expect(readdirSync(full)).toEqual(['mine.txt'])
    expect(existsSync(join(root, 'mousse-home', 'new'))).toBe(false)
    expect(existsSync(join(root, 'out'))).toBe(false)
    expect(existsSync(join(root, 'streamed'))).toBe(false)
  })

  it('a device with Full control here may name a hidden folder or one in the data folder; a network path stays refused for it too', async () => {
    const here = services({ fullControl: true })
    const hidden = join(root, 'full-control', '.config', 'web-app')
    const data = join(root, 'mousse-home', 'clones', 'web-app')
    for (const path of [hidden, data]) await cloneHere({ repository: 'acme/web-app', path }, here, action)
    expect(here.projects.map((project) => project.path)).toEqual([hidden, data])
    expect(git(hidden, 'branch', '--show-current')).toBe('main')
    if (process.platform === 'win32') {
      const clone = vi.fn(async () => '')
      await expect(cloneHere({ repository: 'acme/web-app', path: '\\\\server\\share\\web-app' }, services({ clone, fullControl: true }), action)).rejects.toThrow(/Network/)
      expect(clone).not.toHaveBeenCalled()
    }
  })
})
