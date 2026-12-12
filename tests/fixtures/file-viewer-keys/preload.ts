// The app's zoom-key bridge, as the real preload has it: the window hears when a viewer holds the zoom keys.
import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('mousse', {
  zoom: { pageKeyboard: (on: boolean): Promise<void> => ipcRenderer.invoke('zoom:pageKeyboard', on === true) }
})
