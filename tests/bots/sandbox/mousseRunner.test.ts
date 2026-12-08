/**
 * Mousse's own runner (background commands, secret commands, Pi's `bash`): what a held command is started with, how a
 * failed start of the sandbox itself is told apart from the command's own failure, and who is named when it can't run.
 *
 * The argument and profile rows are tables at the modules that decide. The real-sandbox rows run only where bubblewrap
 * runs (Linux) or `sandbox-exec` does (macOS); the manual steps for those are in the PR.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startBotConnectProxy, stopSharedBotConnectProxy, type BotConnectProxy } from '../../../src/mms/bots/sandbox/connectProxy'
import { chosenBubblewrap, findLinuxSandboxHelpers } from '../../../src/mms/bots/sandbox/linuxHelpers'
import { botRunnerFolders, bubblewrapArgs, heldStartFailure, linkHops, LINUX_RESOLVER_FOLDERS, mousseHeldSpawn, PUBLIC_WEB_NOT_READY, seatbeltProfile } from '../../../src/mms/bots/sandbox/mousseRunner'
import { sharedBotConnectProxy } from '../../../src/mms/bots/sandbox/connectProxy'
import { APPARMOR_USERNS_DETAIL, linuxStartFailure, WSL_DRIVE_DETAIL } from '../../../src/mms/bots/sandbox/probe'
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

  it("the public web: no connection leaves but to Mousse's proxy on this computer's loopback, and none without its port", () => {
    const profile = seatbeltProfile({ ...input, network: { kind: 'public' }, proxyPort: 41234 })
    const lines = profile.split('\n')
    // Later rules win: everything is denied, then the proxy's port alone is allowed; names are looked up by the proxy.
    expect(lines.indexOf('(deny network-outbound (remote ip))')).toBeLessThan(lines.indexOf('(allow network-outbound (remote ip "localhost:41234"))'))
    expect(lines.filter((line) => line.startsWith('(allow network-outbound'))).toEqual(['(allow network-outbound (remote ip "localhost:41234"))'])
    expect(profile).toContain('(deny network-outbound (literal "/private/var/run/mDNSResponder"))')
    // No local socket either: this computer's services are reached only as Direct reaches them.
    expect(lines.indexOf('(deny network-outbound (remote unix-socket))')).toBeGreaterThan(-1)
    // Other bots' private temporary folders are never readable.
    expect(profile).toContain(`(deny file-read* (regex #"^/Users/Shared/mb${'[0-9a-f]'.repeat(10)}(/|$)"))`)
    expect(() => seatbeltProfile({ ...input, network: { kind: 'public' } })).toThrow()
    expect(() => seatbeltProfile({ ...input, network: { kind: 'public' }, proxyPort: 0 })).toThrow()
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

  it("the tools it runs keep their settings in its own folder, never the owner's: gh, git, npm and pip", () => {
    const tools = { ...folders, toolHome: '/s/act-1' }
    const linux = mousseHeldSpawn(held, 'make', tools, 'linux', { PATH: '' })
    expect(pairs(linux.args, '--setenv')).toEqual(expect.arrayContaining(['GH_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'npm_config_cache', 'PIP_CACHE_DIR']))
    expect(linux.args[linux.args.indexOf('GH_CONFIG_DIR') + 1]).toBe('/s/act-1/gh')
    const mac = mousseHeldSpawn(held, 'make', tools, 'darwin', { PATH: '' })
    // sandbox-exec hands its own environment on: `env` sets them inside, before the shell.
    expect(mac.args.slice(mac.args.indexOf('/usr/bin/env'))).toEqual(expect.arrayContaining(['GH_CONFIG_DIR=/s/act-1/gh', 'GIT_CONFIG_GLOBAL=/s/act-1/gitconfig', '/bin/sh', '-c', 'make']))
    // Without a folder of its own, nothing is added.
    expect(mousseHeldSpawn(held, 'make', folders, 'darwin', { PATH: '' }).args).not.toContain('/usr/bin/env')
  })

  it("macOS with the public web: told where Mousse's proxy is, every way programs read it; no proxy running, no start", async () => {
    const publicWeb = { kind: 'held', revision: 1, network: { kind: 'public' } } as const
    await stopSharedBotConnectProxy()
    expect(() => mousseHeldSpawn(publicWeb, 'make', folders, 'darwin', { PATH: '' })).toThrow(expect.objectContaining({ code: PUBLIC_WEB_NOT_READY }))
    const proxy = await sharedBotConnectProxy()
    try {
      const spawn = mousseHeldSpawn(publicWeb, 'make', folders, 'darwin', { PATH: '' })
      const url = `http://127.0.0.1:${proxy.port}`
      expect(spawn.args[1]).toContain(`(allow network-outbound (remote ip "localhost:${proxy.port}"))`)
      expect(spawn.args).toEqual(expect.arrayContaining([`HTTPS_PROXY=${url}`, `https_proxy=${url}`, `ALL_PROXY=${url}`, 'NODE_USE_ENV_PROXY=1', `npm_config_https_proxy=${url}`, `PIP_PROXY=${url}`]))
    } finally {
      await stopSharedBotConnectProxy()
    }
  })
})

describe("a held command's start: the sandbox's own failure, or the command's", () => {
  it.each([
    ['bubblewrap refused user namespaces', 'linux', 1, 'bwrap: setting up uid map: Permission denied\n', undefined, 'userns_blocked'],
    ['bubblewrap could not mount', 'linux', 1, "bwrap: Can't mount proc on /newroot/proc: Operation not permitted", undefined, 'userns_blocked'],
    ['bubblewrap could not find a folder', 'linux', 1, "bwrap: Can't find source path /gone: No such file or directory", undefined, 'start_failed'],
    ['bubblewrap is not there', 'linux', null, '', 'ENOENT', 'missing_packages'],
    ['sandbox-exec refused', 'darwin', 71, 'sandbox-exec: sandbox_apply: Operation not permitted\n', undefined, 'start_failed'],
    ["the relay couldn't reach Mousse's proxy", 'linux', 125, "mousse-sandbox-relay: can't reach Mousse's network proxy at /run/mousse-sandbox/proxy.sock: Connection refused\n", undefined, 'start_failed'],
    ["Mousse's proxy wasn't running at the start", 'linux', null, '', PUBLIC_WEB_NOT_READY, 'start_failed'],
    ['a command that exits 125 by itself', 'linux', 125, 'docker: invalid reference format', undefined, undefined],
    // The command's own failures: never the sandbox's.
    ['the command failed', 'linux', 1, 'make: *** No rule to make target', undefined, undefined],
    ['the command printed bwrap\'s words but succeeded', 'linux', 0, 'bwrap: hello', undefined, undefined],
    ['a network error inside', 'linux', 6, 'curl: (6) Could not resolve host: api.github.com', undefined, undefined],
    ['gh not signed in', 'darwin', 4, 'To get started with GitHub CLI, please run:  gh auth login', undefined, undefined]
  ] as const)('%s', (_name, platform, code, output, spawnError, reason) => {
    const failure = heldStartFailure({ platform, code, output, provider: 'Mousse', ...(spawnError ? { spawnError } : {}) })
    expect(failure?.reason).toBe(reason)
  })

  it("a bot folder on a Windows drive, and AppArmor's rule, say so in the details", () => {
    const refusedDrive = "bwrap: Can't mkdir /mnt/c/Users/me/bot: Permission denied"
    const drive = linuxStartFailure(refusedDrive, 'Mousse', () => false, () => true)
    expect(drive).toMatchObject({ reason: 'start_failed', detail: expect.stringContaining(WSL_DRIVE_DETAIL) })
    expect(drive.detail).toContain('/mnt/c/Users/me/bot')
    // A folder that is simply missing there (seen on WSL 2) is not the drive's fault.
    const missing = "bwrap: Can't find source path /mnt/c/gone: No such file or directory"
    expect(linuxStartFailure(missing, 'Mousse', () => false, () => true)).toMatchObject({ reason: 'start_failed', detail: missing })
    // Off WSL, /mnt/c is any folder: bubblewrap's own words.
    expect(linuxStartFailure(refusedDrive, 'Mousse', () => false, () => false)).toMatchObject({ reason: 'start_failed', detail: refusedDrive })
    const refused = 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted'
    expect(linuxStartFailure(refused, 'Mousse', () => true)).toMatchObject({ reason: 'userns_blocked', detail: expect.stringContaining(APPARMOR_USERNS_DETAIL) })
    expect(linuxStartFailure(refused, 'Mousse', () => false)).toMatchObject({ reason: 'userns_blocked', detail: refused })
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

// The real sandbox, where this computer has it: the bubblewrap a launch uses (the shipped one, else the system's).
const BWRAP = process.platform === 'linux' ? chosenBubblewrap(process.env, 'blocked') : undefined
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

// The helpers this checkout built (scripts/build-sandbox-helpers.mjs), on Linux: the shipped bubblewrap, and the public
// web through Mousse's relay to a proxy on this computer.
const SHIPPED = process.platform === 'linux' ? findLinuxSandboxHelpers() : {}

describe.runIf(SHIPPED.bwrap !== undefined && SHIPPED.relay !== undefined)("a held command in the shipped bubblewrap, with the public web through Mousse's relay", () => {
  let base: string | undefined
  let proxy: BotConnectProxy | undefined
  let site: Server | undefined
  afterEach(async () => {
    await proxy?.close()
    site?.close()
    proxy = undefined
    site = undefined
    await stopSharedBotConnectProxy()
    if (base) rmSync(base, { recursive: true, force: true })
  })

  /** A folder for the bot, and a site on this computer that the test's proxy lets through (Mousse's refuses loopback). */
  async function start(): Promise<{ files: string; port: number }> {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-relay-')))
    const files = join(base, 'files')
    mkdirSync(files)
    site = createServer((_req, res) => res.end('hello from the site'))
    await new Promise<void>((resolve) => site!.listen(0, '127.0.0.1', resolve))
    proxy = await startBotConnectProxy({ refuses: () => false, socket: true })
    return { files, port: (site.address() as AddressInfo).port }
  }

  /** Runs `script` in bash, held with the public web; never blocks this process, where the proxy answers. */
  function held(files: string, script: string, socket = proxy!.socket!): Promise<{ code: number | null; out: string }> {
    const args = bubblewrapArgs(['/bin/bash', '-c', script], { cwd: files, writable: [files], readOnly: [], network: { kind: 'public' }, publicWeb: { relay: SHIPPED.relay!, socket } })
    return new Promise((resolve) => {
      const child = spawn(SHIPPED.bwrap!, args, { cwd: files, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
      child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
      child.on('close', (code) => resolve({ code, out }))
    })
  }

  it("starts in the probe, the public web included; launched as a bot's command is, Mousse's own proxy refuses this computer", async () => {
    const { files, port } = await start()
    expect(await mousseRunnerSupport({ platform: 'linux', env: process.env, helpers: SHIPPED }).probe({ kind: 'public' })).toBeUndefined()
    // The launch a background or secret command gets: the shared proxy the probe started, with its rules.
    const request = `exec 3<>/dev/tcp/127.0.0.1/3128 && printf 'GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n' >&3 && cat <&3`
    const launch = mousseHeldSpawn({ kind: 'held', revision: 1, network: { kind: 'public' } }, ['/bin/bash', '-c', request], { cwd: files, writable: [files], readOnly: [] }, 'linux', process.env, SHIPPED)
    const out = await new Promise<string>((resolve) => {
      const child = spawn(launch.program, launch.args, { cwd: files, stdio: ['ignore', 'pipe', 'pipe'] })
      let text = ''
      child.stdout.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')))
      child.stderr.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')))
      child.on('close', () => resolve(text))
    })
    expect(out).toContain('403')
    expect(out).not.toContain('hello from the site')
  })

  it('reaches a site through the proxy, and not directly; it is told where the proxy is', async () => {
    const { files, port } = await start()
    const request = `exec 3<>/dev/tcp/127.0.0.1/3128 && printf 'GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n' >&3 && cat <&3`
    expect((await held(files, request)).out).toContain('hello from the site')
    // The computer's loopback is not the sandbox's: the site can't be reached around the proxy.
    expect((await held(files, `exec 3<>/dev/tcp/127.0.0.1/${port} && echo reached`)).out).not.toContain('reached')
    expect((await held(files, 'echo "$HTTPS_PROXY $https_proxy $NODE_USE_ENV_PROXY"')).out.trim()).toBe('http://127.0.0.1:3128 http://127.0.0.1:3128 1')
  })

  it("passes the command's exit code through; a proxy that doesn't answer starts nothing", async () => {
    const { files } = await start()
    expect((await held(files, 'exit 7')).code).toBe(7)
    const dead = join(base, 'dead.sock')
    writeFileSync(dead, '')
    const result = await held(files, 'echo ran', dead)
    expect(result.out).not.toContain('ran')
    expect(heldStartFailure({ platform: 'linux', code: result.code, output: result.out, provider: 'Mousse' })).toMatchObject({ reason: 'start_failed', detail: expect.stringContaining("can't reach Mousse's network proxy") })
  })
})

