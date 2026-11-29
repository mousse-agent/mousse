import { app, systemPreferences } from 'electron'
import { execFile } from 'node:child_process'
import { join } from 'node:path'

const nativeReasons = [
  'accessibility',
  'wayland',
  'no-target',
  'target-changed',
  'modifiers-held',
  'elevated-window',
  'input-unavailable',
] as const

type KeyReason = typeof nativeReasons[number] | 'helper-missing' | 'unsupported-platform'
export type KeyFailure =
  | { reason: 'accessibility'; openSettings: string }
  | { reason: Exclude<KeyReason, 'accessibility'>; openSettings?: never }

type KeyResult = { status: 'sent'; target: string } | ({ status: 'refused' } & KeyFailure)

const accessibilitySettings = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'

function refused(reason: KeyReason): KeyResult {
  return reason === 'accessibility'
    ? { status: 'refused', reason, openSettings: accessibilitySettings }
    : { status: 'refused', reason }
}

function helperPath(): string {
  const name = process.platform === 'win32' ? 'mousse-input.exe' : 'mousse-input'
  return app.isPackaged
    ? join(process.resourcesPath, 'input-helper', name)
    : join(app.getAppPath(), 'native', 'input-helper', 'target', 'release', name)
}

/** This only posts a chord. The front app decides what to do with it. */
export async function pressKeys(action: { paste: true } | { undo: string }): Promise<KeyResult> {
  switch (process.platform) {
    case 'darwin':
      if (!systemPreferences.isTrustedAccessibilityClient(false)) {
        return refused('accessibility')
      }
      break
    case 'linux':
      if (process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE?.toLowerCase() === 'wayland') {
        return refused('wayland')
      }
      break
    case 'win32':
      break
    default:
      return refused('unsupported-platform')
  }

  return new Promise<KeyResult>((resolve) => {
    const args = 'paste' in action ? ['paste'] : ['undo', action.undo]
    execFile(helperPath(), args, { windowsHide: true, timeout: 2000, maxBuffer: 4096 }, (error, stdout) => {
      if (error) {
        resolve(refused(error.code === 'ENOENT' ? 'helper-missing' : 'input-unavailable'))
        return
      }
      const response = /^(sent|refused) ([a-z\d:-]+)$/.exec(stdout.trim())
      if (response?.[1] === 'sent') {
        resolve({ status: 'sent', target: response[2] })
        return
      }
      const reason = nativeReasons.find((reason) => reason === response?.[2])
      resolve(refused(reason ?? 'input-unavailable'))
    })
  }).catch(() => refused('input-unavailable'))
}
