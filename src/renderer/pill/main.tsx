import { createRoot } from 'react-dom/client'
import { DEFAULT_PILL_SETTINGS, PILL_BEAD_SIZE } from '../../shared/pill'
import type { MousseSettings } from '../../shared/settings'
import '../styles/global.css'
import '../styles/pill.css'

createRoot(document.getElementById('root')!).render(<div className="pill-shell" />)

// Open this window's daemon connection and keep its bare shell at the configured bead size.
let receivedLiveSettings = false
function sizeShell(settings: MousseSettings): void {
  const beadSize = PILL_BEAD_SIZE[settings.pill?.size ?? DEFAULT_PILL_SETTINGS.size]
  void window.mousse.pill.resize({ layout: 'bead', width: beadSize, height: beadSize, beadSize })
    .catch((error: unknown) => console.error('Pill size could not be applied:', error))
}
window.mousse.settings.onChanged((settings) => {
  receivedLiveSettings = true
  sizeShell(settings)
})
void window.mousse.settings.get().then((settings) => {
  if (!receivedLiveSettings) sizeShell(settings)
}).catch((error: unknown) => console.error('Pill settings could not be read:', error))
