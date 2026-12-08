import { execFile } from 'node:child_process'
import { join, win32 } from 'node:path'
import { promisify } from 'node:util'
import type { LanFirewallStatus } from '../../shared/netEngine/lanFirewall'

const run = promisify(execFile)
const system32 = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')

// Ask only about unconditional inbound blocks for this executable on Private. Other rules,
// default policy and connection timeouts do not prove this app has an explicit block.
const checkFirewall = `
$ErrorActionPreference = 'Stop'
$private = Get-NetFirewallProfile -Name Private -PolicyStore ActiveStore
if ($private.Enabled -ne 'True') { 'clear'; return }

$rules = Get-NetFirewallApplicationFilter -PolicyStore ActiveStore |
  Where-Object Program -EQ $env:MOUSSE_FIREWALL_PROGRAM |
  Get-NetFirewallRule
$localBlock = $false
foreach ($rule in $rules) {
  if ($rule.Enabled -ne 'True' -or $rule.Direction -ne 'Inbound' -or $rule.Action -ne 'Block') { continue }
  if ($rule.Profile -ne 'Any' -and ([string]$rule.Profile -split ',\\s*') -notcontains 'Private') { continue }
  $port = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule
  if ($port.Protocol -notin @('TCP', '6', 'Any') -or $port.LocalPort -ne 'Any' -or $port.RemotePort -ne 'Any') { continue }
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
  if ($private.AllowLocalFirewallRules -ne 'False') { $localBlock = $true }
}

if (!$localBlock) { 'clear'; return }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.Groups.Value -contains 'S-1-5-32-544') { 'blocked' } else { 'needs-admin' }
`

async function readWindowsLanFirewall(executable: string): Promise<LanFirewallStatus> {
  if (process.platform !== 'win32' || win32.basename(executable).toLowerCase() !== 'mousse.exe') return 'unknown'
  try {
    const powershell = join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', checkFirewall], {
      env: { ...process.env, MOUSSE_FIREWALL_PROGRAM: executable },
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
export function createWindowsLanFirewall(executable: string) {
  let checking: Promise<LanFirewallStatus> | undefined
  let opening: Promise<boolean> | undefined
  return {
    status: () => checking ??= readWindowsLanFirewall(executable).finally(() => { checking = undefined }),
    openSettings: () => opening ??= openWindowsLanFirewallSettings().finally(() => { opening = undefined })
  }
}
