// The app's zoom-key bridge, as the real preload has it: the window hears when a viewer holds the zoom keys.
import { contextBridge, ipcRenderer } from 'electron'

// And the window's full screen for a file, as the real preload has it.
contextBridge.exposeInMainWorld('mousse', {
  zoom: { pageKeyboard: (on: boolean): Promise<void> => ipcRenderer.invoke('zoom:pageKeyboard', on === true) },
  window: {
    fileFullScreen: (on: boolean): Promise<void> => ipcRenderer.invoke('window:fileFullScreen', on === true),
    onFileFullScreenExit: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('window:file-full-screen-exit', handler)
      return () => ipcRenderer.removeListener('window:file-full-screen-exit', handler)
    }
  }
})
