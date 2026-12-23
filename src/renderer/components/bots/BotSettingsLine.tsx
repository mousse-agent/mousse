import { useState } from 'react'
import { settingsUndoneText, type BotSettingsCard } from '../../../shared/bots/personal/cards'
import { useBotsStore } from '../../stores/botsStore'

/** The changes a line shows before it folds the rest behind "N more". */
const SHOWN = 4

/**
 * Mousse's line about settings a bot changed: each one, what it was and what it is now, and Undo, which puts them all
 * back. `away`: the bot's computer can't be reached, so nothing can be undone there now.
 */
export function BotSettingsLine({ botId, id, card, away }: { botId: string; id: string; card: BotSettingsCard; away: boolean }) {
  const [open, setOpen] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const shown = open || card.changes.length <= SHOWN ? card.changes : card.changes.slice(0, SHOWN - 1)
  const undo = async () => {
    setUndoing(true)
    await useBotsStore.getState().undoSettings(botId, id)
    setUndoing(false)
  }
  const more = shown.length < card.changes.length && <button type="button" onClick={() => setOpen(true)}>{card.changes.length - shown.length} more</button>
  const action = card.undone ? <span role="status">{settingsUndoneText(card)}</span>
    : card.undo && !away && <button type="button" disabled={undoing} title={`Put back what ${card.changes.length === 1 ? 'it was' : 'they were'}`} onClick={() => void undo()}>Undo</button>
  return <div className="bot-system-line bot-settings-line" role="note" aria-label="Settings changed" data-message-id={id}>
    <div>
      {shown.map((change, index) => <p key={index}>{change.name}: {change.from} → {change.to}{shown.length === 1 && action && <>{' · '}{action}</>}</p>)}
      {shown.length > 1 && (more || action) && <p>{more}{more && action && ' · '}{action}</p>}
    </div>
  </div>
}
