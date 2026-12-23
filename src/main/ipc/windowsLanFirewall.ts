import { execFile } from 'node:child_process'
import { join, win32 } from 'node:path'
import { promisify } from 'node:util'
import type { LanFirewallStatus } from '../../shared/netEngine/lanFirewall'

const run = promisify(execFile)
const system32 = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')

const FIREWALL_TARGETS = new Set(['mousse.exe', 'mousse-helper.exe'])

export function isFirewallTarget(executable: string | undefined): executable is string {
  return !!executable && FIREWALL_TARGETS.has(win32.basename(executable).toLowerCase())
}

export function buildFirewallEnv(
  executable: string,
  helperExecutable?: string,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  if (isFirewallTarget(executable)) env.MOUSSE_FIREWALL_PROGRAM = executable
  else delete env.MOUSSE_FIREWALL_PROGRAM
  if (isFirewallTarget(helperExecutable)) env.MOUSSE_FIREWALL_HELPER_PROGRAM = helperExecutable
  else delete env.MOUSSE_FIREWALL_HELPER_PROGRAM
  return env
}

// Ask only about unconditional inbound blocks for Mousse or mousse-helper.exe on Private
// or any currently active network profile (including Public). Other rules, default policy,
// and connection timeouts do not prove an explicit block.
export const CHECK_FIREWALL_SCRIPT = `
$ErrorActionPreference = 'Stop'
$targets = @($env:MOUSSE_FIREWALL_PROGRAM, $env:MOUSSE_FIREWALL_HELPER_PROGRAM) | Where-Object { $_ }
if ($targets.Count -eq 0) { 'unknown'; return }

$profileNames = @('Private')
try {
  foreach ($conn in @(Get-NetConnectionProfile -ErrorAction Stop)) {
    $cat = [string]$conn.NetworkCategory
    $mapped = if ($cat -eq 'DomainAuthenticated') { 'Domain' } else { $cat }
    if ($mapped -in @('Private', 'Public', 'Domain') -and $profileNames -notcontains $mapped) {
      $profileNames += $mapped
    }
  }
} catch {
  # If active categories cannot be read, still check Private.
}

$activeProfiles = @{}
foreach ($name in $profileNames) {
  $p = Get-NetFirewallProfile -Name $name -PolicyStore ActiveStore -ErrorAction SilentlyContinue
  if ($p -and $p.Enabled -eq 'True') { $activeProfiles[$name] = $p }
}
if ($activeProfiles.Count -eq 0) { 'clear'; return }

$rules = Get-NetFirewallApplicationFilter -PolicyStore ActiveStore |
  Where-Object { $targets -contains $_.Program } |
  Get-NetFirewallRule
$localBlock = $false
foreach ($rule in $rules) {
  if ($rule.Enabled -ne 'True' -or $rule.Direction -ne 'Inbound' -or $rule.Action -ne 'Block') { continue }
  $matchedProfiles = if ($rule.Profile -eq 'Any') {
    @($activeProfiles.Keys)
  } else {
    @(([string]$rule.Profile -split ',\\s*') | Where-Object { $activeProfiles.ContainsKey($_) })
  }
  if ($matchedProfiles.Count -eq 0) { continue }
  $port = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule
  if ($port.Protocol -notin @('TCP', '6', 'UDP', '17', 'Any') -or $port.LocalPort -ne 'Any' -or $port.RemotePort -ne 'Any') { continue }
  $address = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $rule
  if ($address.LocalAddress -ne 'Any' -or $address.RemoteAddress -ne 'Any') { continue }
  $interface = Get-NetFirewallInterfaceFilter -AssociatedNetFirewallRule $rule
  $interfaceType = Get-NetFirewallInterfaceTypeFilter -AssociatedNetFirewallRule $rule
  if ($interface.InterfaceAlias -ne 'Any' -or $interfaceType.InterfaceType -ne 'Any') { continue }
  $service = Get-NetFirewallServiceFilter -AssociatedNetFirewallRule $rule
  if ($service.Service -ne 'Any') { continue }
  $security = Get-NetFirewallSecurityFilter -AssociatedNetFirewallRule $rule
  if ($security.LocalUser -ne 'Any' -or $security.RemoteUser -ne 'Any' -or $security.RemoteMachine -ne 'Any') { continue }
  if ($rule.PolicyStoreSourceType -ne 'Local' -or $rule.PolicyStoreSource -ne 'PersistentStore') {
    'managed'; return
  }
  foreach ($mp in $matchedProfiles) {
    if ($activeProfiles[$mp].AllowLocalFirewallRules -ne 'False') { $localBlock = $true }
  }
}

if (!$localBlock) { 'clear'; return }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.Groups.Value -contains 'S-1-5-32-544') { 'blocked' } else { 'needs-admin' }
`

async function readWindowsLanFirewall(executable: string, helperExecutable?: string): Promise<LanFirewallStatus> {
  if (process.platform !== 'win32' || (!isFirewallTarget(executable) && !isFirewallTarget(helperExecutable))) {
    return 'unknown'
  }
  try {
    const powershell = join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', CHECK_FIREWALL_SCRIPT], {
      env: buildFirewallEnv(executable, helperExecutable),
      windowsHide: true,
      maxBuffer: 4096,
      timeout: 8000
    })
    const status = stdout.trim()
    if (status === 'clear' || status === 'blocked' || status === 'needs-admin' || status === 'managed') return status
  } catch {
    // An unreadable policy is not proof of a block.
  }
  return 'unknown'
}

/** Windows owns the permission prompt and any policy change. */
async function openWindowsLanFirewallSettings(): Promise<boolean> {
  if (process.platform !== 'win32') return false
  try {
    await run(join(system32(), 'control.exe'), ['/name', 'Microsoft.WindowsFirewall', '/page', 'pageConfigureApps'], {
      windowsHide: true,
      timeout: 8000
    })
    return true
  } catch {
    return false
  }
}

/** All desktop windows share one system query and one settings launch at a time. */
export function createWindowsLanFirewall(executable: string, helperExecutable?: string) {
  let checking: Promise<LanFirewallStatus> | undefined
  let opening: Promise<boolean> | undefined
  return {
    status: () => checking ??= readWindowsLanFirewall(executable, helperExecutable).finally(() => { checking = undefined }),
    openSettings: () => opening ??= openWindowsLanFirewallSettings().finally(() => { opening = undefined })
  }
}
