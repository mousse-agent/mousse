/**
 * Mousse's own runner (background commands, secret commands, Pi's `bash`): what a held command is started with, how a
 * failed start of the sandbox itself is told apart from the command's own failure, and who is named when it can't run.
 *
 * The argument and profile rows are tables at the modules that decide. The real-sandbox rows run only where bubblewrap
 * runs (Linux) or `sandbox-exec` does (macOS); the manual steps for those are in the PR.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { botRunnerFolders, bubblewrapArgs, heldStartFailure, linkHops, LINUX_RESOLVER_FOLDERS, mousseHeldSpawn, seatbeltProfile } from '../../../src/mms/bots/sandbox/mousseRunner'
import { onChildPath } from '../../../src/mms/bots/sandbox/probe'
import { mousseRunnerSupport } from '../../../src/mms/bots/sandbox/runnerSupport'
import { botSandboxReasonText, type BotSandboxNetwork } from '../../../src/shared/bots/personal/sandbox'

const BLOCKED: BotSandboxNetwork = { kind: 'blocked' }
const OPEN: BotSandboxNetwork = { kind: 'open' }

/** A Linux system with `/usr`, `/etc`, `/bin` → `usr/bin`, and systemd-resolved's folder. */
const SYSTEM = { exists: (path: string) => ['/usr', '/etc', '/bin', '/run/systemd/resolve'].includes(path), link: (path: string) => (path === '/bin' ? 'usr/bin' : undefined) }
const pairs = (args: readonly string[], flag: string) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]!] : []))

describe('bubblewrap: what a held command reaches on Linux', () => {
  const folders = { cwd: '/bots/files/alpha', writable: ['/bots/files/alpha', '/bots/scratch/act-1'], readOnly: ['/profile/secrets/run/run-x'] }

  it.each([
    ['blocked', BLOCKED, true, []],
    ['open', OPEN, false, ['/run/systemd/resolve']]
  ] as const)('network %s: its own network namespace only when blocked; name resolution only when open', (_name, network, unshared, resolver) => {
    const args = bubblewrapArgs('true', { ...folders, network }, SYSTEM)
    expect(args.includes('--unshare-net')).toBe(unshared)
    expect(args).toEqual(expect.arrayContaining(['--unshare-pid', '--die-with-parent', '--new-session']))
    // The system's folders read-only (a link stays a link), then the bot's own: nothing else of this computer.
    expect(pairs(args, '--ro-bind')).toEqual(['/usr', '/etc', ...resolver, '/profile/secrets/run/run-x'])
    expect(pairs(args, '--bind')).toEqual(['/bots/files/alpha', '/bots/scratch/act-1'])
    expect(pairs(args, '--symlink')).toEqual(['usr/bin'])
    expect(pairs(args, '--chdir')).toEqual(['/bots/files/alpha'])
    expect(args.slice(-3)).toEqual(['/bin/sh', '-c', 'true'])
  })

  it('a writable folder inside a read-only one stays writable: the outer folder is bound first', () => {
    const args = bubblewrapArgs('true', { cwd: '/w/files', writable: ['/w/files'], readOnly: ['/w'], network: BLOCKED }, SYSTEM)
    const binds = args.flatMap((arg, index) => (arg === '--bind' || arg === '--ro-bind' ? [`${arg} ${args[index + 1]}`] : [])).filter((bind) => bind.includes('/w'))
    expect(binds).toEqual(['--ro-bind /w', '--bind /w/files'])
  })

  it('a program and its arguments run as they are, with no shell of its own (Pi\'s gate)', () => {
    const args = bubblewrapArgs(['/bin/sh', '-c', 'gate', 'mousse-gate', '/bin/bash', '-c', 'ls'], { ...folders, network: BLOCKED }, SYSTEM)
    expect(args.slice(args.indexOf('--chdir') + 2)).toEqual(['/bin/sh', '-c', 'gate', 'mousse-gate', '/bin/bash', '-c', 'ls'])
  })

  it('the resolver folders are the ones /etc/resolv.conf links to on systemd-resolved, WSL 2 and NetworkManager', () => {
    expect(LINUX_RESOLVER_FOLDERS).toEqual(expect.arrayContaining(['/run/systemd/resolve', '/mnt/wsl/resolv.conf', '/run/NetworkManager']))
  })
})

