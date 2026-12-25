// The page in the repo's Electron. PROBE names the run, SECONDS_ its length.
import { app, BrowserWindow, protocol, net, session, systemPreferences } from 'electron'
import path from 'node:path'; import { pathToFileURL } from 'node:url'
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([{ scheme: 'probe', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
app.whenReady().then(async () => {
  protocol.handle('probe', (request) => net.fetch(pathToFileURL(path.join(import.meta.dirname, 'dist', new URL(request.url).pathname)).href))
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(true)); session.defaultSession.setPermissionCheckHandler(() => true)
  if (process.platform === 'darwin') console.log('LOG macOS microphone access: ' + systemPreferences.getMediaAccessStatus('microphone'))
  const window = new BrowserWindow({ show: process.argv.includes('--shown'), webPreferences: { backgroundThrottling: false } })
  window.webContents.on('console-message', (event) => console.log('LOG ' + event.message))
  await window.loadURL('probe://app/index.html')
  const answer = await window.webContents.executeJavaScript(`window.probe(${JSON.stringify(process.env.PROBE)}, ${Number(process.env.SECONDS_)})`, true).catch((error) => ({ good: false, error: String(error) }))
  console.log('RESULT ' + JSON.stringify(answer))
  app.exit(answer.good ? 0 : 1)
})
