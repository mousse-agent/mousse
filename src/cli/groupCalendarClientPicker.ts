import { lstat, open } from 'node:fs/promises'
import { extname } from 'node:path'
import { isElectronMainProcess } from './cliLaunch'

// Never accept a file name from a Group, extension, window or command argument.
export async function pickGroupCalendarClient(signal: AbortSignal): Promise<string | undefined> {
  if (!isElectronMainProcess() || signal.aborted) return
  try {
    const { dialog } = await import('electron')
    if (signal.aborted) return
    const result = await dialog.showOpenDialog({
      title: 'Choose a Google Desktop OAuth client used only for Group calendars',
      message: 'Use a separate Google Cloud project for this Group. Do not select your personal extension credentials.',
      buttonLabel: 'Use for this Group',
      filters: [{ name: 'Google Desktop OAuth client', extensions: ['json'] }],
      properties: ['openFile', 'dontAddToRecent', 'noResolveAliases']
    })
    if (signal.aborted || result.canceled || result.filePaths.length !== 1) return
    const path = result.filePaths[0]
    if (extname(path).toLowerCase() !== '.json') return
    const confirm = await dialog.showMessageBox({
      type: 'question', buttons: ['Cancel', 'Use dedicated client'], defaultId: 0, cancelId: 0,
      message: 'Is this Google Cloud project used only for Group calendars?',
      detail: 'Choose a separate project from your personal extensions. Removing this sign-in can revoke other grants for the same Google account and project.'
    })
    if (signal.aborted || confirm.response !== 1) return
    const before = await lstat(path)
    if (!before.isFile() || before.size < 1 || before.size > 65536 || signal.aborted) return
    const file = await open(path, 'r')
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) return
      const bytes = Buffer.alloc(stat.size + 1)
      try {
        const { bytesRead } = await file.read(bytes)
        if (signal.aborted || bytesRead !== stat.size) return
        return bytes.toString('utf8', 0, bytesRead)
      } finally { bytes.fill(0) }
    } finally { await file.close() }
  } catch {
    // Paths and provider file contents must never enter daemon errors.
    return
  }
}
