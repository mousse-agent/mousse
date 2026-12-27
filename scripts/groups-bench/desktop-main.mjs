// The entry Electron starts for the bench: the built app (`out/main/index.js`), unchanged, on a computer with no
// display. The app starts its own background service through this same entry.
import { app, dialog, Tray } from 'electron'

// A headless run has no notification area and no place for a native dialog: Electron would end when GTK draws one.
Tray.prototype.setToolTip = () => {
  throw new Error('no notification area in this run')
}
for (const name of ['showErrorBox', 'showMessageBox', 'showMessageBoxSync'])
  dialog[name] = (...args) => {
    console.error('native dialog:', name, JSON.stringify(args.filter((arg) => typeof arg === 'string' || arg?.message)))
    return name === 'showMessageBox' ? Promise.resolve({ response: 0, checkboxChecked: false }) : 0
  }
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-gpu')
app.commandLine.appendSwitch('force-prefers-reduced-motion')
await import('../../out/main/index.js')
