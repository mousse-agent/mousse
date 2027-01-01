import { useContext, useRef, type ReactNode, type RefObject } from 'react'
import { ChevronLeft } from '../../lib/icons'
import { PanelTabStrip, type PanelStripTab } from '../PanelTabStrip'
import { openBotSheet } from './groupDetails'
import { onPanelEscape, OverChannel, usePanelFocus } from './groupPanel'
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
  const over = useContext(OverChannel)
  const close = () => openBotSheet(undefined)
  return (
    <aside ref={box} className="group-agent" aria-label={label} tabIndex={-1} onKeyDown={(event) => onPanelEscape(event, onBack ?? close)}>
      {over === undefined ? (
        <PanelTabStrip label={tab} tabs={[{ key: 'details', label: tab, icon, selected: true, closable: true }]} onSelect={() => {}} onClose={close} />
      ) : (
        <header className="header">
          <button type="button" className="group-replies-back" aria-label={'Back to #' + over} onClick={close}>
            <ChevronLeft size={16} aria-hidden="true" />
            <span>#{over}</span>
          </button>
        </header>
      )}
      {/* Who may use a bot is changed here, so a theme's CSS is off: it cannot relabel that. */}
      <div className="bot-about settings-scope is-in-panel" data-mousse-guarded="">{children}</div>
    </aside>
  )
}
