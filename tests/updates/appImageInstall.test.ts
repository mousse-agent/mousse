import { execFileSync, spawn } from 'node:child_process'
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installAppImage, startAfterExit } from '../../src/main/updates/appImageInstall'
import { shLauncherText } from '../../src/mms/netEngine/ssh/launcherShims'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mousse-appimage-'))
  mkdirSync(join(root, 'apps'))
  mkdirSync(join(root, 'cache'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('installAppImage', () => {
  it("points $MOUSSE_HOME/bin's launchers at the release saved under a new name", () => {
    const current = join(root, 'apps', 'Mousse-0.1.2.AppImage')
    const downloaded = join(root, 'cache', 'Mousse-0.1.3.AppImage')
    writeFileSync(current, 'old')
    writeFileSync(downloaded, 'new')
    const home = join(root, 'home')
    mkdirSync(join(home, 'bin'), { recursive: true })
    writeFileSync(join(home, 'bin', 'mousse-cli'), shLauncherText(home, [current, '--cli']))
    writeFileSync(join(home, 'bin', 'mousse-helper'), shLauncherText(home, [current, '--net-helper']))

    const destination = installAppImage({ current, downloaded, launcherHome: home })
    expect(destination).toBe(join(root, 'apps', 'Mousse-0.1.3.AppImage'))
    expect(readFileSync(join(home, 'bin', 'mousse-cli'), 'utf8')).toBe(shLauncherText(home, [destination, '--cli']))
    expect(readFileSync(join(home, 'bin', 'mousse-helper'), 'utf8')).toBe(shLauncherText(home, [destination, '--net-helper']))
  })

  it('puts the new release in place before removing the old one and reports both paths', () => {
    const current = join(root, 'apps', 'Mousse-0.1.2-nightly.20261025.15.AppImage')
    const downloaded = join(root, 'cache', 'Mousse-0.1.2-nightly.20261029.20.AppImage')
    writeFileSync(current, 'old')
    writeFileSync(downloaded, 'new')
    const seen: Array<[string, string, boolean]> = []

    const destination = installAppImage({
      current,
      downloaded,
      onReplaced: (next, previous) => seen.push([next, previous, existsSync(previous)])
    })

    expect(destination).toBe(join(root, 'apps', 'Mousse-0.1.2-nightly.20261029.20.AppImage'))
    expect(readFileSync(destination, 'utf8')).toBe('new')
    expect(statSync(destination).mode & 0o777).toBe(0o755)
    expect(existsSync(current)).toBe(false)
    expect(existsSync(downloaded)).toBe(false)
    expect(seen).toEqual([[destination, current, true]])
  })

  it('keeps the running file when the download is missing', () => {
    const current = join(root, 'apps', 'Mousse-0.1.2.AppImage')
    writeFileSync(current, 'old')
    expect(() => installAppImage({ current, downloaded: join(root, 'cache', 'Mousse-0.1.3.AppImage') })).toThrow()
    expect(readFileSync(current, 'utf8')).toBe('old')
  })
})

describe('startAfterExit', () => {
  it('starts the new file with the same arguments only after the old process is gone', async () => {
    const marker = join(root, 'started')
    const program = join(root, 'apps', 'fake.AppImage')
    // The new copy starts as the app: neither the old AppImage nor the helper's Node mode is passed on.
    writeFileSync(program, `#!/bin/sh\nprintf '%s|' "$@" > "${marker}"\nprintf '%s' "$APPIMAGE$ELECTRON_RUN_AS_NODE" >> "${marker}"\n`, { mode: 0o755 })
    const { spawn } = await import('node:child_process')
    const old = spawn('sleep', ['0.6'])

    startAfterExit(old.pid!, program, ['--ozone-platform=x11', 'a b'], { ...process.env, APPIMAGE: '/old.AppImage' })

    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(existsSync(marker)).toBe(false)
    await new Promise((resolve) => old.on('exit', resolve))
    for (let i = 0; i < 40 && !existsSync(marker); i += 1) await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readFileSync(marker, 'utf8')).toBe('--ozone-platform=x11|a b|')
  })

  it('does not hand the new copy the old copy\'s mount, which goes away when the old copy exits', async () => {
    const marker = join(root, 'path')
    const program = join(root, 'apps', 'fake.AppImage')
    writeFileSync(program, `#!/bin/sh\nprintf '%s' "$PATH" > "${marker}"\n`, { mode: 0o755 })
    const { spawn } = await import('node:child_process')
    const old = spawn('sleep', ['0.1'])

    startAfterExit(old.pid!, program, [], { PATH: '/tmp/.mount_MousseOld:/tmp/.mount_MousseOld/usr/sbin:/usr/bin:/bin', APPDIR: '/tmp/.mount_MousseOld' })

    await new Promise((resolve) => old.on('exit', resolve))
    for (let i = 0; i < 40 && !existsSync(marker); i += 1) await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readFileSync(marker, 'utf8')).toBe('/usr/bin:/bin')
  })
})