describe('Seatbelt: what a held command reaches on macOS', () => {
  const input = { writable: ['/Users/o/.mousse/bots/files/alpha'], readable: ['/Users/o/.mousse/secrets/run/run-x'], home: '/Users/o' }

  it.each([
    ['blocked', BLOCKED, true],
    ['open', OPEN, false]
  ] as const)('network %s', (_name, network, denied) => {
    const profile = seatbeltProfile({ ...input, network })
    const lines = profile.split('\n')
    // The home folder unreadable but for the bot's folders (later rules win); writes only to its writable folders.
    expect(lines.indexOf('(deny file-read* (subpath "/Users/o"))')).toBeLessThan(lines.findIndex((line) => line.startsWith('(allow file-read*')))
    expect(lines.find((line) => line.startsWith('(allow file-read*'))).toContain('(subpath "/Users/o/.mousse/secrets/run/run-x")')
    expect(lines.indexOf('(deny file-write*)')).toBeLessThan(lines.findIndex((line) => line.startsWith('(allow file-write*')))
    const writes = lines.find((line) => line.startsWith('(allow file-write*'))!
    expect(writes).toContain('(subpath "/Users/o/.mousse/bots/files/alpha")')
    expect(writes).not.toContain('secrets')
    expect(profile.includes('(deny network-outbound (remote ip))')).toBe(denied)
  })

  it('a path with a quote stays one Seatbelt string', () => {
    expect(seatbeltProfile({ writable: ['/x/a"b'], readable: [], home: '/Users/o', network: OPEN })).toContain('(subpath "/x/a\\"b")')
  })

  it('a link on the way to a bot folder is readable by itself, not what sits beside or under it', () => {
    const profile = seatbeltProfile({ ...input, network: BLOCKED, links: ['/Users/o/linked'] })
    expect(profile).toContain('(allow file-read* (literal "/Users/o/linked"))')
    expect(profile).not.toContain('(subpath "/Users/o/linked")')
  })

  it.runIf(process.platform !== 'win32')('finds every link on the way, a chain included, at its real place', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hops-')))
    try {
      mkdirSync(join(root, 'real', 'files'), { recursive: true })
      symlinkSync(join(root, 'real'), join(root, 'one'))
      symlinkSync(join(root, 'one'), join(root, 'two'))
      expect(linkHops(join(root, 'two', 'files'))).toEqual([join(root, 'two'), join(root, 'one')])
      expect(linkHops(join(root, 'real', 'files'))).toEqual([])
      expect(linkHops(join(root, 'gone', 'x'))).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the program a held command starts with, by platform', () => {
  const held = { kind: 'held', revision: 1, network: BLOCKED } as const
  const folders = { cwd: '/f', writable: ['/f'], readOnly: [] }

  it.each([
    ['linux', /bwrap$/, ['--unshare-net']],
    ['darwin', /^\/usr\/bin\/sandbox-exec$/, ['-p']]
  ] as const)('%s', (platform, program, flags) => {
    const spawn = mousseHeldSpawn(held, 'make', folders, platform, { PATH: '' })
    expect(spawn.program).toMatch(program)
    expect(spawn.args).toEqual(expect.arrayContaining([...flags]))
    expect(spawn.args.slice(-3)).toEqual(['/bin/sh', '-c', 'make'])
  })

  it('Windows has none', () => {
    expect(() => mousseHeldSpawn(held, 'make', folders, 'win32')).toThrow('no command sandbox on Windows')
  })
})

describe("a held command's start: the sandbox's own failure, or the command's", () => {
  it.each([
    ['bubblewrap refused user namespaces', 'linux', 1, 'bwrap: setting up uid map: Permission denied\n', undefined, 'userns_blocked'],
    ['bubblewrap could not mount', 'linux', 1, "bwrap: Can't mount proc on /newroot/proc: Operation not permitted", undefined, 'userns_blocked'],
    ['bubblewrap could not find a folder', 'linux', 1, "bwrap: Can't find source path /gone: No such file or directory", undefined, 'start_failed'],
    ['bubblewrap is not there', 'linux', null, '', 'ENOENT', 'missing_packages'],
    ['sandbox-exec refused', 'darwin', 71, 'sandbox-exec: sandbox_apply: Operation not permitted\n', undefined, 'start_failed'],
    // The command's own failures: never the sandbox's.
    ['the command failed', 'linux', 1, 'make: *** No rule to make target', undefined, undefined],
    ['the command printed bwrap\'s words but succeeded', 'linux', 0, 'bwrap: hello', undefined, undefined],
    ['a network error inside', 'linux', 6, 'curl: (6) Could not resolve host: api.github.com', undefined, undefined],
    ['gh not signed in', 'darwin', 4, 'To get started with GitHub CLI, please run:  gh auth login', undefined, undefined]
  ] as const)('%s', (_name, platform, code, output, spawnError, reason) => {
    const failure = heldStartFailure({ platform, code, output, provider: 'Mousse', ...(spawnError ? { spawnError } : {}) })
    expect(failure?.reason).toBe(reason)
  })

  it('a missing bubblewrap is one Install fixes', () => {
    const failure = heldStartFailure({ platform: 'linux', code: null, output: '', provider: 'Pi', spawnError: 'ENOENT' })!
    expect(failure.repair).toBe('install')
    expect(botSandboxReasonText(failure)).toBe('Pi needs bubblewrap to start sandboxed commands.')
  })
})

describe("a bot's folders for a held command", () => {
  it.each([
    ['its own only', { roots: ['/f'], access: 'write' as const, scratch: '/s', files: '/f', writeRoots: ['/f'] }, ['/f', '/s'], []],
    ['a granted folder it may only read', { roots: ['/f', '/repo'], access: 'read' as const, scratch: '/s', files: '/f', writeRoots: ['/f'] }, ['/f', '/s'], ['/repo']],
    ['a granted folder it may change', { roots: ['/f', '/repo'], access: 'write' as const, scratch: '/s', files: '/f' }, ['/f', '/s', '/repo'], []]
  ])('%s', (_name, workspace, writable, readOnly) => {
    expect(botRunnerFolders(workspace)).toEqual({ writable, readOnly })
  })
})

describe("who can't start it, in the owner's words", () => {
  it.each([
    ['mousse', 'win32', 'Mousse has no command sandbox on Windows.'],
    ['pi', 'win32', 'Pi has no command sandbox on Windows.']
  ] as const)('%s on %s', (runtime, platform, text) => {
    const unsupported = mousseRunnerSupport({ platform, env: {}, runtime }).unsupported?.(BLOCKED)
    expect(unsupported && botSandboxReasonText(unsupported)).toBe(text)
  })
})

// The real sandbox, where this computer has it.
const BWRAP = process.platform === 'linux' ? onChildPath('bwrap', process.env) : undefined
const SANDBOX_EXEC = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')

describe.runIf(BWRAP !== undefined || SANDBOX_EXEC)('a held command in the real sandbox', () => {
  let base: string
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  function run(network: BotSandboxNetwork, command: string) {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-runner-')))
    const files = join(base, 'files')
    const outside = join(base, 'owner')
    mkdirSync(files)
    mkdirSync(outside)
    writeFileSync(join(outside, 'private.txt'), 'OWNER-PRIVATE\n')
    const spawn = mousseHeldSpawn({ kind: 'held', revision: 1, network }, command.replaceAll('$OUTSIDE', outside), { cwd: files, writable: [files], readOnly: [] })
    const result = spawnSync(spawn.program, spawn.args, { cwd: files, encoding: 'utf8', timeout: 20_000 })
    return { ...result, files, outside }
  }

  it('writes its own folder, and nothing outside it', () => {
    const result = run(BLOCKED, 'echo made > made.txt; touch "$OUTSIDE/written.txt" 2>&1; echo done')
    expect(result.stdout).toContain('done')
    expect(existsSync(join(result.files, 'made.txt'))).toBe(true)
    expect(existsSync(join(result.outside, 'written.txt'))).toBe(false)
  })

  it.runIf(BWRAP !== undefined)('Linux: no network interface but loopback when blocked; the computer\'s when open', () => {
    const interfaces = (network: BotSandboxNetwork) => run(network, 'cat /proc/net/dev').stdout.split('\n').slice(2).map((line) => line.split(':')[0]!.trim()).filter(Boolean)
    expect(interfaces(BLOCKED)).toEqual(['lo'])
    expect(interfaces(OPEN).some((name) => name !== 'lo')).toBe(true)
  })
})
