import { appGlassTokens } from '../../shared/settings'

/**
 * Turns in-app glass on or off (app-glass.css reads `data-app-glass` and these vars). It is independent of window
 * transparency (`data-acrylic`): an opaque window can have glass menus, and a transparent window solid ones.
 * Off removes everything, so menus and dialogs render exactly as they do without the setting.
 */
export function applyAppGlass(enabled: boolean, intensity: number, root = document.documentElement): void {
  if (!enabled) {
    root.removeAttribute('data-app-glass')
    root.style.removeProperty('--app-glass-alpha')
    root.style.removeProperty('--app-glass-blur')
    return
  }
  const { alpha, blurPx } = appGlassTokens(intensity)
  root.setAttribute('data-app-glass', 'true')
  root.style.setProperty('--app-glass-alpha', String(alpha))
  root.style.setProperty('--app-glass-blur', `${blurPx}px`)
}
