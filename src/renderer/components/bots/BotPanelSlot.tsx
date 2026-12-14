import { useCallback } from 'react'
import { useBotPanelTarget, usePanelTargetStore } from '../../stores/panelTargetStore'

/**
 * The place in the app panel a bot target's tabs are drawn into (`BotSidePanel` portals there): present only while a
 * bot's chat binds the panel. `MainViewPanel` mounts it; nothing else does.
 */
export function BotPanelSlot() {
  const botTarget = useBotPanelTarget()
  const setSlot = useCallback((element: HTMLDivElement | null) => usePanelTargetStore.getState().setSlot(element), [])
  return botTarget ? <div ref={setSlot} className="keep-mounted-pane bot-panel-slot" data-bot={botTarget.botId} /> : null
}