describe.runIf(SANDBOX_EXEC)("macOS: a held command with the public web reaches Mousse's proxy and nothing else", () => {
  let base: string | undefined
  let proxy: BotConnectProxy | undefined
  let site: Server | undefined
  afterEach(async () => {
    await proxy?.close()
    site?.close()
    proxy = undefined
    site = undefined
    if (base) rmSync(base, { recursive: true, force: true })
  })

  it('reaches a site through the proxy, and not around it', async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-seatbelt-')))
    site = createServer((_req, res) => res.end('hello from the site'))
    await new Promise<void>((resolve) => site!.listen(0, '127.0.0.1', resolve))
    // The test's proxy lets this computer through (Mousse's refuses it).
    proxy = await startBotConnectProxy({ refuses: () => false })
    const port = (site.address() as AddressInfo).port
    const run = (script: string) => new Promise<string>((resolve) => {
      const profile = seatbeltProfile({ writable: [base!], readable: [], home: realpathSync(homedir()), network: { kind: 'public' }, proxyPort: proxy!.port })
      const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', script], { cwd: base, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
      child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
      child.on('close', () => resolve(out))
    })
    expect(await run(`curl -sS -m 5 -x http://127.0.0.1:${proxy.port} http://127.0.0.1:${port}/`)).toContain('hello from the site')
    expect(await run(`curl -sS -m 5 --noproxy '*' http://127.0.0.1:${port}/ || echo refused`)).toContain('refused')
    // Another bot's private temporary folder of Claude Code's is never readable (`claudeMacBotTemp`).
    if (existsSync('/Users/Shared')) {
      const other = join('/Users/Shared', `mb${Math.random().toString(16).slice(2, 12).padEnd(10, '0')}`)
      mkdirSync(other, { mode: 0o700 })
      try {
        writeFileSync(join(other, 'out.txt'), 'another bot\'s output')
        expect(await run(`cat "${other}/out.txt" || echo refused`)).not.toContain("another bot's output")
      } finally {
        rmSync(other, { recursive: true, force: true })
      }
    }
    // A local socket of a service on this computer is closed too.
    const socket = join(base, 'svc.sock')
    const service = createNetServer((connection) => connection.end('hello from the socket'))
    await new Promise<void>((resolve) => service.listen(socket, resolve))
    try {
      expect(await run(`/usr/bin/nc -U "${socket}" </dev/null || echo refused`)).not.toContain('hello from the socket')
    } finally {
      service.close()
    }
  })
})
