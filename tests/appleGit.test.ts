import childProcess, { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { tryGit, tryGitAsync } from '../src/mms/actions/git'
import { APPLE_GIT_RECHECK_MS, AppleGit, withAppleVariables } from '../src/mms/git/appleGit'
import { gitEnvFor, gitFile, gitProgramSettled, resetGitProgram } from '../src/mms/git/gitExecutable'

const saved = { PATH: process.env.PATH, DEVELOPER_DIR: process.env.DEVELOPER_DIR, MOUSSE_GIT_SPAWN_WORKER: process.env.MOUSSE_GIT_SPAWN_WORKER }
const roots: string[] = []
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value
  resetGitProgram()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'apple-git-')))
  roots.push(root)
  return root
}

function program(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

/** Runs `work` with every program started on this thread, where `onStart` sees which file it is just before it starts. */
async function seeingStarts(onStart: (file: string) => void, work: () => Promise<void>): Promise<void> {
  const real = { spawn: childProcess.spawn, spawnSync: childProcess.spawnSync }
  const seen = (start: unknown) => (file: string, ...rest: unknown[]) => { onStart(file); return (start as (...args: unknown[]) => unknown)(file, ...rest) }
  process.env.MOUSSE_GIT_SPAWN_WORKER = '0'
  Object.assign(childProcess, { spawn: seen(real.spawn), spawnSync: seen(real.spawnSync) })
  syncBuiltinESMExports()
  try {
    await work()
  } finally {
    Object.assign(childProcess, real)
    syncBuiltinESMExports()
  }
}

/**
 * The fake programs, written once and hard-linked into each {@link Mac}: macOS takes about 0.4 s to check a new program
 * the first time it runs. Each finds its own computer from the path it was started by.
 */
const programs = realpathSync(mkdtempSync(join(tmpdir(), 'apple-git-programs-')))
beforeAll(() => {
  const selected = 'root=${0%/usr/bin/*}\nfolder=${DEVELOPER_DIR:-$(/usr/bin/readlink "$root/selected")}'
  program(join(programs, 'xcode-select'), `${selected}\n[ -n "$folder" ] || exit 2\necho "$folder"`)
  // Apple's launcher: it becomes the selected tools' Git, or offers to install them.
  program(join(programs, 'launcher'), `${selected}\n[ -x "$folder/usr/bin/git" ] || { echo asked >> "$root/offers"; exit 1; }\n[ -e "$root/license" ] || exit 69\nexport SDKROOT="$folder/sdk"\nexec "$folder/usr/bin/git" "$@"`)
  // Git: it prints where its helpers are, or runs a `!` alias given with `-c`, with GIT_EXEC_PATH set as Git sets it.
  const git = 'export GIT_EXEC_PATH="${0%/bin/git}/libexec/git-core"\n[ "$1" = --exec-path ] && { echo "$GIT_EXEC_PATH"; exit; }\nexec /bin/sh -c "${2#*!}"'
  program(join(programs, 'git'), git)
  program(join(programs, 'newer-git'), git)
})
afterAll(() => rmSync(programs, { recursive: true, force: true }))

/** A computer with Apple's launcher, `xcode-select` and two sets of developer tools. */
class Mac {
  readonly root = scratch()
  readonly link = join(this.root, 'selected')
  readonly launcher = join(this.root, 'usr/bin/git')
  time = 0
  readonly git: AppleGit

  constructor() {
    mkdirSync(join(this.root, 'usr/bin'), { recursive: true })
    linkSync(join(programs, 'xcode-select'), join(this.root, 'usr/bin/xcode-select'))
    linkSync(join(programs, 'launcher'), this.launcher)
    writeFileSync(join(this.root, 'license'), '')
    this.install('Xcode')
    this.install('Tools')
    this.select('Xcode')
    process.env.PATH = join(this.root, 'usr/bin')
    delete process.env.DEVELOPER_DIR
    this.git = new AppleGit({ launcher: this.launcher, xcodeSelect: join(this.root, 'usr/bin/xcode-select'), selected: [this.link], standard: [] }, () => this.time)
  }

  tools(name: string): string { return join(this.root, name) }
  real(name: string): string { return join(this.tools(name), 'usr/bin/git') }

  install(name: string, git = 'git'): void {
    mkdirSync(join(this.tools(name), 'usr/libexec/git-core'), { recursive: true })
    mkdirSync(join(this.tools(name), 'usr/bin'), { recursive: true })
    rmSync(this.real(name), { force: true })
    linkSync(join(programs, git), this.real(name))
  }

  select(name: string): void {
    rmSync(this.link, { force: true })
    symlinkSync(this.tools(name), this.link)
  }

  /** What runs once the check the next command starts is done. */
  async runs(): Promise<string> {
    this.git.current()
    await this.git.settled()
    return this.git.current().file
  }

  get offeredInstall(): boolean { return existsSync(join(this.root, 'offers')) }
}

describe.skipIf(process.platform === 'win32')("the Git behind Apple's launcher", () => {
  it('runs the launcher until the real Git is checked, then the real one with what the launcher sets', async () => {
    const mac = new Mac()
    expect(mac.git.current()).toEqual({ file: 'git' })
    expect(await mac.runs()).toBe(mac.real('Xcode'))
    expect(mac.git.current().variables).toEqual({ SDKROOT: join(mac.tools('Xcode'), 'sdk') })
  })

  const kept: Array<{ name: string; given: (mac: Mac) => void }> = [
    { name: 'another Git comes first on PATH', given: (mac) => { program(join(mac.root, 'brew/git'), 'exit 0'); process.env.PATH = `${mac.root}/brew:${process.env.PATH}` } },
    { name: 'a relative PATH entry comes first', given: () => { process.env.PATH = `tools:${process.env.PATH}` } },
    { name: 'an empty PATH entry comes first', given: () => { process.env.PATH = `:${process.env.PATH}` } },
    { name: 'no developer tools are installed', given: (mac) => unlinkSync(mac.link) },
    { name: 'the selected tools are gone', given: (mac) => rmSync(mac.tools('Xcode'), { recursive: true }) },
    { name: 'DEVELOPER_DIR names a folder that is not there', given: () => { process.env.DEVELOPER_DIR = '/nowhere' } },
    { name: 'the launcher refuses to run', given: (mac) => rmSync(join(mac.root, 'license')) },
    { name: 'the real Git does not run', given: (mac) => { rmSync(mac.real('Xcode')); program(mac.real('Xcode'), '[ "$1" = --exec-path ] && exit 1\nexport GIT_EXEC_PATH=/\nexec /bin/sh -c "${2#*!}"') } },
    { name: 'the launcher runs a Git with other helpers', given: (mac) => { rmSync(mac.launcher); program(mac.launcher, `exec '${mac.real('Tools')}' "$@"`) } }
  ]
  it.each(kept)('keeps the launcher when $name', async ({ given }) => {
    const mac = new Mac()
    given(mac)
    expect(await mac.runs()).toBe('git')
    // The check never starts the launcher without tools: that would open Apple's offer to install them.
    expect(mac.offeredInstall).toBe(false)
  })

  const changes: Array<{ name: string; change: (mac: Mac) => void; then: (mac: Mac) => string }> = [
    { name: 'xcode-select switches the tools', change: (mac) => mac.select('Tools'), then: (mac) => mac.real('Tools') },
    { name: 'the tools are updated in place', change: (mac) => mac.install('Xcode', 'newer-git'), then: (mac) => mac.real('Xcode') },
    { name: 'the tools are moved, then selected again', change: (mac) => { renameSync(mac.tools('Xcode'), mac.tools('Moved')); mac.select('Moved') }, then: (mac) => mac.real('Moved') },
    { name: 'the tools are removed', change: (mac) => rmSync(mac.tools('Xcode'), { recursive: true }), then: () => 'git' },
    { name: 'the selection is removed', change: (mac) => unlinkSync(mac.link), then: () => 'git' },
    { name: 'another Git is installed ahead on PATH', change: (mac) => program(join(mac.root, 'brew/git'), 'exit 0'), then: () => 'git' }
  ]
  it.each(changes)('goes back to the launcher at once when $name while it runs', async ({ change, then }) => {
    const mac = new Mac()
    process.env.PATH = `${mac.root}/brew:${process.env.PATH}`
    expect(await mac.runs()).toBe(mac.real('Xcode'))
    change(mac)
    expect(mac.git.current()).toEqual({ file: 'git' })
    expect(await mac.runs()).toBe(then(mac))
    expect(mac.offeredInstall).toBe(false)
  })

  it('runs one check, also when Git is asked for while the check starts its first program', async () => {
    const mac = new Mac()
    let checks = 0
    await seeingStarts((file) => { if (file.endsWith('/xcode-select') && ++checks < 5) mac.git.current() }, async () => {
      expect(await mac.runs()).toBe(mac.real('Xcode'))
    })
    expect(checks).toBe(1)
  })

  it('finds tools that come back where they were', async () => {
    const mac = new Mac()
    renameSync(mac.tools('Xcode'), mac.tools('Away'))
    expect(await mac.runs()).toBe('git')
    renameSync(mac.tools('Away'), mac.tools('Xcode'))
    expect(await mac.runs()).toBe(mac.real('Xcode'))
  })

  it('checks again after a while, for what no file shows, and keeps the answer meanwhile', async () => {
    const mac = new Mac()
    rmSync(join(mac.root, 'license'))
    expect(await mac.runs()).toBe('git')
    writeFileSync(join(mac.root, 'license'), '')
    mac.time = APPLE_GIT_RECHECK_MS - 1
    expect(await mac.runs()).toBe('git')
    mac.time = APPLE_GIT_RECHECK_MS
    expect(await mac.runs()).toBe(mac.real('Xcode'))
    mac.time = APPLE_GIT_RECHECK_MS * 2
    expect(mac.git.current().file).toBe(mac.real('Xcode'))
    await mac.git.settled()
  })
})

it('leaves a variable the caller set for Git alone', () => {
  const variables = { SDKROOT: '/sdk', CPATH: '/mine:/usr/local/include' }
  expect(withAppleVariables({ SDKROOT: '/other', CPATH: '/mine' }, variables, { CPATH: '/mine' })).toEqual({ SDKROOT: '/other', CPATH: '/mine:/usr/local/include' })
})

/** Whether this Mac has developer tools; asking never offers to install them. */
const hasTools = process.platform === 'darwin' && (() => {
  const { status, stdout } = spawnSync('/usr/bin/xcode-select', ['--print-path'], { encoding: 'utf8' })
  return status === 0 && existsSync(join(stdout.trim(), 'usr/bin/git'))
})()

describe.skipIf(!hasTools)("this Mac's Git, started directly", { timeout: 60_000 }, () => {
  let repo: string
  /** What the daemon starts with: no shell profile, so only the system's folders on PATH. */
  const daemonEnv = (): NodeJS.ProcessEnv => ({ HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PATH: process.env.PATH })
  beforeEach(async () => {
    process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
    repo = scratch()
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: repo, env: daemonEnv() })
    resetGitProgram()
    await gitProgramSettled()
    expect(gitFile()).toMatch(/^\/.+\/usr\/bin\/git$/)
    expect(gitFile()).not.toBe('/usr/bin/git')
  })

  // Each asks one thing the launcher could have given Git that Git alone would not have, and names what must be in it.
  it.each([
    { name: 'configuration, from the same files', args: ['config', '--list', '--show-origin'], has: 'usr/share/git-core/gitconfig' },
    { name: 'environment for the hooks and helpers it starts', args: ['-c', 'alias.print-env=!/usr/bin/env | /usr/bin/sort', 'print-env'], has: '\nSDKROOT=/' },
    { name: 'keychain helper', args: ['credential-osxkeychain'], has: 'usage: git credential-osxkeychain' }
  ])('has the same $name as through the launcher', ({ args, has }) => {
    const run = (file: string, env: NodeJS.ProcessEnv) => {
      const { status, stdout, stderr } = spawnSync(file, args, { cwd: repo, env, encoding: 'utf8' })
      return { status, stdout, stderr: stderr.replaceAll(file, 'git') }
    }
    const launched = run('/usr/bin/git', daemonEnv())
    const file = gitFile()
    expect(run(file, gitEnvFor(daemonEnv()))).toEqual(launched)
    expect(launched.stdout + launched.stderr).toContain(has)
  })

  it("is the program Mousse's own commands start", async () => {
    const started: string[] = []
    // What Git says it was started as is no proof: the launcher passes on the real Git's path.
    await seeingStarts((file) => { started.push(file) }, async () => {
      expect(tryGit(repo, ['rev-parse', '--git-dir']).ok).toBe(true)
      expect(new Set(started)).toEqual(new Set([gitFile()]))
      started.length = 0
      expect((await tryGitAsync(repo, ['rev-parse', '--git-dir'])).ok).toBe(true)
      expect(new Set(started)).toEqual(new Set([gitFile()]))
    })
  })
})
