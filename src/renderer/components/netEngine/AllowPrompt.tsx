import { useState, type ReactNode } from 'react'
import { groupedId, type NetEngineApproval } from '../../../shared/netEngine/local'
import type { AskedLevel } from '../../../shared/people'
import { ACCESS_OPTIONS } from './page/accessWords'
import { ChoiceRow } from './pairingParts'

const LINES: Readonly<Record<AskedLevel, string>> = { read: 'Reads threads and chats', full: 'Everything you can do here' }

/**
 * "Let <name> use this computer?" on the computer that showed the code: what it may do here, then Not now or Allow.
 * It is saved before the device is let in.
 */
export function AllowPrompt({
  approval,
  busy,
  onAnswer,
  line,
  showDevice = false,
  asked = false,
  question,
  onBlock,
  children
}: {
  approval: Pick<NetEngineApproval, 'name' | 'kind'> & { device?: string; identity?: string }
  busy: boolean
  onAnswer: (yes: boolean, level: AskedLevel) => void
  /** One line under the question (a paired computer: how it connects). */
  line?: string
  /** Shows the device's short id under the question (Pair with IP, where both computers show it to compare). */
  showDevice?: boolean
  /** It asked for a level, which Allow gives: there is nothing to pick. */
  asked?: boolean
  /** The question, when "Let <name> use this computer?" is not it (a phone on the Plus account names its platform). */
  question?: string
  /** Block: it is refused here for good, until unblocked on its row (a phone on the Plus account). */
  onBlock?: () => void
  /** Under the level, above the answers (a phone on the Plus account: "Also allow on"). */
  children?: ReactNode
}) {
  const [level, setLevel] = useState<AskedLevel>('read')
  const name = approval.name || 'This device'
  // For account phones the helper supplies a short id derived from the key fingerprint.
  const keyId = approval.kind === 'account' ? approval.device : approval.identity
  const keyIdFormat = approval.kind === 'account' ? /^[0-9a-f]{16}$/i : /^[0-9a-f]{64}$/i
  const fingerprint = keyId && keyIdFormat.test(keyId) ? keyId.slice(0, 6).toUpperCase() : undefined
  return (
    <div className="engine-allow" role="group" aria-label="Pairing request" data-mousse-decision="">
      <p className="engine-allow-title">{question ?? `Let ${name} use this computer?`}</p>
      {fingerprint ? (
        <p className="settings-muted engine-allow-device">
          Identity fingerprint <span className="engine-device-id">{fingerprint}</span>
        </p>
      ) : showDevice && approval.device && (
        <p className="settings-muted engine-allow-device" title="The id the other computer shows">
          Device <span className="engine-device-id">{groupedId(approval.device)}</span>
        </p>
      )}
      {line && <p className="settings-muted">{line}</p>}
      {!asked && (
        <div className="engine-choice-list" role="radiogroup" aria-label="Access">
          {ACCESS_OPTIONS.map(({ value, textValue }) => (
            <ChoiceRow key={value} selected={level === value} disabled={busy} label={textValue!} detail={LINES[value]} onPick={() => setLevel(value)} />
          ))}
        </div>
      )}
      {children}
      <div className="devices-dialog-actions">
        {onBlock && (
          <button
            type="button"
            className="settings-btn engine-allow-block"
            disabled={busy}
            title="It can't use this computer until you unblock it."
            onClick={onBlock}
          >
            Block
          </button>
        )}
        <button type="button" className="settings-btn" disabled={busy} onClick={() => onAnswer(false, level)}>
          Not now
        </button>
        <button
          type="button"
          className="settings-btn ui-btn-primary"
          disabled={busy}
          title="You can change this later on its row."
          onClick={() => onAnswer(true, level)}
        >
          Allow
        </button>
      </div>
    </div>
  )
}
