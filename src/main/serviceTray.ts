import { Menu, Tray } from 'electron'
import { currentAppFlavour } from '../shared/appFlavour'

export interface ServiceTrayActions {
  open: () => void
  quitAndStop: () => void
}

interface PillTrayAction {
  visible: boolean
  toggle(): void
}

/** Platforms where closing the last window keeps the app in the notification area. */
export function usesServiceTray(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
}

/**
 * The notification-area icon that shows Mousse's background service is still
 * running after its windows close, with a way back in and a way to stop it.
 */
export function createServiceTray(iconPath: string, actions: ServiceTrayActions, pill?: PillTrayAction): Tray {
  const tray = new Tray(iconPath)
  tray.setToolTip(`${currentAppFlavour().displayName} is running in the background`)
  updateServiceTrayMenu(tray, actions, pill)
  tray.on('click', actions.open)
  return tray
}

export function updateServiceTrayMenu(tray: Tray, actions: ServiceTrayActions, pill?: PillTrayAction): void {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Open ${currentAppFlavour().displayName}`, click: actions.open },
    ...(pill ? [{ label: pill.visible ? 'Hide the pill' : 'Show the pill', click: pill.toggle }] : []),
    { type: 'separator' },
    { label: `Quit ${currentAppFlavour().displayName} and stop background work`, click: actions.quitAndStop }
  ]))
}
