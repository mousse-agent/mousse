import { copyFileSync, existsSync, openSync, readSync, closeSync, renameSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { BaseInstaller, messageOf, type InstallerDeps, type Report } from './installer'
import { downloadVerified } from './download'
import type { LinuxArch } from './releaseAssets'
import type { InstallTarget, Supervisor } from './target'

type Portable = Extract<InstallTarget, { shape: 'portable' }>
type Installed = Extract<InstallTarget, { shape: 'installed' }>

const MIN_FREE_BYTES = 600 * 1024 * 1024
const UNLOCK_WAIT_MS = 90_000
const TOOL_TIMEOUT_MS = 60_000

/** The portable CLI of a Windows build. */
export function winPortableAssetName(version: string, arch: LinuxArch): string {
  return `mousse-cli-${version}-win-${arch}.exe`
}

/** The setup program of a Windows build (x64 carries no architecture in its name). */
export function winSetupAssetName(version: string, arch: LinuxArch): string {
  return arch === 'x64' ? `Mousse.Setup.${version}.exe` : `Mousse.Setup.${version}-arm64.exe`
}

/** Whether `file` starts like a Windows program (an `MZ` header). */
function looksLikeProgram(file: string): boolean {
  const fd = openSync(file, 'r')
  try {
    const head = Buffer.alloc(2)
    readSync(fd, head, 0, 2, 0)
    return head.toString('latin1') === 'MZ'
  } finally {
    closeSync(fd)
  }
}

/** Single-quoted PowerShell text: every `'` doubled. */
export function psQuote(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`
}

/**
 * The product version a Windows program carries (`ProductVersion`, which release builds set to the full version).
 * The portable CLI can't be asked: its launcher returns at once and prints nothing.
 */
async function productVersion(file: string, run: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<string>, env: NodeJS.ProcessEnv): Promise<string> {
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item -LiteralPath ${psQuote(file)}).VersionInfo.ProductVersion`], { env, timeoutMs: TOOL_TIMEOUT_MS })
  return out.trim().split(/\r?\n/u)[0]!.trim()
}

/**
 * Windows, portable CLI: `exe` is the portable program the service runs from (`PORTABLE_EXECUTABLE_FILE`). Its
 * launcher holds the file while the service runs, so the swap waits for the clean stop: the handoff, running from the
 * copy kept in `root`, replaces `exe` with the kept copy of the version switched to in one rename. Its path stays, so
 * the scheduled task and the firewall rule for it stay too.
 */
export class WinPortableInstaller extends BaseInstaller {
  protected readonly minFreeBytes = MIN_FREE_BYTES
  readonly switchesAtActivate = false

  constructor(target: Portable, current: string, deps: InstallerDeps = {}) {
    super(target, current, deps)
  }

  get exe(): string {
    return (this.target as Portable).exe
  }

  assetName(version: string): string {
    return winPortableAssetName(version, this.target.arch)
  }

  hasVersion(version: string): boolean {
    return existsSync(this.keptExe(version))
  }

  keptExe(version: string): string {
    return join(this.root, version, basename(this.exe))
  }

  protected async unpack(file: string, staging: string): Promise<void> {
    if (!looksLikeProgram(file)) throw new Error('The release file is not a Windows program.')
    renameSync(file, join(staging, basename(this.exe)))
  }

  protected async validate(directory: string, version: string): Promise<void> {
    const reported = await productVersion(join(directory, basename(this.exe)), (c, a, o) => this.run(c, a, o), this.env)
    if (reported !== version) throw new Error(`The release file for ${version} carries version ${reported || 'none'}.`)
  }

  /** A copy of the running program (readable while it runs): what Roll back puts back, and what the handoff runs. */
  protected async keepCurrent(_report: Report): Promise<void> {
    if (this.hasVersion(this.current)) return
    const kept = this.keptExe(this.current)
    const temporary = `${kept}.part-${randomBytes(4).toString('hex')}`
    await import('node:fs').then(({ mkdirSync }) => mkdirSync(dirname(kept), { recursive: true }))
    copyFileSync(this.exe, temporary)
    renameSync(temporary, kept)
  }
}

