import { contextBridge, ipcRenderer } from 'electron'

/** The applet part of the app's own bridge (src/preload/index.ts); the page's stand-in takes it for `window.mousse.applets`. */
const ask = (channel: string) => (input: unknown) => ipcRenderer.invoke(channel, input)
contextBridge.exposeInMainWorld('appletIpc', {
  get: ask('applets:get'),
  mount: ask('applets:mount'),
  sight: ask('applets:sight'),
  appearance: ask('applets:appearance'),
  unmount: ask('applets:unmount'),
  onEvent: (listener: (event: unknown) => void) => {
    const handler = (_event: unknown, value: unknown) => listener(value)
    ipcRenderer.on('applets:event', handler)
    return () => ipcRenderer.removeListener('applets:event', handler)
  }
})
