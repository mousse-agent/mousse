/**
 * Trust this folder: for a folder Git refuses because another account owns it, Mousse adds that one folder to the
 * person's global Git config as a `safe.directory`, only for their request, once, and only for the thread's project.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { userAction } from '../src/mms/git/gitPolicy'
import { refusedFolderOfProject, trustFolderForGit } from '../src/mms/git/trustFolder'

const windows = process.platform === 'win32'

describe('which refused folder belongs to a project', () => {
  const project = windows ? 'C:\\Users\\NinjaRunner\\Projects\\game' : '/home/ninja/projects/game'

  it('is the project folder, a folder in it, or the repository folder holding it, as Git writes them', () => {
    expect(refusedFolderOfProject(windows ? 'C:/Users/NinjaRunner/Projects/game' : project, project)).toBe(true)
    expect(refusedFolderOfProject(windows ? 'C:/Users/NinjaRunner/Projects' : '/home/ninja/projects', project)).toBe(true)
    expect(refusedFolderOfProject(windows ? 'C:/Users/NinjaRunner/Projects/game/sub' : '/home/ninja/projects/game/sub', project)).toBe(true)
    if (windows) expect(refusedFolderOfProject('c:/users/ninjarunner/projects/GAME', project)).toBe(true)
  })

  it('is never another folder', () => {
    expect(refusedFolderOfProject(windows ? 'C:/Users/NinjaRunner/Projects/other' : '/home/ninja/projects/other', project)).toBe(false)
    expect(refusedFolderOfProject(windows ? 'C:/Users/NinjaRunner/Projects/game2' : '/home/ninja/projects/game2', project)).toBe(false)
  })

  it('reads a network folder Git writes with its %(prefix)/ mark', () => {
    if (!windows) return
    expect(refusedFolderOfProject('%(prefix)///server/share/game', '\\\\server\\share\\game')).toBe(true)
    expect(refusedFolderOfProject('%(prefix)///server/share/other', '\\\\server\\share\\game')).toBe(false)
  })
})

describe('trusting a folder for Git', () => {
  let root: string
  let config: string
  const saved = process.env.GIT_CONFIG_GLOBAL
  const listed = (): string[] => {
    try {
      return execFileSync('git', ['config', '--file', config, '--get-all', 'safe.directory'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
    } catch {
      return []
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mousse-trust-folder-'))
    config = join(root, 'global.gitconfig')
    writeFileSync(config, '')
    // Git (and Mousse's Git, which keeps this variable) reads and writes the person's global config here.
    process.env.GIT_CONFIG_GLOBAL = config
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = saved
    rmSync(root, { recursive: true, force: true })
  })

  const folder = "C:/Users/NinjaRunner/My Projects/it's game"

  it('adds the one folder, as Git named it, once', async () => {
    const action = userAction('button', 'Trust this folder')
    await expect(trustFolderForGit(folder, action)).resolves.toEqual({ path: folder, added: true })
    expect(listed()).toEqual([folder])
    await expect(trustFolderForGit(folder, action)).resolves.toEqual({ path: folder, added: false })
    expect(listed()).toEqual([folder])
  })

  it('keeps what the person listed already', async () => {
    writeFileSync(config, '[safe]\n\tdirectory = /somewhere/else\n')
    await trustFolderForGit(folder, userAction('button', 'Trust this folder'))
    expect(listed()).toEqual(['/somewhere/else', folder])
    expect(readFileSync(config, 'utf8')).toContain('/somewhere/else')
  })

  it('changes nothing without the person asking', async () => {
    await expect(trustFolderForGit(folder, undefined as never)).rejects.toThrow(/did not ask/)
    expect(listed()).toEqual([])
  })

  it('refuses a folder that could add more than one line', async () => {
    await expect(trustFolderForGit('C:/a\n[core]\n\tfsmonitor = evil', userAction('button', 'Trust this folder'))).rejects.toThrow(/no folder/)
    expect(listed()).toEqual([])
  })
})
