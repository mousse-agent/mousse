/**
 * Linux AppImage install: the startup entry must run a path that outlives the program that wrote it. The runtime's
 * private `/tmp/.mount_*` goes away with that program, and the unit then fails with 203/EXEC at every login.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installServiceEntry } from '../src/cli/serviceInstall'
import { startupEntry } from '../src/mms/netEngine/loginStart'

const { installed } = vi.hoisted(() => ({ installed: vi.fn(async (_opts: { cliPath: string }) => ({})) }))
vi.mock('../src/cli/serviceLocator', () => ({ installMmsStartup: installed }))

const execPath = process.execPath
let root: string
let home: string
let mount: string
let file: string

beforeEach(() => {
  installed.mockClear()
  root = mkdtempSync(join(tmpdir(), 'mousse-service-install-'))
  home = join(root, "it's home")
  mount = join(root, '.mount_MousseqqxlX3')
  file = join(root, 'My Apps', 'Mousse-1.2.3.AppImage')
  mkdirSync(mount)
  mkdirSync(join(root, 'My Apps'))
  writeFileSync(join(mount, 'mousse'), '')
  writeFileSync(join(mount, 'mousse-cli'), '')
  writeFileSync(file, '#!/bin/sh\necho "$MOUSSE_HOME|$*"\n')
  chmodSync(file, 0o755)
  vi.stubEnv('APPDIR', mount)
  vi.stubEnv('APPIMAGE', file)
  process.execPath = join(mount, 'mousse')
})

afterEach(() => {
  process.execPath = execPath
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

const entryCli = () => installed.mock.calls[0]![0].cliPath

describe.runIf(process.platform === 'linux')('the startup entry of a Mousse running from its AppImage', () => {
  it.each([
    ['mousse-cli service install', () => installServiceEntry({ homeDir: home })],
    ['Start at login in a window', () => startupEntry(home).install()]
  ])('%s: still runs the service once the mount is gone', async (_name, install) => {
    await install()
    rmSync(mount, { recursive: true })
    const run = spawnSync(entryCli(), ['service', 'run'], { encoding: 'utf8' })
    expect(run.stdout).toBe(`${home}|--cli service run\n`)
  })

  it('writes no entry when the AppImage file is gone, and says so', async () => {
    rmSync(file)
    await expect(installServiceEntry({ homeDir: home })).rejects.toThrow(`${file}: that file is gone`)
    expect(installed).not.toHaveBeenCalled()
  })

  it("keeps the CLI beside an unpacked program that inherited another app's AppImage variables", async () => {
    vi.stubEnv('APPDIR', join(root, '.mount_Editor1'))
    await installServiceEntry({ homeDir: home })
    expect(entryCli()).toBe(join(mount, 'mousse-cli'))
    expect(existsSync(home)).toBe(false)
  })
})
