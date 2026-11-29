import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cliNames, findOnPath, windowsCliFolders } from '../../src/mms/harness/env'

/**
 * Where a CLI installed with npm under a Node version manager is found on Windows, when the folder is on PATH only in
 * shells that ran the manager's setup (`fnm env`), as for an app started from the Start menu (issue #2295).
 */

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const USER = { USERPROFILE: 'C:\\Users\\me', APPDATA: 'C:\\Users\\me\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }

describe('windowsCliFolders', () => {
  const rows: Array<[string, NodeJS.ProcessEnv, string]> = [
    ['npm\'s own global folder', USER, 'C:\\Users\\me\\AppData\\Roaming\\npm'],
    ['fnm\'s default Node, where FNM_DIR says (Scoop sets it)', { ...USER, FNM_DIR: 'C:\\Users\\me\\scoop\\apps\\fnm\\current' }, 'C:\\Users\\me\\scoop\\apps\\fnm\\current\\aliases\\default'],
    ['fnm\'s default Node in its own default folder', USER, 'C:\\Users\\me\\AppData\\Roaming\\fnm\\aliases\\default'],
    ['fnm\'s default Node in the folder older versions used', USER, 'C:\\Users\\me\\AppData\\Local\\fnm\\aliases\\default'],
    ['nvm-windows\' current Node', { ...USER, NVM_SYMLINK: 'C:\\nvm4w\\nodejs' }, 'C:\\nvm4w\\nodejs'],
    ['Volta\'s bin folder, by default and where VOLTA_HOME says', { ...USER, VOLTA_HOME: 'D:\\volta' }, 'D:\\volta\\bin'],
    ['pnpm\'s folder', USER, 'C:\\Users\\me\\AppData\\Local\\pnpm'],
    ['Yarn\'s bin folder', USER, 'C:\\Users\\me\\AppData\\Local\\Yarn\\bin'],
    ['Bun\'s bin folder', USER, 'C:\\Users\\me\\.bun\\bin'],
    ['Scoop\'s shims', { ...USER, SCOOP: 'D:\\scoop' }, 'D:\\scoop\\shims']
  ]
  it.each(rows)('includes %s', (_name, env, folder) => {
    expect(windowsCliFolders(env, 'win32')).toContain(folder)
  })

  it('reads variables in any case, keeps each folder once and drops relative ones', () => {
    const folders = windowsCliFolders({ ...USER, fnm_dir: 'C:\\Users\\me\\AppData\\Roaming\\FNM', NVM_SYMLINK: 'nodejs' }, 'win32')
    expect(folders.filter((folder) => folder.toLowerCase() === 'c:\\users\\me\\appdata\\roaming\\fnm\\aliases\\default')).toHaveLength(1)
    expect(folders).not.toContain('nodejs')
  })

  it('is empty on macOS and Linux, whose login shell PATH already has these folders', () => {
    expect(windowsCliFolders({ HOME: '/home/me', APPDATA: '/x' }, 'linux')).toEqual([])
  })

  it.skipIf(process.platform !== 'win32')('finds Codex\'s npm shim under fnm\'s default Node with nothing on PATH', () => {
    const root = mkdtempSync(join(tmpdir(), 'mousse-fnm-'))
    dirs.push(root)
    // fnm's layout: the default alias holds node.exe, npm's global packages and their shims.
    const node = join(root, 'aliases', 'default')
    const entry = join(node, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    mkdirSync(join(entry, '..'), { recursive: true })
    writeFileSync(join(node, 'node.exe'), '')
    writeFileSync(join(node, 'node_modules', '@openai', 'codex', 'package.json'), JSON.stringify({ name: '@openai/codex', bin: 'bin/codex.js' }))
    writeFileSync(entry, '')
    writeFileSync(join(node, 'codex.cmd'), '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n')
    const env = { PATH: join(root, 'no-such-winget-links'), APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'local'), USERPROFILE: root, FNM_DIR: root }
    expect(findOnPath(cliNames('codex', 'win32'), { env, searchPath: [] }, 'win32')).toBe(join(node, 'codex.cmd'))
    // Without the manager's folder it is not found: the search above is what finds it.
    expect(findOnPath(cliNames('codex', 'win32'), { env: { ...env, FNM_DIR: join(root, 'elsewhere') }, searchPath: [] }, 'win32')).toBeUndefined()
  })
})