/** Replaces the portable program with the kept `version`, once its launcher let go of it. */
export async function swapPortable(target: Portable, version: string, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  const kept = join(target.root, version, basename(target.exe))
  if (!existsSync(kept)) throw new Error(`Mousse ${version} is not kept in ${target.root}.`)
  const temporary = `${target.exe}.new-${randomBytes(4).toString('hex')}`
  copyFileSync(kept, temporary)
  const deadline = Date.now() + UNLOCK_WAIT_MS
  try {
    for (;;) {
      try {
        renameSync(temporary, target.exe)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if ((code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') || Date.now() > deadline)
          throw new Error(`${target.exe} could not be replaced: ${messageOf(error)}`)
        await sleep(500)
      }
    }
  } finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * Windows, installed app: the setup program installs into `installDir` and makes `mousse-cli.exe` there. An update
 * keeps the setup program of the version switched to, and of the running version for Roll back (downloaded once,
 * checked against its release's SHA256SUMS). The setup program can't replace files the service holds, and a handoff
 * of Mousse's own would run from the folder it replaces, so the handoff is a PowerShell script outside it
 * (`installedHandoffScript`).
 */
export class WinInstalledInstaller extends BaseInstaller {
  protected readonly minFreeBytes = MIN_FREE_BYTES
  readonly switchesAtActivate = false

  constructor(target: Installed, current: string, deps: InstallerDeps = {}) {
    super(target, current, deps)
  }

  get installDir(): string {
    return (this.target as Installed).installDir
  }

  assetName(version: string): string {
    return winSetupAssetName(version, this.target.arch)
  }

  keptSetup(version: string): string {
    return join(this.root, version, this.assetName(version))
  }

  hasVersion(version: string): boolean {
    return existsSync(this.keptSetup(version))
  }

  protected async unpack(file: string): Promise<void> {
    if (!looksLikeProgram(file)) throw new Error('The release file is not a Windows program.')
  }

  protected async validate(directory: string, version: string): Promise<void> {
    const reported = await productVersion(join(directory, this.assetName(version)), (c, a, o) => this.run(c, a, o), this.env)
    // Setup programs carry the version without the build's prerelease part on some builds; the checksum is the check.
    if (reported && !version.startsWith(reported.split('-')[0]!)) throw new Error(`The setup program for ${version} carries version ${reported}.`)
  }

  /** The running version's setup program, for Roll back: downloaded once and checked like any release file. */
  protected async keepCurrent(report: Report, signal?: AbortSignal): Promise<void> {
    if (this.hasVersion(this.current)) return
    const asset = this.assetName(this.current)
    const sha256 = await this.checksum(this.current, asset, signal)
    if (typeof sha256 !== 'string') throw new Error(sha256.ok ? 'no checksum' : sha256.detail)
    const kept = this.keptSetup(this.current)
    const { mkdirSync } = await import('node:fs')
    mkdirSync(dirname(kept), { recursive: true })
    const temporary = `${kept}.part-${randomBytes(4).toString('hex')}`
    report.step?.('downloading')
    await downloadVerified({ url: this.feed.fileUrl(this.current, asset), destination: temporary, sha256, maxBytes: 1024 ** 3, signal })
    renameSync(temporary, kept)
  }
}

/**
 * The handoff of an installed Windows app, as a PowerShell script that runs from `root`: it stops the service cleanly,
 * runs the kept setup program of `to` silently, starts the service the way it ran (its scheduled task, or the same
 * arguments), and waits for it to report ready on `to`. When it does not, the setup program of `from` runs and the
 * service starts again on it. The result goes to `handoff-result.json`, which the service settles when it starts.
 */
export function installedHandoffScript(input: {
  home: string
  root: string
  installDir: string
  from: string
  to: string
  kind: 'update' | 'rollback'
  setupTo: string
  setupFrom: string
  supervisor: Supervisor
  timeoutMs: number
  lockPath: string
  lockHolder: number
}): string {
  const cli = join(input.installDir, 'mousse-cli.exe')
  const app = join(input.installDir, 'Mousse.exe')
  const start =
    input.supervisor.kind === 'task'
      ? `schtasks.exe /Run /TN ${psQuote(input.supervisor.name)} | Out-Null`
      : `Start-Process -FilePath ${psQuote(app)} -ArgumentList ${['--cli', ...(input.supervisor.kind === 'process' ? input.supervisor.args : ['service', 'run'])].map((arg) => psQuote(arg.includes(' ') ? `"${arg}"` : arg)).join(',')} -WindowStyle Hidden`
  return [
    '# mousse: update handoff (installed app)',
    "$ErrorActionPreference = 'Stop'",
    `$env:MOUSSE_HOME = ${psQuote(input.home)}`,
    `$Cli = ${psQuote(cli)}`,
    `$Root = ${psQuote(input.root)}`,
    `$From = ${psQuote(input.from)}; $To = ${psQuote(input.to)}; $Kind = ${psQuote(input.kind)}`,
    `$Lock = ${psQuote(input.lockPath)}; $Me = $PID`,
    `$Log = Join-Path $Root 'handoff.log'`,
    "function Say($m) { Add-Content -LiteralPath $Log -Value ((Get-Date).ToString('o') + ' ' + $m) }",
    // The lock passes from the service that asked to this script in one rename.
    `try { $held = Get-Content -LiteralPath $Lock -Raw | ConvertFrom-Json } catch { $held = $null }`,
    `if ($held -and $held.pid -ne ${input.lockHolder} -and (Get-Process -Id $held.pid -ErrorAction SilentlyContinue)) { Say 'Another update holds the install.'; exit 2 }`,
    `Set-Content -LiteralPath ($Lock + '.' + $Me) -Value (ConvertTo-Json @{ pid = $Me; at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); purpose = 'install' } -Compress) -NoNewline`,
    "Move-Item -LiteralPath ($Lock + '.' + $Me) -Destination $Lock -Force",
    'function Status { try { (& $Cli service status --json 2>$null | Out-String | ConvertFrom-Json) } catch { $null } }',
    'function StopService {',
    '  & $Cli service stop 2>$null | Out-Null',
    '  $deadline = (Get-Date).AddSeconds(90)',
    "  while ((Get-Date) -lt $deadline) { $s = Status; if (-not $s -or -not $s.running) { return }; Start-Sleep -Seconds 1 }",
    "  throw 'The service did not stop.'",
    '}',
    'function Install($setup) {',
    "  $p = Start-Process -FilePath $setup -ArgumentList '--updated','/S' -Wait -PassThru",
    "  if ($p.ExitCode -ne 0) { throw ('The setup program ended with ' + $p.ExitCode + '.') }",
    '}',
    `function StartService { ${start} }`,
    'function WaitFor($v) {',
    `  $deadline = (Get-Date).AddMilliseconds(${Math.max(1000, Math.floor(input.timeoutMs))})`,
    '  while ((Get-Date) -lt $deadline) { $s = Status; if ($s -and $s.ready -and $s.version -eq $v) { return $true }; Start-Sleep -Seconds 2 }',
    '  return $false',
    '}',
    '$result = $null; $reason = $null',
    'try {',
    "  Say ('Installing ' + $To)",
    '  StopService',
    `  Install ${psQuote(input.setupTo)}`,
    '  StartService',
    "  if (WaitFor $To) { $result = 'updated'; Say ('Ready on ' + $To) } else { $reason = 'Mousse ' + $To + ' did not report ready.' }",
    '} catch { $reason = "The update failed: $($_.Exception.Message)" }',
    'if (-not $result) {',
    "  Say ($reason + ' Putting ' + $From + ' back.')",
    '  try {',
    '    StopService',
    `    Install ${psQuote(input.setupFrom)}`,
    '    StartService',
    "    if (-not (WaitFor $From)) { $reason += ' ' + $From + ' did not come back either; check the service log.' }",
    "  } catch { $reason += ' Putting ' + $From + ' back failed too: ' + $_.Exception.Message }",
    "  $result = 'rolled_back'",
    '}',
    "$out = Join-Path $Root 'handoff-result.json'",
    "Set-Content -LiteralPath ($out + '.part') -Value (ConvertTo-Json @{ from = $From; to = $To; kind = $Kind; result = $result; reason = $reason; at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() } -Compress) -NoNewline",
    "Move-Item -LiteralPath ($out + '.part') -Destination $out -Force",
    'try { $held = Get-Content -LiteralPath $Lock -Raw | ConvertFrom-Json; if ($held.pid -eq $Me) { Remove-Item -LiteralPath $Lock -Force } } catch {}',
    ''
  ].join('\r\n')
}
