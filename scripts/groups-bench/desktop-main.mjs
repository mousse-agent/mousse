// The entry Electron starts for the bench: the built app (`out/main/index.js`), unchanged, on a computer with no
// display. Its background service starts through this same entry, as the app's own would.
import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'
import { isIP } from 'node:net'
import { app, BrowserWindow, dialog, safeStorage, shell, Tray, webContents } from 'electron'
import { consentStandIn } from './consent.mjs'

// A headless run has no notification area and no place for a native dialog: Electron would end when GTK draws one.
Tray.prototype.setToolTip = () => {
  throw new Error('no notification area in this run')
}
// The system's beep goes to the display. Without one GTK has nowhere to send it and ends the whole app, as when a bot's
// first message comes and there are no system notifications either.
shell.beep = () => console.error('system beep')
// Every dialog is answered here (consent.mjs): Cancel, the first button, unless a step armed one Confirm of the Group
// confirmation. That is SIMULATED, and logged so; the app asks as always and has no bypass.
const standIn = consentStandIn()
for (const name of ['showErrorBox', 'showMessageBox', 'showMessageBoxSync'])
  dialog[name] = (...args) => {
    const { response } = standIn.answer(name, args)
    return name === 'showMessageBox' ? Promise.resolve({ response, checkboxChecked: false }) : response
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
// Throwaway probe: every native call is told before it is made, so the last line names the one that ends the app.
const trace = (name) => (...args) => console.error('TRACE ' + name + ' ' + args.map((x) => { try { return JSON.stringify(x) } catch { return typeof x } }).join(' ').slice(0, 200))
const { Notification, Menu, nativeImage, shell, powerMonitor, screen } = await import('electron')
for (const [what, on, names] of [['app', app, ['setBadgeCount', 'focus', 'show']], ['Notification', Notification, ['isSupported']], ['Notification#', Notification.prototype, ['show', 'close']], ['Window#', BrowserWindow.prototype, ['flashFrame', 'setOverlayIcon', 'setIcon', 'show', 'hide', 'focus', 'setTitle', 'setProgressBar', 'setBackgroundColor']], ['Menu', Menu, ['buildFromTemplate', 'setApplicationMenu']], ['Menu#', Menu.prototype, ['popup']], ['nativeImage', nativeImage, ['createFromBuffer', 'createFromPath', 'createFromDataURL', 'createFromBitmap']], ['shell', shell, ['beep', 'openExternal']]])
  for (const name of names) {
    const call = on[name]
    if (typeof call !== 'function') { console.error('TRACE cannot follow ' + what + '.' + name); continue }
    const tell = trace(what + '.' + name)
    try { on[name] = function (...args) { tell(...args); return call.apply(this, args) } } catch { console.error('TRACE cannot follow ' + what + '.' + name) }
  }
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
// The bench's own messages about the stand-in come the same way: `consent.arm`, `consent.disarm` and `consent.answers`.
if (process.send)
  process.on('message', async ({ id, method, params, bench }) => {
    const reply = (answer) => process.connected && process.send({ id, ...answer })
    try {
      const page = webContents.getAllWebContents().find((one) => one.getType() === 'window' && one.getURL().endsWith('/renderer/index.html'))
      if (bench === 'consent.arm') {
        standIn.arm()
        // The app asks only a window that is in front, as a person would have it when pressing Add.
        if (page) BrowserWindow.fromWebContents(page)?.focus()
        return reply({ result: { armed: true } })
      }
      if (bench === 'consent.disarm') return reply({ result: { armed: (standIn.disarm(), false) } })
      if (bench === 'consent.answers') return reply({ result: { ...standIn.answers, armed: standIn.armed } })
      if (bench) throw new Error(`unknown bench message ${bench}`)
      if (!page) throw new Error('the window is not open yet')
      if (!page.debugger.isAttached()) page.debugger.attach('1.3')
      reply({ result: await page.debugger.sendCommand(method, params) })
    } catch (error) {
      reply({ error: error.message })
    }
  })

await import('../../out/main/index.js')
