/**
 * The parts of a headless self-update that differ per platform, and the shared rules that keep two updates from
 * running at once and a failed write from taking the service down.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installFolderLockPath, takeInstallFolderLock, takeOverInstallFolderLock } from '../../src/main/updates/installFolderLock'
import { downloadVerified, DownloadError } from '../../src/mms/updates/selfInstall/download'
import { serviceArguments } from '../../src/mms/updates/selfInstall/handoff'
import { macAssetName, MacInstaller, teamIdentifier } from '../../src/mms/updates/selfInstall/macInstaller'
import { parseSupervisor, parseTarget } from '../../src/mms/updates/selfInstall/target'
import { installedHandoffScript, psQuote, swapPortable, winPortableAssetName, winSetupAssetName } from '../../src/mms/updates/selfInstall/winInstaller'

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
  const sign = (team: string) => `Executable=/x\nIdentifier=com.ryspa.mousse\nTeamIdentifier=${team}\n`

  it('names the architecture zip and reads the team a bundle is signed by', () => {
    expect(macAssetName('0.1.5-nightly.20261130.195', 'arm64')).toBe('Mousse-0.1.5-nightly.20261130.195-arm64-mac.zip')
    expect(macAssetName('0.1.5', 'x64')).toBe('Mousse-0.1.5-x64-mac.zip')
    expect(teamIdentifier(sign('ABCDE12345'))).toBe('ABCDE12345')
    expect(teamIdentifier('TeamIdentifier=not set\n')).toBeUndefined()
  })

  it.each([
    ['a signature that does not verify', { verify: false }, /signature does not verify/],
    ['another team', { team: 'ZZZZZ99999' }, /signed by team ZZZZZ99999, not ABCDE12345/],
    ['Gatekeeper refusing it', { gatekeeper: false }, /Gatekeeper does not accept it/],
    ['another version inside', { version: '0.1.4' }, /reports version 0.1.4/]
  ])('refuses a staged bundle with %s', async (_case, broken: { verify?: boolean; team?: string; gatekeeper?: boolean; version?: string }, reason) => {
    const run = async (command: string, args: string[]): Promise<string> => {
      const target = args.at(-1)!
      const staged = target.includes('staged')
      if (command.endsWith('codesign') && args[0] === '--verify') {
        if (staged && broken.verify === false) throw new Error('invalid signature')
        return ''
      }
      if (command.endsWith('codesign')) return sign(staged ? (broken.team ?? 'ABCDE12345') : 'ABCDE12345')
      if (command.endsWith('spctl')) {
        if (broken.gatekeeper === false) throw new Error('rejected')
        return 'accepted'
      }
      return `mousse-cli ${broken.version ?? '0.2.0'}\n`
    }
    const installer = new MacInstaller({ platform: 'darwin', root: '/Applications/.mousse-versions', app: '/Applications/Mousse.app', arch: 'arm64' }, '0.1.0', { run })
    const validate = (installer as unknown as { validate(d: string, v: string): Promise<void> }).validate.bind(installer)
    await expect(validate('/tmp/staged', '0.2.0')).rejects.toThrow(reason)
  })
})

describe('Windows', () => {
  it('names the official files of both shapes', () => {
    expect(winPortableAssetName('0.1.5', 'x64')).toBe('mousse-cli-0.1.5-win-x64.exe')
    expect(winSetupAssetName('0.1.5', 'x64')).toBe('Mousse.Setup.0.1.5.exe')
    expect(winSetupAssetName('0.1.5', 'arm64')).toBe('Mousse.Setup.0.1.5-arm64.exe')
  })

  it('replaces the portable program with a kept version, and says why when that version is not kept', async () => {
    const dir = temp('mousse-portable-')
    try {
      const exe = join(dir, 'mousse-cli.exe')
      const root = join(dir, '.mousse-versions')
      writeFileSync(exe, 'old')
      mkdirSync(join(root, '0.2.0'), { recursive: true })
      writeFileSync(join(root, '0.2.0', 'mousse-cli.exe'), 'new')
      const target = { platform: 'win32' as const, shape: 'portable' as const, root, exe, arch: 'x64' as const }
      await swapPortable(target, '0.2.0')
      expect(readFileSync(exe, 'utf8')).toBe('new')
      expect(existsSync(join(root, '0.2.0', 'mousse-cli.exe'))).toBe(true)
      await expect(swapPortable(target, '0.3.0')).rejects.toThrow(/not kept/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const script = installedHandoffScript({
    home: "C:\\Users\\O'Neil\\Mousse Home",
    root: 'C:\\Users\\x\\AppData\\Local\\Mousse\\updates',
    installDir: 'C:\\Users\\x\\AppData\\Local\\Programs\\Mousse',
    from: '0.1.0',
    to: '0.2.0',
    kind: 'update',
    setupTo: 'C:\\Users\\x\\AppData\\Local\\Mousse\\updates\\0.2.0\\Mousse.Setup.0.2.0.exe',
    setupFrom: 'C:\\Users\\x\\AppData\\Local\\Mousse\\updates\\0.1.0\\Mousse.Setup.0.1.0.exe',
    supervisor: { kind: 'task', name: 'MousseMMS' },
    timeoutMs: 60_000,
    lockPath: 'C:\\Temp\\mousse-update-abc.lock',
    lockHolder: 4242
  })

  it('writes the installed-app handoff with every path quoted, the home kept literally', () => {
    expect(psQuote("O'Neil")).toBe("'O''Neil'")
    expect(script).toContain("$env:MOUSSE_HOME = 'C:\\Users\\O''Neil\\Mousse Home'")
    expect(script).toContain("schtasks.exe /Run /TN 'MousseMMS'")
    expect(script).toContain("Install 'C:\\Users\\x\\AppData\\Local\\Mousse\\updates\\0.1.0\\Mousse.Setup.0.1.0.exe'")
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