describe.skipIf(process.platform !== 'linux')('startAfterExit and the service of the new version', () => {
  const HOME = process.env.HOME
  afterEach(() => { process.env.HOME = HOME })

  it.each([
    { name: 'its unit starts it while the old copy still quits', unitHome: 'home', starts: true },
    { name: 'a unit of another home is left alone', unitHome: 'other', starts: false }
  ])('$name', async ({ unitHome, starts }) => {
    const { spawn } = await import('node:child_process')
    process.env.HOME = root
    const units = join(root, '.config', 'systemd', 'user')
    mkdirSync(units, { recursive: true })
    writeFileSync(join(units, 'mousse-mms.service'), `[Service]\nExecStart=/x service run\nEnvironment=MOUSSE_HOME=${join(root, unitHome)}\n`)
    const calls = join(root, 'calls')
    mkdirSync(join(root, 'bin'))
    writeFileSync(join(root, 'bin', 'systemctl'), `#!/bin/sh\necho "$*" >> "${calls}"\n`, { mode: 0o755 })
    const marker = join(root, 'started')
    const program = join(root, 'apps', 'fake.AppImage')
    writeFileSync(program, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 })
    const old = spawn('sleep', ['30'])
    const until = async (done: () => boolean): Promise<void> => {
      for (let i = 0; i < 100 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const called = (): string => existsSync(calls) ? readFileSync(calls, 'utf8') : ''

    startAfterExit(old.pid!, program, [], { ...process.env, PATH: `${join(root, 'bin')}:/usr/bin:/bin` }, join(root, 'home'))
    if (starts) await until(() => called().includes('start mousse-mms'))
    expect(existsSync(marker)).toBe(false)
    old.kill()
    await until(() => existsSync(marker))
    expect(called()).toBe(starts ? '--user daemon-reload\n--user reset-failed mousse-mms\n--user start mousse-mms\n' : '')
  })
})

// The AppImage runtime that mounted the old copy unmounts and exits only once its keep-alive pipe has no reader left:
// its writes to the pipe then fail. Every copy holds the reading end, and hands it on to programs it starts.
describe.skipIf(process.platform !== 'linux')('startAfterExit and the old copy\'s mount', () => {
  const sleepUntil = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 60 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const pipeHasReader = (writer: number): boolean => {
    try {
      writeSync(writer, 'x')
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPIPE') return false
      throw error
    }
  }

  it.each([
    // The control: a program the old copy starts directly, as the shell helper this replaces did, holds them.
    { name: 'a program started directly keeps the old mount alive (control)', start: 'direct', handedOn: true },
    { name: 'the new copy gets none of the old copy\'s files, so the old runtime can exit', start: 'startAfterExit', handedOn: false }
  ])('$name', async ({ start, handedOn }) => {
    const bundle = join(root, 'appImageInstall.cjs')
    await build({ entryPoints: [resolve('src/main/updates/appImageInstall.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' })
    const keepAlive = join(root, 'keep-alive')
    execFileSync('mkfifo', [keepAlive])
    const reader = openSync(keepAlive, constants.O_RDONLY | constants.O_NONBLOCK)
    const writer = openSync(keepAlive, constants.O_WRONLY | constants.O_NONBLOCK)
    const mountFile = join(root, 'app.asar')
    writeFileSync(mountFile, 'asar')
    const opened = openSync(mountFile, 'r')
    const marker = join(root, 'new-copy')
    const program = join(root, 'apps', 'fake.AppImage')
    writeFileSync(program, `#!/bin/sh\n{ echo $$; ls -l /proc/$$/fd; } > "${marker}.part"\nmv "${marker}.part" "${marker}"\nexec sleep 5\n`, { mode: 0o755 })
    // The old copy, holding what its runtime gave it: the keep-alive pipe and a file inside the mount. Node makes the
    // files it inherits up to 15 private to itself (an Electron window does not), so these sit above a gap, as a
    // window's own files inside the mount do.
    const oldCopy = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process')
      const { startAfterExit } = require(${JSON.stringify(bundle)})
      const [start, program] = process.argv.slice(1)
      if (start === 'startAfterExit') startAfterExit(process.pid, program, [], process.env)
      else spawn(program, [], { detached: true, stdio: 'ignore' }).unref()
      setTimeout(() => {}, 300)
    `, '--', start, program], { stdio: [...Array<'ignore'>(20).fill('ignore'), reader, opened] })
    closeSync(reader)
    closeSync(opened)
    let newCopy = 0
    try {
      await new Promise((resolve) => oldCopy.on('exit', resolve))
      await sleepUntil(() => existsSync(marker))
      const files = readFileSync(marker, 'utf8')
      newCopy = Number(files.split('\n')[0])
      expect(files.includes(keepAlive)).toBe(handedOn)
      expect(files.includes(mountFile)).toBe(handedOn)
      if (!handedOn) await sleepUntil(() => !pipeHasReader(writer))
      expect(pipeHasReader(writer)).toBe(handedOn)
    } finally {
      try {
        if (newCopy > 0) process.kill(newCopy, 'SIGKILL')
      } catch {
        // Already gone.
      }
      closeSync(writer)
    }
  })
})
