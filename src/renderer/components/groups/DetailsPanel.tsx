import { useRef, type ReactNode, type RefObject } from 'react'
import { PanelTabStrip, type PanelStripTab } from '../PanelTabStrip'
import { openBotSheet } from './groupDetails'
import { onPanelEscape, usePanelFocus } from './groupPanel'
import '../../styles/group-agent.css'

/** The panel beside the messages with the details of a person or a bot. `onBack`: what Escape does on a page of it. */
export function DetailsPanel({ label, tab, icon, panel, onBack, children }: {
  label: string
  tab: string
  icon: PanelStripTab['icon']
  panel?: RefObject<HTMLElement | null>
  onBack?: () => void
  children: ReactNode
}) {
  const own = useRef<HTMLElement>(null)
  const box = panel ?? own
  usePanelFocus(box)
  const close = () => openBotSheet(undefined)
  return (
    <aside ref={box} className="group-agent" aria-label={label} tabIndex={-1} onKeyDown={(event) => onPanelEscape(event, onBack ?? close)}>
      <PanelTabStrip label={tab} tabs={[{ key: 'details', label: tab, icon, selected: true, closable: true }]} onSelect={() => {}} onClose={close} />
      {/* Who may use a bot is changed here, so a theme's CSS is off: it cannot relabel that. */}
      <div className="bot-about settings-scope is-in-panel" data-mousse-guarded="">{children}</div>
    </aside>
  )
}
