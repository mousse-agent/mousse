// The entry Electron starts for the bench: the built app (`out/main/index.js`), unchanged, on a computer with no
// display. Its background service starts through this same entry, as the app's own would.
import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'
import { isIP } from 'node:net'
import { app, dialog, safeStorage, Tray, webContents } from 'electron'

// A headless run has no notification area and no place for a native dialog: Electron would end when GTK draws one.
Tray.prototype.setToolTip = () => {
  throw new Error('no notification area in this run')
}
for (const name of ['showErrorBox', 'showMessageBox', 'showMessageBoxSync'])
  dialog[name] = (...args) => {
    console.error('native dialog:', name, JSON.stringify(args.filter((arg) => typeof arg === 'string' || arg?.message)))
    return name === 'showMessageBox' ? Promise.resolve({ response: 0, checkboxChecked: false }) : 0
  }
// The app keeps its networking keys through the system's keyring. This is Electron's own way to do without one: these
// made-up keys then lie in the run's folder.
if (process.env.MOUSSE_NET_HELPER && process.env.GROUPS_BENCH_NO_KEYRING) safeStorage.setUsePlainTextEncryption(true)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-gpu')
app.commandLine.appendSwitch('force-prefers-reduced-motion')
// A run needs nothing beyond this computer, so no name of the internet leads anywhere: not for Chromium, which asks its
// maker's servers for this and that, and not for the app and its service, which look for new versions of agents. This is
// about names alone: it stops no connection to a bare address, and no other program.
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1')
const here = (host) => !host || host === 'localhost' || isIP(host) !== 0
const nowhere = (host) => Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: host })
const { lookup } = dns
const { lookup: promised } = dns.promises
dns.lookup = (host, ...rest) => (here(host) ? lookup(host, ...rest) : process.nextTick(rest.at(-1), nowhere(host)))
dns.promises.lookup = async (host, ...rest) => {
  if (!here(host)) throw nowhere(host)
  return promised(host, ...rest)
}
syncBuiltinESMExports()

// The bench uses the window through DevTools commands. They come over the pipe that only the parent process has, so no
// port is opened that anybody else on this computer could use.
if (process.send)
  process.on('message', async ({ id, method, params }) => {
    const reply = (answer) => process.connected && process.send({ id, ...answer })
    try {
      const page = webContents.getAllWebContents().find((one) => one.getType() === 'window' && one.getURL().endsWith('/renderer/index.html'))
      if (!page) throw new Error('the window is not open yet')
      if (!page.debugger.isAttached()) page.debugger.attach('1.3')
      reply({ result: await page.debugger.sendCommand(method, params) })
    } catch (error) {
      reply({ error: error.message })
    }
  })

await import('../../out/main/index.js')
