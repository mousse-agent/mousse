import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  buildFirewallEnv,
  CHECK_FIREWALL_SCRIPT,
  isFirewallTarget
} from '../src/main/ipc/windowsLanFirewall'

const run = promisify(execFile)

describe('windowsLanFirewall', () => {
  it('targets both Mousse.exe and mousse-helper.exe case-insensitively', () => {
    expect(isFirewallTarget('C:\\Program Files\\Mousse\\Mousse.exe')).toBe(true)
    expect(isFirewallTarget('C:\\Program Files\\Mousse\\resources\\net-helper\\mousse-helper.exe')).toBe(true)
    expect(isFirewallTarget('C:\\temp\\MOUSSE-HELPER.EXE')).toBe(true)
    expect(isFirewallTarget('C:\\Windows\\System32\\cmd.exe')).toBe(false)
    expect(isFirewallTarget('C:\\temp\\mousse-spaces.exe')).toBe(false)
  })

  it('passes both app and helper executable paths in the PowerShell environment', () => {
    const app = 'C:\\Users\\a\\AppData\\Local\\Programs\\Mousse\\Mousse.exe'
    const helper = 'C:\\Users\\a\\AppData\\Local\\Programs\\Mousse\\resources\\net-helper\\mousse-helper.exe'
    expect(buildFirewallEnv(app, helper, {})).toEqual({
      MOUSSE_FIREWALL_PROGRAM: app,
      MOUSSE_FIREWALL_HELPER_PROGRAM: helper
    })
    expect(buildFirewallEnv(app, 'C:\\other\\tool.exe', {})).toEqual({
      MOUSSE_FIREWALL_PROGRAM: app
    })
    expect(buildFirewallEnv('C:\\other\\tool.exe', helper, {})).toEqual({
      MOUSSE_FIREWALL_HELPER_PROGRAM: helper
    })
  })

  it('checks helper rules, active profiles (including Public), and UDP without modifying rules', () => {
    expect(CHECK_FIREWALL_SCRIPT).toContain('$env:MOUSSE_FIREWALL_PROGRAM')
    expect(CHECK_FIREWALL_SCRIPT).toContain('$env:MOUSSE_FIREWALL_HELPER_PROGRAM')
    expect(CHECK_FIREWALL_SCRIPT).toContain('Get-NetConnectionProfile')
    expect(CHECK_FIREWALL_SCRIPT).toContain("'Public'")
    expect(CHECK_FIREWALL_SCRIPT).toContain("'UDP'")
    expect(CHECK_FIREWALL_SCRIPT).toContain("'17'")
    expect(CHECK_FIREWALL_SCRIPT).not.toMatch(/New-NetFirewallRule|Set-NetFirewallRule|Remove-NetFirewallRule/i)
  })

  it.skipIf(process.platform !== 'win32')('parses cleanly in Windows PowerShell', async () => {
    const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const { stdout } = await run(
      ps,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$errs = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($env:SCRIPT, [ref]$null, [ref]$errs); $errs.Count'
      ],
      { env: { ...process.env, SCRIPT: CHECK_FIREWALL_SCRIPT }, windowsHide: true, timeout: 8000 }
    )
    expect(stdout.trim()).toBe('0')
  })
})
