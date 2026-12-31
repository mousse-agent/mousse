import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { dialog, systemPreferences, type BrowserWindow } from 'electron'
import type { ReviewedServer } from '../../shared/groups'

const run = promisify(execFile)

// Desktop Windows Hello must be parented to the requesting HWND. The two interface IDs are from
// UserConsentVerifierInterop.h and windows.security.credentials.ui.h (IAsyncOperation<UserConsentVerificationResult>).
// Only the native window handle crosses this boundary. Never include the question or user-supplied text.
const hello = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$verifier = [Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]
$availability = [Windows.Security.Credentials.UI.UserConsentVerifierAvailability,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]
$result = [Windows.Security.Credentials.UI.UserConsentVerificationResult,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
} | Select-Object -First 1
$state = $asTask.MakeGenericMethod($availability).Invoke($null, @($verifier::CheckAvailabilityAsync())).GetAwaiter().GetResult()
if ($state -in 'DeviceNotPresent','NotConfiguredForUser') { 'absent'; return }
if ($state -ne 'Available') { 'denied'; return }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("39E050C3-4E74-441A-8DC0-B81104DF949C"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
interface IConsent {
  [return: MarshalAs(UnmanagedType.IInspectable)]
  object Request(IntPtr window, [MarshalAs(UnmanagedType.HString)] string message, ref Guid iid);
}
public static class Consent {
  public static object Request(object factory, long window) {
    var iid = new Guid("fd596ffd-2318-558f-9dbe-d21df43764a5");
    return ((IConsent)factory).Request(new IntPtr(window), "Confirm this Group change in Mousse", ref iid);
  }
}
'@
$factory = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeMarshal]::GetActivationFactory($verifier)
$op = [Consent]::Request($factory, [long]$env:MOUSSE_CONSENT_HWND)
$asTask.MakeGenericMethod($result).Invoke($null, @($op)).GetAwaiter().GetResult().ToString()
`

const pending = new WeakSet<BrowserWindow>()

const FOCUS_MS = 2000
/**
 * The system's own prompt can give focus back a moment after it closed. Waits for that, and for no longer: a window that
 * stays behind confirms nothing.
 */
function inFront(window: BrowserWindow): Promise<boolean> | boolean {
  if (window.isDestroyed()) return false
  if (window.isFocused()) return true
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      window.off('focus', done)
      window.off('closed', done)
      resolve(!window.isDestroyed() && window.isFocused())
    }
    const timer = setTimeout(done, FOCUS_MS)
    window.on('focus', done)
    window.on('closed', done)
  })
}

/** Never retry a refused, failed or timed-out OS check with a weaker prompt. */
export async function confirmGroupChange(window: BrowserWindow, server?: ReviewedServer): Promise<boolean> {
  if (pending.has(window)) return false
  pending.add(window)
  try {
    if (server) {
      if (window.isDestroyed() || !window.isFocused() || !(server.expires > Date.now()) ||
          (server.network !== 'private' && server.network !== 'public')) return false
      const network = server.network === 'private'
        ? 'This server is on a private network. Trusting it lets Mousse connect to it there.'
        : 'This server is on the public internet.'
      const answer = await dialog.showMessageBox(window, {
        type: 'question', message: `Trust ${server.host} for Groups?`,
        detail: `${network}\n\nCheck this fingerprint with the server operator before continuing.\n\n${server.fingerprint}`,
        buttons: ['Cancel', 'Trust server'], cancelId: 0, defaultId: 0, noLink: true
      })
      if (answer.response !== 1 || !(await inFront(window)) || server.expires <= Date.now()) return false
    }
    if (process.platform === 'darwin' && systemPreferences.canPromptTouchID()) {
      await systemPreferences.promptTouchID('confirm this Group change in Mousse')
      return await inFront(window)
    }
    if (process.platform === 'win32') {
      const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', hello], {
        env: { ...process.env, MOUSSE_CONSENT_HWND: window.getNativeWindowHandle().readBigUInt64LE().toString() },
        windowsHide: true, timeout: 60_000, maxBuffer: 4096
      })
      if (stdout.trim() !== 'absent') return stdout.trim() === 'Verified' && await inFront(window)
    }
    if (window.isDestroyed() || !window.isFocused()) return false
    if (server) return true
    const answer = await dialog.showMessageBox(window, {
      type: 'question', message: 'Confirm this Group change in Mousse?',
      buttons: ['Cancel', 'Confirm'], cancelId: 0, defaultId: 0, noLink: true
    })
    return answer.response === 1 && await inFront(window)
  } catch {
    return false
  } finally {
    pending.delete(window)
  }
}
