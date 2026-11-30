import { copyFileSync, existsSync, mkdirSync, openSync, readSync, closeSync, renameSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { BaseInstaller, messageOf, type InstallerDeps, type Report } from './installer'
import { downloadVerified } from './download'
import { fileSha256, readReleaseRecord, writeReleaseRecord, type ReleaseRecord } from './integrity'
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

/** One argument of a Windows command line, as `CommandLineToArgvW` reads it back. */
export function winArg(value: string): string {
  if (value && !/[\s"]/u.test(value)) return value
  let out = '"'
  let slashes = 0
  for (const c of value) {
    if (c === '\\') slashes++
    else if (c === '"') {
      out += `${'\\'.repeat(slashes * 2 + 1)}"`
      slashes = 0
    } else {
      out += `${'\\'.repeat(slashes)}${c}`
      slashes = 0
    }
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`
}

/**
 * The product version a Windows program carries (`ProductVersion`, which release builds set to the full version),
 * read from its resources; nothing of it runs. The portable CLI can't be asked: its launcher returns at once and
 * prints nothing.
 */
export async function productVersion(
  file: string,
  run: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<string>,
  env: NodeJS.ProcessEnv
): Promise<string> {
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item -LiteralPath ${psQuote(file)}).VersionInfo.ProductVersion`], {
    env,
    timeoutMs: TOOL_TIMEOUT_MS
  })
  return out.trim().split(/\r?\n/u)[0]!.trim()
}

/** Checks that a kept file is still the release file its record names. */
async function checkFile(file: string, record: ReleaseRecord): Promise<void> {
  if (!existsSync(file)) throw new Error(`${file} is missing.`)
  if ((await fileSha256(file)) !== record.sha256) throw new Error(`${file} changed since it was checked against its release.`)
}

/**
 * Windows, portable CLI: `exe` is the portable program the service runs from (`PORTABLE_EXECUTABLE_FILE`). Its
 * launcher holds the file while the service (or any command started from it) runs, so the swap happens from outside:
 * the handoff, running from the copy kept in `root`, waits for the callers to end and replaces `exe` with the kept copy
 * of the version switched to in one rename. Its path stays, so the scheduled task and the firewall rule for it stay
 * too. Every kept copy is the release file itself, checked against its release's SHA256SUMS before it is kept and
 * again before it is used.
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

  protected async checkKept(directory: string, record: ReleaseRecord): Promise<void> {
    await checkFile(join(directory, basename(this.exe)), record)
  }

  protected async validate(directory: string, version: string): Promise<void> {
    const reported = await productVersion(join(directory, basename(this.exe)), (c, a, o) => this.run(c, a, o), this.env)
    if (reported !== version) throw new Error(`The release file for ${version} carries version ${reported || 'none'}.`)
  }

  /**
   * The running version, kept for Roll back and for the handoff to run from: a copy of the running program when it
   * is byte for byte the release file (its SHA-256 is the one its release lists), else that release file downloaded.
   */
  protected async keepCurrent(report: Report, signal?: AbortSignal): Promise<void> {
    if (this.hasVersion(this.current)) {
      try {
        await this.verifyKept(this.current)
        return
      } catch {
        rmSync(join(this.root, this.current), { recursive: true, force: true })
      }
    }
    const asset = this.assetName(this.current)
    const sha256 = await this.checksum(this.current, asset, signal)
    if (typeof sha256 !== 'string') throw new Error(sha256.ok ? 'no checksum' : sha256.detail)
    const kept = this.keptExe(this.current)
    mkdirSync(dirname(kept), { recursive: true })
    const temporary = `${kept}.part-${randomBytes(4).toString('hex')}`
    try {
      copyFileSync(this.exe, temporary)
      if ((await fileSha256(temporary)) !== sha256) {
        rmSync(temporary, { force: true })
        report.step?.('downloading')
        await downloadVerified({ url: this.feed.fileUrl(this.current, asset), destination: temporary, sha256, maxBytes: 1024 ** 3, signal })
      }
      renameSync(temporary, kept)
    } finally {
      rmSync(temporary, { force: true })
    }
    writeReleaseRecord(dirname(kept), { version: this.current, asset, sha256 })
  }
}

/**
 * Replaces the portable program with the kept `version`, once its launcher let go of it: the kept copy is checked
 * against its record, copied beside the program and renamed over it (retried while the file is still held).
 */
export async function swapPortable(target: Portable, version: string, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  const kept = join(target.root, version, basename(target.exe))
  const record = readReleaseRecord(join(target.root, version))
  if (!record || record.version !== version) throw new Error(`Mousse ${version} in ${target.root} has no record of the release it came from.`)
  await checkFile(kept, record)
  const temporary = `${target.exe}.new-${randomBytes(4).toString('hex')}`
  copyFileSync(kept, temporary)
  const deadline = Date.now() + UNLOCK_WAIT_MS
  try {
    if ((await fileSha256(temporary)) !== record.sha256) throw new Error(`The copy of ${kept} does not match its release.`)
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
 * Windows, installed app (per user, by its setup program, in `installDir`). The setup program has no atomic
 * activation: it removes the installed files and then writes the new ones, so there is a gap where neither version
 * is whole. An update therefore keeps the setup program of the version switched to and of the running version (each
 * checked against its release's SHA256SUMS, and again by its SHA-256 right before it runs), and the switch runs in a
 * PowerShell handoff outside the install (`installedHandoffScript`) that recovers from that gap on its own: armed to
 * run again at the next sign-in before it touches the install, it puts the previous version back with its kept setup
 * program whenever the new one is not confirmed, even with no Mousse program left in the folder.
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

  protected async checkKept(directory: string, record: ReleaseRecord): Promise<void> {
    await checkFile(join(directory, record.asset), record)
  }

  protected async validate(directory: string, version: string): Promise<void> {
    const reported = await productVersion(join(directory, this.assetName(version)), (c, a, o) => this.run(c, a, o), this.env)
    // Setup programs carry the version without the build's prerelease part on some builds; the checksum is the check.
    if (reported && !version.startsWith(reported.split('-')[0]!)) throw new Error(`The setup program for ${version} carries version ${reported}.`)
  }

  /** The SHA-256 of a kept setup program, as its record has it (the handoff checks it again right before it runs). */
  setupSha256(version: string): string {
    const record = readReleaseRecord(join(this.root, version))
    if (!record || record.version !== version) throw new Error(`The setup program of ${version} has no record of its release.`)
    return record.sha256
  }

  /** The running version's setup program, for Roll back: downloaded once and checked like any release file. */
  protected async keepCurrent(report: Report, signal?: AbortSignal): Promise<void> {
    if (this.hasVersion(this.current)) {
      try {
        await this.verifyKept(this.current)
        return
      } catch {
        rmSync(join(this.root, this.current), { recursive: true, force: true })
      }
    }
    const asset = this.assetName(this.current)
    const sha256 = await this.checksum(this.current, asset, signal)
    if (typeof sha256 !== 'string') throw new Error(sha256.ok ? 'no checksum' : sha256.detail)
    const kept = this.keptSetup(this.current)
    mkdirSync(dirname(kept), { recursive: true })
    const temporary = `${kept}.part-${randomBytes(4).toString('hex')}`
    report.step?.('downloading')
    try {
      await downloadVerified({ url: this.feed.fileUrl(this.current, asset), destination: temporary, sha256, maxBytes: 1024 ** 3, signal })
      renameSync(temporary, kept)
    } finally {
      rmSync(temporary, { force: true })
    }
    writeReleaseRecord(dirname(kept), { version: this.current, asset, sha256 })
  }
}

/** The fixed names of the installed app's handoff in `root`: one switch at a time, so one of each. */
export const INSTALLED_HANDOFF = {
  script: 'handoff.ps1',
  state: 'handoff-state.json',
  result: 'handoff-result.json',
  log: 'handoff.log',
  /** HKCU RunOnce value: `!` keeps it until the command ends, so a restart in the middle runs it again. */
  runOnce: '!MousseUpdateRecovery'
} as const

/**
 * The handoff of an installed Windows app, as a PowerShell script in `root`, outside the install. Before it touches
 * the install it records where it is (`handoff-state.json`) and arms itself to run again at the next sign-in (HKCU
 * RunOnce), so a restart in the middle is recovered without Mousse. Then it:
 *
 * 1. waits for the commands that started it to end (they hold the folder's programs), takes the install lock over;
 * 2. stops the service cleanly with the installed CLI when there is one, then ends whatever still runs from the
 *    install folder (nothing else is there);
 * 3. checks the kept setup program of `to` by its SHA-256 and runs it silently into exactly `installDir`
 *    (`--updated /S /D=<installDir>`, `/D` raw and last as NSIS requires), and accepts the install only when the
 *    folder's `Mousse.exe` carries version `to` (its FileVersion, `<version>.<build>`) and `mousse-cli.exe`, which
 *    the setup program makes from it, is there;
 * 4. starts the service the way it ran (its scheduled task, or `Mousse.exe --cli` with the same arguments) and waits
 *    for it to report ready on `to`.
 *
 * Anything else puts `from` back the same way with its kept setup program, and the result with the reason goes to
 * `handoff-result.json`, which the service settles when it starts. Run again after an interruption (`-Recover`), it
 * finishes a confirmed `to`, else puts `from` back; a failed put-back stays armed for the next sign-in.
 */
export function installedHandoffScript(input: {
  home: string
  root: string
  installDir: string
  from: string
  to: string
  kind: 'update' | 'rollback'
  setupTo: string
  setupToSha256: string
  setupFrom: string
  setupFromSha256: string
  supervisor: Supervisor
  timeoutMs: number
  lockPath: string
  lockHolder: number
  waitPids?: readonly number[]
  env?: Record<string, string>
  /** The scheduled task that started this script, removed once it ends. */
  launchTask?: string
}): string {
  const app = join(input.installDir, 'Mousse.exe')
  const startArgs = ['--cli', ...(input.supervisor.kind === 'process' ? input.supervisor.args : ['service', 'run'])].map(winArg).join(' ')
  const startKind = input.supervisor.kind === 'task' ? 'task' : input.supervisor.kind === 'none' ? 'none' : 'process'
  const names = INSTALLED_HANDOFF
  const lines = [
    '# mousse: update handoff (installed app)',
    'param([switch]$Recover)',
    "$ErrorActionPreference = 'Stop'",
    ...Object.entries(input.env ?? {}).map(([key, value]) => `$env:${key} = ${psQuote(value)}`),
    `$env:MOUSSE_HOME = ${psQuote(input.home)}`,
    `$InstallDir = ${psQuote(input.installDir)}`,
    `$App = ${psQuote(app)}; $Cli = Join-Path $InstallDir 'mousse-cli.exe'`,
    `$Root = ${psQuote(input.root)}`,
    `$From = ${psQuote(input.from)}; $To = ${psQuote(input.to)}; $Kind = ${psQuote(input.kind)}`,
    `$SetupTo = ${psQuote(input.setupTo)}; $SetupToSha = ${psQuote(input.setupToSha256)}`,
    `$SetupFrom = ${psQuote(input.setupFrom)}; $SetupFromSha = ${psQuote(input.setupFromSha256)}`,
    `$StartKind = ${psQuote(startKind)}; $TaskName = ${psQuote(input.supervisor.kind === 'task' ? input.supervisor.name : '')}; $StartArgs = ${psQuote(startArgs)}`,
    `$TimeoutMs = ${Math.max(1000, Math.floor(input.timeoutMs))}`,
    `$Lock = ${psQuote(input.lockPath)}; $LockHolder = ${input.lockHolder}; $Me = $PID`,
    `$WaitPids = @(${(input.waitPids ?? []).filter((pid) => Number.isSafeInteger(pid) && pid > 0).join(',')})`,
    `$LaunchTask = ${psQuote(input.launchTask ?? '')}`,
    `$State = Join-Path $Root ${psQuote(names.state)}; $Result = Join-Path $Root ${psQuote(names.result)}; $Log = Join-Path $Root ${psQuote(names.log)}`,
    "$RunOnce = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce'",
    `$RunOnceName = ${psQuote(names.runOnce)}`,
    "function Say($m) { try { Add-Content -LiteralPath $Log -Value ((Get-Date).ToString('o') + ' ' + $m) } catch {} }",
    'function WriteJson($path, $value) {',
    "  $part = $path + '.part'",
    '  Set-Content -LiteralPath $part -Value (ConvertTo-Json $value -Compress) -NoNewline',
    '  Move-Item -LiteralPath $part -Destination $path -Force',
    '}',
    "function SetPhase($p) { WriteJson $State @{ from = $From; to = $To; kind = $Kind; phase = $p; at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() } }",
    "function Phase { try { (Get-Content -LiteralPath $State -Raw | ConvertFrom-Json).phase } catch { '' } }",
    'function Arm {',
    "  $cmd = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $PSCommandPath + '\" -Recover'",
    '  New-Item -Path $RunOnce -Force | Out-Null',
    '  Set-ItemProperty -Path $RunOnce -Name $RunOnceName -Value $cmd',
    '}',
    'function Disarm { Remove-ItemProperty -Path $RunOnce -Name $RunOnceName -ErrorAction SilentlyContinue }',
    'function TakeLock {',
    '  try { $held = Get-Content -LiteralPath $Lock -Raw | ConvertFrom-Json } catch { $held = $null }',
    '  if ($held -and $held.pid -ne $LockHolder -and $held.pid -ne $Me -and (Get-Process -Id $held.pid -ErrorAction SilentlyContinue)) { return $false }',
    "  $part = $Lock + '.' + $Me",
    "  Set-Content -LiteralPath $part -Value (ConvertTo-Json @{ pid = $Me; at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); purpose = 'install' } -Compress) -NoNewline",
    '  Move-Item -LiteralPath $part -Destination $Lock -Force',
    '  return $true',
    '}',
    'function ReleaseLock { try { $held = Get-Content -LiteralPath $Lock -Raw | ConvertFrom-Json; if ($held.pid -eq $Me) { Remove-Item -LiteralPath $Lock -Force } } catch {} }',
    'function Status { if (-not (Test-Path -LiteralPath $Cli)) { return $null }; try { (& $Cli service status --json 2>$null | Out-String | ConvertFrom-Json) } catch { $null } }',
    'function FromInstall { Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($InstallDir + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) } }',
    'function StopAll {',
    '  if (Test-Path -LiteralPath $Cli) {',
    '    try { & $Cli service stop 2>$null | Out-Null } catch {}',
    '    $deadline = (Get-Date).AddSeconds(90)',
    '    while ((Get-Date) -lt $deadline) { $s = Status; if (-not $s -or -not $s.running) { break }; Start-Sleep -Seconds 1 }',
    '  }',
    // Whatever still runs from the folder (no CLI left to ask, or a service that did not stop) holds its files.
    '  FromInstall | Stop-Process -Force -ErrorAction SilentlyContinue',
    '  $deadline = (Get-Date).AddSeconds(30)',
    '  while ((FromInstall) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }',
    "  if (FromInstall) { throw ('Programs in ' + $InstallDir + ' did not end.') }",
    '}',
    'function Install($setup, $sha, $version) {',
    "  if (-not (Test-Path -LiteralPath $setup)) { throw ('The setup program of ' + $version + ' is missing.') }",
    "  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $setup).Hash -ne $sha.ToUpperInvariant()) { throw ('The setup program of ' + $version + ' changed since it was checked.') }",
    // NSIS reads /D= raw: last, never quoted, spaces and all.
    "  $p = Start-Process -FilePath $setup -ArgumentList ('--updated /S /D=' + $InstallDir) -Wait -PassThru",
    "  if ($p.ExitCode -ne 0) { throw ('The setup program of ' + $version + ' ended with ' + $p.ExitCode + '.') }",
    '  Confirm $version',
    '}',
    // Mousse.exe carries the full version in FileVersion (`<version>.<build>`); its ProductVersion is numbers only.
    'function Installed { try { (Get-Item -LiteralPath $App).VersionInfo.FileVersion } catch { $null } }',
    'function Confirm($version) {',
    '  $v = Installed',
    "  if (-not $v -or ($v -ne $version -and -not $v.StartsWith($version + '.'))) { throw ('The folder holds ' + $(if ($v) { 'version ' + $v } else { 'no Mousse.exe' }) + ', not ' + $version + '.') }",
    "  if (-not (Test-Path -LiteralPath $Cli)) { throw ('mousse-cli.exe is missing from ' + $InstallDir + '.') }",
    '}',
    'function StartService {',
    "  if ($StartKind -eq 'task') { schtasks.exe /Run /TN $TaskName | Out-Null; if ($LASTEXITCODE -ne 0) { throw ('schtasks /Run ' + $TaskName + ' failed.') } }",
    "  elseif ($StartKind -eq 'process') { Start-Process -FilePath $App -ArgumentList $StartArgs -WindowStyle Hidden | Out-Null }",
    '}',
    'function WaitFor($v) {',
    "  if ($StartKind -eq 'none') { return $true }",
    '  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)',
    '  while ((Get-Date) -lt $deadline) { $s = Status; if ($s -and $s.ready -and $s.version -eq $v) { return $true }; Start-Sleep -Seconds 2 }',
    '  return $false',
    '}',
    'function Finish($result, $reason) {',
    "  WriteJson $Result @{ from = $From; to = $To; kind = $Kind; result = $result; reason = $reason; at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }",
    '  Remove-Item -LiteralPath $State -Force -ErrorAction SilentlyContinue',
    '  Disarm',
    '  ReleaseLock',
    "  if ($LaunchTask) { schtasks.exe /Delete /TN $LaunchTask /F 2>$null | Out-Null }",
    '  Say ($result + $(if ($reason) { ": " + $reason } else { "" }))',
    '}',
    '',
    '$reason = $null',
    'if (-not (TakeLock)) { Say "Another update holds the install."; exit 2 }',
    'if (-not $Recover) {',
    '  foreach ($w in $WaitPids) { Wait-Process -Id $w -Timeout 60 -ErrorAction SilentlyContinue }',
    '  Arm',
    "  SetPhase 'stopping'",
    "  Say ('Installing ' + $To)",
    '  try {',
    '    StopAll',
    "    SetPhase 'installing'",
    '    Install $SetupTo $SetupToSha $To',
    "    SetPhase 'starting'",
    '    StartService',
    "    if (WaitFor $To) { Finish 'updated' $null; exit 0 }",
    "    $reason = 'Mousse ' + $To + ' did not report ready within ' + [int]($TimeoutMs / 1000) + ' s.'",
    '  } catch { $reason = "The update failed: $($_.Exception.Message)" }',
    '} else {',
    '  $phase = Phase',
    '  if (-not $phase) { Disarm; ReleaseLock; exit 0 }',
    "  Say ('Resuming after an interruption (' + $phase + ')')",
    "  if ($phase -ne 'reverting') {",
    '    try {',
    '      Confirm $To',
    "      SetPhase 'starting'",
    '      if (-not (Status) -or -not (Status).running) { StartService }',
    "      if (WaitFor $To) { Finish 'updated' $null; exit 0 }",
    '    } catch {}',
    '  }',
    "  $reason = 'The update was interrupted before Mousse ' + $To + ' was confirmed (the computer restarted, or the handoff ended).'",
    '}',
    "Say ($reason + ' Putting ' + $From + ' back.')",
    // Stopped before the setup program ran: the folder is still the previous version, which only needs starting.
    "$untouched = (Phase) -eq 'stopping'",
    "SetPhase 'reverting'",
    'try {',
    '  StopAll',
    '  $whole = $false',
    '  if ($untouched) { try { Confirm $From; $whole = $true } catch {} }',
    '  if (-not $whole) { Install $SetupFrom $SetupFromSha $From }',
    '  StartService',
    "  if (-not (WaitFor $From)) { $reason += ' ' + $From + ' did not come back either; check the service log.' }",
    "  Finish 'rolled_back' $reason",
    '  exit 1',
    '} catch {',
    // Still armed: the next sign-in tries the put-back again.
    "  $reason += ' Putting ' + $From + ' back failed too: ' + $_.Exception.Message",
    "  WriteJson $Result @{ from = $From; to = $To; kind = $Kind; result = 'failed'; reason = $reason; at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }",
    '  ReleaseLock',
    '  Say $reason',
    '  exit 3',
    '}',
    ''
  ]
  return lines.join('\r\n')
}
