/**
 * The parts of a headless self-update that differ per platform, and the shared rules that keep two updates from
 * running at once and a failed write from taking the service down.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Writable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installFolderLockPath, takeInstallFolderLock, takeOverInstallFolderLock } from '../../src/main/updates/installFolderLock'
import { downloadVerified, DownloadError } from '../../src/mms/updates/selfInstall/download'
import { launchdPrintMatches, serviceArguments, taskStartsThis } from '../../src/mms/updates/selfInstall/handoff'
import { lockFolderOf } from '../../src/mms/updates/selfInstall/installer'
import { writeReleaseRecord } from '../../src/mms/updates/selfInstall/integrity'
import { atomicExchange, designatedRequirement, macAssetName, macBundleProblem, MacInstaller, swapBundle, teamIdentifier } from '../../src/mms/updates/selfInstall/macInstaller'
import { parseSupervisor, parseTarget } from '../../src/mms/updates/selfInstall/target'
import { installedHandoffScript, psQuote, swapPortable, winArg, winPortableAssetName, winSetupAssetName } from '../../src/mms/updates/selfInstall/winInstaller'
import { buildSystemdUnitContent, parseExecStart, systemdWord } from '../../src/mms/startup/linuxSystemd'
import { pointUnitAtLauncher, unitExecutable } from '../../src/mms/updates/selfInstall/linuxLayout'

function temp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('a download whose disk fails', () => {
  const body = Buffer.alloc(256 * 1024, 7)
  const sha = createHash('sha256').update(body).digest('hex')
  let server: Server
  let url = ''
  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-length': body.length })
      res.end(body)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/file`
  })
  afterAll(() => server.close())

  it('fails the download with the reason, and nothing escapes as an unhandled error', async () => {
    const unhandled: unknown[] = []
    const onError = (error: unknown) => unhandled.push(error)
    process.on('uncaughtException', onError)
    process.on('unhandledRejection', onError)
    try {
      const full = () =>
        new Writable({
          write(_chunk, _encoding, callback) {
            callback(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))
          }
        }) as unknown as import('node:fs').WriteStream
      const failed = await downloadVerified({ url, destination: join(tmpdir(), 'never-written'), sha256: sha, maxBytes: 1e7, openFile: full }).catch((e: unknown) => e)
      expect(failed).toBeInstanceOf(DownloadError)
      expect((failed as Error).message).toContain('ENOSPC')
      // A folder that is gone: the file cannot even be opened.
      const missing = await downloadVerified({ url, destination: join(tmpdir(), 'no-such-folder-mousse', 'file'), sha256: sha, maxBytes: 1e7 }).catch((e: unknown) => e)
      expect(missing).toBeInstanceOf(DownloadError)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('uncaughtException', onError)
      process.off('unhandledRejection', onError)
    }
  })
})

describe('the install lock across the service, its handoff and anyone else', () => {
  it('passes from the service to its handoff in one step, and nobody else gets in until the handoff is done', () => {
    const directory = temp('mousse-lock-')
    try {
      const folder = '/opt/mousse/root'
      const alive = new Set([100, 200, 300])
      const opts = (pid: number) => ({ folder, directory, pid, staleMs: 60_000, alive: (p: number) => alive.has(p) })
      // The service (100) switched and holds the lock while it starts its handoff (200).
      const service = takeInstallFolderLock(opts(100), 'install')
      expect(service).not.toBeNull()
      // A command line (300) wanting to roll back meanwhile is refused.
      expect(takeInstallFolderLock(opts(300), 'install')).toBeNull()
      // The handoff takes it over from the service, and the service going away changes nothing.
      const handoff = takeOverInstallFolderLock(opts(200), 100)
      expect(handoff).not.toBeNull()
      alive.delete(100)
      service!()
      expect(JSON.parse(readFileSync(installFolderLockPath(directory, folder), 'utf8')).pid).toBe(200)
      expect(takeInstallFolderLock(opts(300), 'install')).toBeNull()
      // Someone else can't take it over by naming the service either.
      expect(takeOverInstallFolderLock(opts(300), 100)).toBeNull()
      // Once the handoff settled the switch and let go, the next update may start.
      handoff!()
      const next = takeInstallFolderLock(opts(300), 'install')
      expect(next).not.toBeNull()
      next!()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('macOS: the signed bundle', () => {
  const REQ = 'anchor apple generic and identifier "com.ryspa.mousse" and certificate leaf[subject.OU] = ABCDE12345'
  const sign = (team: string) => `Executable=/x\nIdentifier=com.ryspa.mousse\nTeamIdentifier=${team}\n`

  it('names the architecture zip and reads the team and requirement a bundle is signed with', () => {
    expect(macAssetName('0.1.5-nightly.20261130.195', 'arm64')).toBe('Mousse-0.1.5-nightly.20261130.195-arm64-mac.zip')
    expect(macAssetName('0.1.5', 'x64')).toBe('Mousse-0.1.5-x64-mac.zip')
    expect(teamIdentifier(sign('ABCDE12345'))).toBe('ABCDE12345')
    expect(teamIdentifier('TeamIdentifier=not set\n')).toBeUndefined()
    expect(designatedRequirement(`Executable=/x\ndesignated => ${REQ}\n`)).toBe(REQ)
  })

  /** `codesign` and `spctl` as macOS answers them, for a running bundle and a staged one broken in one way. */
  function tools(broken: { requirement?: boolean; team?: string; gatekeeper?: boolean; version?: string; adhoc?: boolean; runningGatekeeper?: boolean }) {
    const calls: string[][] = []
    const run = async (command: string, args: string[]): Promise<string> => {
      calls.push([command, ...args])
      const target = args.at(-1)!
      const staged = !target.endsWith('/Applications/Mousse.app')
      if (command.endsWith('codesign') && args[0] === '-d' && args[1] === '-r-') return `Executable=/x\ndesignated => ${broken.adhoc ? 'cdhash H"00"' : REQ}\n`
      if (command.endsWith('codesign') && args[0] === '--verify') {
        if (!args.some((arg) => arg === `--test-requirement==${REQ}`)) throw new Error('verified without the running requirement')
        if (staged && broken.requirement === false) throw new Error('test-requirement: code failed to satisfy specified code requirement(s)')
        return ''
      }
      if (command.endsWith('codesign')) return sign(staged ? (broken.team ?? 'ABCDE12345') : 'ABCDE12345')
      if (command.endsWith('spctl')) {
        if (!staged && broken.runningGatekeeper === false) throw new Error('rejected')
        if (staged && broken.gatekeeper === false) throw new Error('rejected')
        return 'accepted'
      }
      return `mousse-cli ${broken.version ?? '0.2.0'}\n`
    }
    const installer = new MacInstaller({ platform: 'darwin', root: '/Applications/.mousse-versions', app: '/Applications/Mousse.app', arch: 'arm64' }, '0.1.0', { run })
    const validate = (installer as unknown as { validate(d: string, v: string): Promise<void> }).validate.bind(installer)
    return { calls, validate }
  }

  it.each([
    ['another signer (it does not satisfy the running bundle\'s requirement)', { requirement: false }, /does not verify as this app's/],
    ['another team', { team: 'ZZZZZ99999' }, /signed by team ZZZZZ99999, not ABCDE12345/],
    ['Gatekeeper refusing it', { gatekeeper: false }, /Gatekeeper does not accept it/],
    ['another version inside', { version: '0.1.4' }, /reports version 0.1.4/],
    ['a running bundle signed ad hoc', { adhoc: true }, /signed ad hoc/]
  ])('refuses a staged bundle with %s, and runs nothing of it before its signature checks out', async (_case, broken, reason) => {
    const { calls, validate } = tools(broken)
    await expect(validate('/tmp/staged', '0.2.0')).rejects.toThrow(reason)
    if (!('version' in broken)) expect(calls.some(([command]) => command!.endsWith('mousse-cli'))).toBe(false)
  })

  it('holds Gatekeeper to the bar of the running bundle: a test build signed by a disposable identity checks out', async () => {
    const { calls, validate } = tools({ runningGatekeeper: false, gatekeeper: false })
    await expect(validate('/tmp/staged', '0.2.0')).resolves.toBeUndefined()
    expect(calls.filter(([command, , , target]) => command!.endsWith('spctl') && target === '/tmp/staged/Mousse.app')).toEqual([])
  })

  /** Exchanges two paths the way `renameatx_np(RENAME_SWAP)` does (here in three renames; the test only follows the calls). */
  function exchanger() {
    const calls: Array<[string, string]> = []
    const exchange = (a: string, b: string) => {
      calls.push([a, b])
      const t = `${a}.x`
      renameSync(a, t)
      renameSync(b, a)
      renameSync(t, b)
    }
    return { calls, exchange }
  }

  function macDirs() {
    const dir = temp('mousse-mac-')
    const root = join(dir, '.mousse-versions')
    const app = join(dir, 'Mousse.app')
    const bundle = (path: string, text: string) => {
      mkdirSync(join(path, 'Contents'), { recursive: true })
      writeFileSync(join(path, 'Contents', 'Info.plist'), text)
    }
    bundle(app, 'old')
    bundle(join(root, '0.2.0', 'Mousse.app'), 'new')
    // `cp -cR` and `ditto` stand-ins: a plain copy.
    const run = async (command: string, args: string[]): Promise<string> => {
      if (command === '/bin/mkdir') mkdirSync(args.at(-1)!, { recursive: true })
      else if (command === '/bin/cp') {
        const [from, to] = args.slice(-2) as [string, string]
        mkdirSync(join(to, 'Contents'), { recursive: true })
        writeFileSync(join(to, 'Contents', 'Info.plist'), readFileSync(join(from, 'Contents', 'Info.plist')))
      }
      return ''
    }
    return { dir, root, app, run, target: { platform: 'darwin' as const, root, app, arch: 'arm64' as const } }
  }
  const plist = (app: string) => readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8')

  it('swaps the bundle in one exchange after checking the clone, keeps the old one until the new version is confirmed, and undoes in one exchange', async () => {
    const { dir, app, run, target } = macDirs()
    try {
      const { calls, exchange } = exchanger()
      const checked: string[] = []
      const swapped = await swapBundle(target, '0.2.0', { run, exchange, check: async (bundle) => void checked.push(plist(bundle)) })
      expect(checked).toEqual(['new'])
      expect(calls).toHaveLength(1)
      expect(plist(app)).toBe('new')
      const aside = calls[0]![0]
      expect(plist(aside)).toBe('old')
      await swapped.undo()
      expect(calls).toHaveLength(2)
      expect(plist(app)).toBe('old')
      expect(existsSync(aside)).toBe(false)
      // Confirmed instead: the old bundle goes, Mousse.app stays the new one.
      const again = await swapBundle(target, '0.2.0', { run, exchange })
      again.commit()
      expect(plist(app)).toBe('new')
      expect(existsSync(calls[2]![0])).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('never swaps without the one-call exchange, or with a clone that does not check out', async () => {
    const { dir, app, run, target } = macDirs()
    try {
      await expect(swapBundle(target, '0.2.0', { run, exchange: null })).rejects.toThrow(/in one step/)
      const { calls, exchange } = exchanger()
      await expect(swapBundle(target, '0.2.0', { run, exchange, check: async () => Promise.reject(new Error('bad signature')) })).rejects.toThrow('bad signature')
      expect(calls).toEqual([])
      expect(plist(app)).toBe('old')
      expect(readdirSync(dirname(app)).filter((name) => name.startsWith('.Mousse-'))).toEqual([])
      expect(macBundleProblem(app, () => null)).toMatch(/can't swap Mousse.app in one step/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'darwin')('exchanges two folders atomically with renameatx_np on this Mac', () => {
    const dir = temp('mousse-swap-')
    try {
      mkdirSync(join(dir, 'a'))
      mkdirSync(join(dir, 'b'))
      writeFileSync(join(dir, 'a', 'f'), 'A')
      writeFileSync(join(dir, 'b', 'f'), 'B')
      const exchange = atomicExchange()
      expect(exchange).not.toBeNull()
      exchange!(join(dir, 'a'), join(dir, 'b'))
      expect(readFileSync(join(dir, 'a', 'f'), 'utf8')).toBe('B')
      expect(readFileSync(join(dir, 'b', 'f'), 'utf8')).toBe('A')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('restarts through a login agent only when the agent starts this bundle\'s CLI', () => {
    const cli = '/Users/u/Applications/Mousse.app/Contents/Resources/mousse-cli'
    const printed = (program: string, pid = 42) => `gui/501/com.example.test = {\n\tactive count = 1\n\tprogram = ${program}\n\targuments = {\n\t\t${program}\n\t\tservice\n\t\trun\n\t}\n\tpid = ${pid}\n}\n`
    expect(launchdPrintMatches(printed(cli), cli, 42)).toBe(true)
    expect(launchdPrintMatches(printed(cli), cli, 43)).toBe(false)
    expect(launchdPrintMatches(printed('/Applications/Other.app/Contents/Resources/mousse-cli'), cli)).toBe(false)
  })
})

describe('Windows', () => {
  it('names the official files of both shapes', () => {
    expect(winPortableAssetName('0.1.5', 'x64')).toBe('mousse-cli-0.1.5-win-x64.exe')
    expect(winSetupAssetName('0.1.5', 'x64')).toBe('Mousse.Setup.0.1.5.exe')
    expect(winSetupAssetName('0.1.5', 'arm64')).toBe('Mousse.Setup.0.1.5-arm64.exe')
  })

  it('replaces the portable program only with a kept copy that is still its release file', async () => {
    const dir = temp('mousse-portable-')
    try {
      const exe = join(dir, 'mousse-cli.exe')
      const root = join(dir, '.mousse-versions')
      writeFileSync(exe, 'old')
      mkdirSync(join(root, '0.2.0'), { recursive: true })
      writeFileSync(join(root, '0.2.0', 'mousse-cli.exe'), 'new')
      const sha = createHash('sha256').update('new').digest('hex')
      const target = { platform: 'win32' as const, shape: 'portable' as const, root, exe, arch: 'x64' as const }
      await expect(swapPortable(target, '0.2.0')).rejects.toThrow(/no record/)
      writeReleaseRecord(join(root, '0.2.0'), { version: '0.2.0', asset: winPortableAssetName('0.2.0', 'x64'), sha256: sha })
      await swapPortable(target, '0.2.0')
      expect(readFileSync(exe, 'utf8')).toBe('new')
      // A kept copy changed since it was checked is never put in place.
      writeFileSync(exe, 'old')
      writeFileSync(join(root, '0.2.0', 'mousse-cli.exe'), 'tampered')
      await expect(swapPortable(target, '0.2.0')).rejects.toThrow(/changed since it was checked/)
      expect(readFileSync(exe, 'utf8')).toBe('old')
      await expect(swapPortable(target, '0.3.0')).rejects.toThrow(/no record/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('quotes arguments as Windows reads them back', () => {
    expect(winArg('service')).toBe('service')
    expect(winArg('C:\\Users\\Ada Lovelace\\Mousse')).toBe('"C:\\Users\\Ada Lovelace\\Mousse"')
    expect(winArg('C:\\dir with space\\')).toBe('"C:\\dir with space\\\\"')
    expect(winArg('say "hi"')).toBe('"say \\"hi\\""')
  })

  const installDir = 'C:\\Users\\Ada Lovelace\\AppData\\Local\\Programs\\Mousse'
  const script = installedHandoffScript({
    home: "C:\\Users\\O'Neil\\Mousse Home",
    root: 'C:\\Users\\x\\AppData\\Local\\Mousse\\updates',
    installDir,
    from: '0.1.0',
    to: '0.2.0',
    kind: 'update',
    setupTo: 'C:\\Users\\x\\AppData\\Local\\Mousse\\updates\\0.2.0\\Mousse.Setup.0.2.0.exe',
    setupToSha256: 'b'.repeat(64),
    setupFrom: 'C:\\Users\\x\\AppData\\Local\\Mousse\\updates\\0.1.0\\Mousse.Setup.0.1.0.exe',
    setupFromSha256: 'a'.repeat(64),
    supervisor: { kind: 'task', name: 'MousseMMS' },
    timeoutMs: 60_000,
    lockPath: 'C:\\Temp\\mousse-update-abc.lock',
    lockHolder: 4242,
    waitPids: [4242, 4241],
    env: { MOUSSE_UPDATE_RELEASES_URL: 'http://127.0.0.1:8099' }
  })
  const at = (needle: string) => {
    const index = script.indexOf(needle)
    expect(index, needle).toBeGreaterThan(-1)
    return index
  }

  it('writes the installed-app handoff with every path quoted, the home kept literally', () => {
    expect(psQuote("O'Neil")).toBe("'O''Neil'")
    at("$env:MOUSSE_HOME = 'C:\\Users\\O''Neil\\Mousse Home'")
    at("$env:MOUSSE_UPDATE_RELEASES_URL = 'http://127.0.0.1:8099'")
    at("$StartKind = 'task'; $TaskName = 'MousseMMS'")
    at('$WaitPids = @(4242,4241)')
  })

  it('pins the setup program to the install folder (/D= raw and last) and checks each setup program by its SHA-256 first', () => {
    at("-ArgumentList ('--updated /S /D=' + $InstallDir)")
    at(`$InstallDir = '${installDir}'`)
    expect(script).not.toContain('--force-run')
    expect(at('Get-FileHash -Algorithm SHA256 -LiteralPath $setup')).toBeLessThan(at('$p = Start-Process -FilePath $setup'))
    at(`$SetupToSha = '${'b'.repeat(64)}'`)
    at(`$SetupFromSha = '${'a'.repeat(64)}'`)
  })

  it('arms its own recovery before it touches the install, and confirms the installed version before it starts the service', () => {
    at('param([switch]$Recover)')
    at("$RunOnceName = '!MousseUpdateRecovery'")
    expect(at('  Arm\r\n')).toBeLessThan(at('    StopAll\r\n'))
    // Without the CLI (the setup program removed it) whatever runs from the folder is ended by its path.
    at('FromInstall | Stop-Process -Force')
    // The install counts only once the folder's Mousse.exe carries the version and mousse-cli.exe is there.
    expect(at('function Install(')).toBeLessThan(at('  Confirm $version'))
    at("if (-not (Test-Path -LiteralPath $Cli)) { throw ('mousse-cli.exe is missing from '")
    // The full version is in FileVersion (`0.1.5-nightly.20261130.195.195`); ProductVersion holds only numbers there.
    at('(Get-Item -LiteralPath $App).VersionInfo.FileVersion')
    at("$v.StartsWith($version + '.')")
    expect(at('    Install $SetupTo $SetupToSha $To')).toBeLessThan(at("    SetPhase 'starting'\r\n    StartService"))
    // Run again after an interruption: a confirmed new version is finished, anything else is put back.
    at("$reason = 'The update was interrupted before Mousse ' + $To")
    // A put-back that fails stays armed for the next sign-in.
    expect(script.slice(at("result = 'failed'"))).not.toContain('Disarm')
  })

  it.runIf(process.platform === 'win32')('is a script PowerShell parses without errors', () => {
    const dir = temp('mousse-ps-')
    try {
      const file = join(dir, 'handoff.ps1')
      writeFileSync(file, script)
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); $e.Count`],
        { encoding: 'utf8' }
      )
      expect(out.trim()).toBe('0')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('starts the service through the scheduled task only when the task runs this install for this home', () => {
    const installed = { platform: 'win32' as const, shape: 'installed' as const, root: 'C:\\r', installDir: 'C:\\Users\\a\\AppData\\Local\\Programs\\Mousse', arch: 'x64' as const }
    const portable = { platform: 'win32' as const, shape: 'portable' as const, root: 'C:\\t\\.mousse-versions', exe: 'C:\\t\\mousse-cli.exe', arch: 'x64' as const }
    const home = 'C:\\Users\\a\\.mousse'
    const task = (execute: string, args = 'service run', userHome?: string) => ({ execute, arguments: args, ...(userHome ? { userHome } : {}) })
    expect(taskStartsThis(task('"C:\\Users\\a\\AppData\\Local\\Programs\\Mousse\\mousse-cli.cmd"'), installed, home, 'C:\\Users\\a')).toBe(true)
    expect(taskStartsThis(task('C:\\Users\\a\\AppData\\Local\\Programs\\Mousse\\Mousse.exe', '--cli service run'), installed, home, 'C:\\Users\\a')).toBe(true)
    // Another install, another home, or someone else's program: never run.
    expect(taskStartsThis(task('C:\\Other\\Mousse\\mousse-cli.cmd'), installed, home, 'C:\\Users\\a')).toBe(false)
    expect(taskStartsThis(task('C:\\Users\\a\\AppData\\Local\\Programs\\Mousse\\evil.exe'), installed, home, 'C:\\Users\\a')).toBe(false)
    expect(taskStartsThis(task('C:\\t\\mousse-cli.exe', 'service run --home "D:\\Other Home"'), portable, home, 'C:\\Users\\a')).toBe(false)
    expect(taskStartsThis(task('C:\\t\\mousse-cli.exe', 'service run --home "C:\\Users\\a\\.mousse"'), portable, home, 'C:\\Users\\a')).toBe(true)
    expect(taskStartsThis(task('C:\\t\\mousse-cli.exe', 'service run', 'D:\\Set By User'), portable, home, 'C:\\Users\\a')).toBe(false)
    expect(taskStartsThis(task('C:\\t\\mousse-cli.exe', 'service run', 'D:\\Set By User'), portable, 'D:\\Set By User', 'C:\\Users\\a')).toBe(true)
  })
})

describe('one install lock with the desktop app', () => {
  it("keys the lock by the folder the desktop app locks for its own updates (its executable's folder)", () => {
    expect(lockFolderOf({ platform: 'darwin', root: '/Applications/.mousse-versions', app: '/Applications/Mousse.app', arch: 'arm64' })).toBe(
      dirname(join('/Applications/Mousse.app', 'Contents', 'MacOS', 'Mousse'))
    )
    expect(lockFolderOf({ platform: 'win32', shape: 'installed', root: 'C:\\u\\Mousse\\updates', installDir: 'C:\\p\\Mousse', arch: 'x64' })).toBe('C:\\p\\Mousse')
    const directory = temp('mousse-lock-')
    try {
      const folder = lockFolderOf({ platform: 'darwin', root: '/A/.mousse-versions', app: '/A/Mousse.app', arch: 'arm64' })
      // The desktop app downloads its own update (its lock); the service's installer is refused meanwhile.
      const app = takeInstallFolderLock({ folder: join('/A/Mousse.app', 'Contents', 'MacOS'), directory, pid: 100, staleMs: 60_000, alive: () => true }, 'download')
      expect(app).not.toBeNull()
      expect(takeInstallFolderLock({ folder, directory, pid: 200, staleMs: 60_000, alive: () => true }, 'download')).toBeNull()
      app!()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('systemd units with spaces in their paths', () => {
  it('writes and reads back a program or setting with spaces, quotes or percent signs', () => {
    for (const path of ['/home/u/.local/bin/mousse-cli', '/home/Ada Lovelace/.local/bin/mousse-cli', '/home/o"neil/100%/mousse-cli', '/home/back\\slash/m']) {
      const parsed = parseExecStart(`${systemdWord(path)} service run --disable-gpu`)
      expect(parsed).toEqual({ prefix: '', program: path, rest: ' service run --disable-gpu' })
    }
    expect(systemdWord('/home/u/.local/bin/mousse-cli')).toBe('/home/u/.local/bin/mousse-cli')
    expect(() => systemdWord('/home/$USER/x')).toThrow()
    const unit = buildSystemdUnitContent('/home/Ada Lovelace/.local/bin/mousse-cli', '/home/Ada Lovelace/Mousse Home', { ELECTRON_DISABLE_SANDBOX: '1' }, ['--disable-gpu'])
    expect(unit).toContain('ExecStart="/home/Ada Lovelace/.local/bin/mousse-cli" service run --disable-gpu\n')
    expect(unit).toContain('Environment="MOUSSE_HOME=/home/Ada Lovelace/Mousse Home"\n')
    expect(unitExecutable(unit)).toBe('/home/Ada Lovelace/.local/bin/mousse-cli')
    // A plain path is written exactly as before.
    expect(buildSystemdUnitContent('/u/mousse-cli', '/u/.mousse')).toContain('ExecStart=/u/mousse-cli service run\nRestart=on-failure\nEnvironment=MOUSSE_HOME=/u/.mousse\n')
  })

  it('points a quoted unit at the launcher, keeping its prefix, arguments and every other line', () => {
    const dir = temp('mousse-unit-')
    try {
      const root = '/home/Ada Lovelace/.local/share/mousse/cli'
      const launcher = '/home/Ada Lovelace/.local/bin/mousse-cli'
      const unitPath = join(dir, 'mousse-mms.service')
      const before = `[Service]\nExecStart=-"${root}/0.1.0/squashfs-root/mousse" --cli service run --home "/srv/Mousse Home"\nEnvironment="MOUSSE_HOME=/srv/Mousse Home"\n`
      writeFileSync(unitPath, before)
      expect(pointUnitAtLauncher({ root, launcher, unit: unitPath })).toBe(true)
      expect(readFileSync(unitPath, 'utf8')).toBe(
        `[Service]\nExecStart=-"/home/Ada Lovelace/.local/bin/mousse-cli" service run --home "/srv/Mousse Home"\nEnvironment="MOUSSE_HOME=/srv/Mousse Home"\n`
      )
      expect(pointUnitAtLauncher({ root, launcher, unit: unitPath })).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('what the handoff is told', () => {
  it('reads back the targets and supervisors it is given, and refuses anything else', () => {
    const target = { platform: 'linux', root: '/r', launcher: '/l', exe: 'mousse', flavor: 'full', arch: 'x64' }
    expect(parseTarget(JSON.stringify(target))).toEqual(target)
    expect(() => parseTarget(JSON.stringify({ ...target, exe: 'bash' }))).toThrow()
    expect(() => parseTarget(JSON.stringify({ platform: 'darwin', root: '/r', app: '/a', arch: 'ppc' }))).toThrow()
    expect(parseSupervisor('{"kind":"systemd","unit":"my-mousse@1.service"}')).toEqual({ kind: 'systemd', unit: 'my-mousse@1.service' })
    expect(() => parseSupervisor('{"kind":"systemd","unit":"x; rm -rf ~"}')).toThrow()
    expect(parseSupervisor('{"kind":"process","args":["service","run","--home","/a b"]}')).toEqual({ kind: 'process', args: ['service', 'run', '--home', '/a b'] })
  })

  it("starts a service nobody supervises again with its own arguments, home included", () => {
    expect(serviceArguments(['/x/mousse-cli', '--cli', 'service', 'run', '--home', '/srv/mousse home', '--disable-gpu'])).toEqual(['service', 'run', '--home', '/srv/mousse home'])
    expect(serviceArguments(['/x/mousse-cli'])).toEqual(['service', 'run'])
  })
})
