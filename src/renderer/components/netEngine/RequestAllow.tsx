import { useId } from 'react'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
import { groupedId, type NetEngineInviteApproval } from '../../../shared/netEngine/local'
import { AllowPrompt, defaultLevel } from './AllowPrompt'
import { ChoiceRow } from './pairingParts'

/**
 * The Allow for the devices asking on one invitation: with more than one, "Which device?" lists them by name and id,
 * and the prompt under it answers the one picked. Each request keeps its own level (`levels`, by request id), so
 * switching between devices keeps each one's pick and nothing carries over from one device to another.
 */
export function RequestAllow({
  pending,
  picked,
  onPick,
  levels,
  onLevel,
  busy,
  showDevice,
  onAnswer
}: {
  pending: NetEngineInviteApproval[]
  picked?: string
  onPick: (request: string) => void
  levels: Readonly<Record<string, AccessPresetFields>>
  onLevel: (request: string, fields: AccessPresetFields) => void
  busy: boolean
  /** Shows each device's short id (when the helper lists `pair-with-ip`). */
  showDevice: boolean
  onAnswer: (approval: NetEngineInviteApproval, yes: boolean, access?: AccessPresetFields) => void
}) {
  const titleId = useId()
  const approval = pending.find((item) => item.request === picked) ?? pending[0]
  if (!approval) return null
  const several = pending.length > 1
  return (
    <>
      {several && (
        <p id={titleId} className="engine-choices-title">
          Which device?
        </p>
      )}
      {several && (
        <div className="engine-choice-list" role="radiogroup" aria-labelledby={titleId}>
          {pending.map((item) => (
            <ChoiceRow
              key={item.request}
              selected={item.request === approval.request}
              disabled={busy}
              label={item.name || 'A device'}
              detail={
                <>
                  {showDevice && item.device && <span className="engine-device-id">{groupedId(item.device)}</span>}
                  {item.state === 'away' ? `${showDevice && item.device ? ' · ' : ''}reconnecting` : ''}
                </>
              }
              onPick={() => onPick(item.request)}
            />
          ))}
        </div>
      )}
      {/* One prompt per request: what is picked for one device never carries over to another. */}
      <AllowPrompt
        key={approval.request}
        approval={approval}
        // With the list above, its row shows the id and whether it is reconnecting already.
        showDevice={showDevice && !several}
        busy={busy}
        fields={levels[approval.request] ?? defaultLevel()}
        onFields={(fields) => onLevel(approval.request, fields)}
        line={!several && approval.state === 'away' ? `${approval.name || 'It'} is reconnecting.` : undefined}
        onAnswer={(yes, access) => onAnswer(approval, yes, access)}
      />
    </>
  )
}
