import type { BrowserWindow } from 'electron'
import { nativeTheme } from 'electron'
import { surfaceToWindowBackground } from '../shared/accentPalette'
import { appearanceSurfaceBase } from '../shared/themeSurfaces'
import { appearanceUsesAcrylic, normalizeAppearance } from '../shared/settings'
import type { SettingsStore } from '../mms/settings/SettingsStore'
import type { MousseSettings } from '../shared/settings'
import { reapplyWindowShadow } from './windowsChrome'
import { linuxUsesX11, setLinuxBlurBehind } from './linuxBlurBehind'

/** macOS material behind acrylic surfaces: the desktop blurred through the window. */
export const MAC_VIBRANCY = 'under-window' as const

/**
 * Windows backdrop behind the main window: acrylic when on, Mica otherwise, never none.
 *
 * A maximized window leaves a 2 px strip at the screen edge of an auto-hidden taskbar so the
 * taskbar can still slide out. Chromium paints nothing there, and with no backdrop ('none') the
 * strip showed whatever was behind the window. Mica fills it with the system material instead.
 * The theme's opaque background still covers the rest of the window.
 */
export function windowsBackgroundMaterial(usesAcrylic: boolean): 'acrylic' | 'mica' {
  return usesAcrylic ? 'acrylic' : 'mica'
}

/**
 * Last background color + material written per window. setBackgroundMaterial()
 * and setVibrancy() re-composite the whole frame, so re-applying an unchanged value flickers when
 * these calls arrive in bursts (window-state changes, focus churn).
 */
const appliedMaterial = new WeakMap<BrowserWindow, string>()
const windowProfileSettings = new WeakMap<BrowserWindow, MousseSettings>()

/** Keep focus/resume chrome refreshes on the window's bound profile. */
export function setWindowProfileSettings(win: BrowserWindow, settings: MousseSettings): void {
  windowProfileSettings.set(win, settings)
}

export function applyWindowMaterial(
  win: BrowserWindow | null | undefined,
  settings: SettingsStore
): boolean {
  if (!win || win.isDestroyed() || !['win32', 'linux', 'darwin'].includes(process.platform)) return false

  const appearance = normalizeAppearance((windowProfileSettings.get(win) ?? settings.get()).appearance)
  const usesAcrylic = appearanceUsesAcrylic(appearance)
  const material = windowsBackgroundMaterial(usesAcrylic)
  const surface = appearanceSurfaceBase(appearance, nativeTheme?.shouldUseDarkColors ?? true)
  const alpha = usesAcrylic || process.platform === 'linux' ? 0 : 1
  const background = surfaceToWindowBackground(surface, alpha)

  const key = `${material}|${background}`
  if (appliedMaterial.get(win) === key) return true

  try {
    // On Windows the material goes first: a backdrop material clears the window background,
    // so the color set after it is what keeps an opaque theme opaque over the Mica.
    if (process.platform === 'win32') win.setBackgroundMaterial(material)
    win.setBackgroundColor(background)
    if (process.platform === 'darwin') win.setVibrancy(usesAcrylic ? MAC_VIBRANCY : null)
    if (process.platform === 'linux' && linuxUsesX11(process.platform, process.env)) {
      setLinuxBlurBehind(win, usesAcrylic)
    }
    appliedMaterial.set(win, key)
    if (process.platform === 'win32') reapplyWindowShadow(win)
    return true
  } catch {
    return false
  }
}

export function attachWindowFocusListeners(
  getWindow: () => BrowserWindow | null,
  settings: SettingsStore
): void {
  const win = getWindow()
  if (!win) return

  const sync = (focused: boolean) => {
    const current = getWindow()
    if (!current || current.isDestroyed()) return

    // Re-apply Electron material on activation changes; Windows may reset chrome state.
    applyWindowMaterial(current, settings)
    current.webContents.send('window:focus-changed', focused)
  }

  win.on('focus', () => sync(true))
  win.on('blur', () => sync(false))
  sync(win.isFocused())
}
