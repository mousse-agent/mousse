import { useRef, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowLeft, ArrowLeftRight, ArrowRight } from '../../lib/icons'
import { RowMenu, type RowMenuItem } from '../integrations/RowMenu'
import { DeviceNickname } from './DeviceNickname'
import { DIRECTION_WORDS, type EngineDirection } from './engineRows'
import '../../styles/providers.css'

/** A device's state in the list: a dot, and words only when it is not simply connected. */
export interface PaneStatus {
  /** A few words for the list. */
  short: string
  /** The whole line, for the detail's header. */
  line: string
  /** The fix or the reason, as a tooltip. */
  detail?: string
  tone: 'ok' | 'warn' | 'off'
}

/** One device: its row in the list and what its detail shows. */
export interface PaneEntry {
  node: string
  deviceId?: string
  canRename?: false
  name: string
  /** Its own name, when `name` is one given on this computer. */
  realName?: string
  /** Its id, as the name's tooltip in the detail. */
  idTip?: string
  icon: ReactNode
  /** What it runs, one short line under its status ("Mousse 0.1.4 · Linux", "Version unknown"). */
  about?: string
  direction: EngineDirection
  status: PaneStatus
  /** How it is connected now, after the state in the detail's header; the tooltip lists its addresses. */
  how?: string
  howDetail?: string
  /** Dimmed: signed out, a device that is not nearby; a device cut off for its version. */
  quiet?: boolean
  /** What waits on this owner in its detail, most pressing first: its row shows the first word. */
  needs?: PaneNeed[]
  menu: RowMenuItem[]
  /** The detail's sections. */
  detail: ReactNode
}

/** A platform's name in words. */
export const PLATFORM_WORDS: Readonly<Record<string, string>> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', android: 'Android', ios: 'iOS' }

/**
 * A device's one short line of what it runs, under its name in the list: "Mousse 0.1.4 · Linux", "Phone app 0.4.8 ·
 * Android", or "Version unknown" from a device too old to say.
 */
export function aboutLine(device: { version?: string; platform?: string } | undefined, phone: boolean): string {
  if (!device?.version) return 'Version unknown'
  const platform = device.platform ? (PLATFORM_WORDS[device.platform] ?? device.platform) : undefined
  return [`${phone ? 'Phone app' : 'Mousse'} ${device.version}`, platform].filter(Boolean).join(' · ')
}

/** Something in a device's detail that waits on this owner: a word for its row, its whole line for the tooltip. */
export interface PaneNeed {
  word: string
  line: string
}

const DIRECTION_ICON = { both: ArrowLeftRight, out: ArrowRight, in: ArrowLeft } as const

/** The direction's words on another computer's page (`place`, its name): "Uses Mac mini", "Mac mini uses it". */
function directionWords(direction: EngineDirection, place: string | undefined): { label: string; detail: string } {
  if (!place) return DIRECTION_WORDS[direction]
  if (direction === 'both') return { label: 'Both ways', detail: `${place} uses it, and it uses ${place}` }
  if (direction === 'out') return { label: `${place} uses it`, detail: `${place} uses it; it can’t use ${place}` }
  return { label: `Uses ${place}`, detail: `It uses ${place}; ${place} doesn’t use it` }
}

/** "⇄ Both ways", "→ I use it", "← Uses this computer"; what it means is its tooltip. */
export function DirectionLabel({ direction, place }: { direction: EngineDirection; place?: string }) {
  const Icon = DIRECTION_ICON[direction]
  const words = directionWords(direction, place)
  return (
    <span className="engine-direction" title={words.detail} data-direction={direction}>
      <Icon size={12} strokeWidth={2} aria-hidden="true" />
      {words.label}
    </span>
  )
}

function StatusDot({ status }: { status: PaneStatus }) {
  return <span className={`engine-dot is-${status.tone}`} aria-hidden="true" />
}

/**
 * Settings → Devices: the devices on the left, the chosen one's detail on the right, as Providers lays out its own.
 * A row is chosen by click, or by Up, Down, Home and End once the list has focus; selection is a background fill.
 */
export function DevicesPane({
  entries,
  selected,
  onSelect,
  busy,
  dots = true,
  place,
  onRename
}: {
  entries: PaneEntry[]
  selected: string | undefined
  onSelect: (node: string) => void
  busy: boolean
  /** Another computer's page says status in words only, with no dots. */
  dots?: boolean
  /** Another computer's page: its name, for which way each pairing works there. */
  place?: string
  /** Gives the chosen device a name on this computer only; without it the name has no Rename. */
  onRename?: (node: string, name: string | undefined) => Promise<void>
}) {
  const listRef = useRef<HTMLDivElement>(null)
  // Until one is picked, the page opens on the first device that needs something, else the first.
  const opened = useRef<string | undefined>(undefined)
  if (opened.current === undefined && entries.length) {
    const first = entries.find((entry) => entry.needs?.length) ?? entries[0]!
    opened.current = first.deviceId ?? first.node
  }
  const chosen =
    entries.find((entry) => (entry.deviceId ?? entry.node) === selected || entry.node === selected) ??
    entries.find((entry) => (entry.deviceId ?? entry.node) === opened.current) ?? entries[0]
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = entries.findIndex((entry) => entry.node === chosen?.node)
    const next =
      event.key === 'ArrowDown'
        ? Math.min(index + 1, entries.length - 1)
        : event.key === 'ArrowUp'
          ? Math.max(index - 1, 0)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? entries.length - 1
              : undefined
    if (next === undefined || !entries[next]) return
    event.preventDefault()
    onSelect(entries[next].deviceId ?? entries[next].node)
    listRef.current?.querySelectorAll<HTMLButtonElement>('.prov-item-hit')[next]?.focus()
  }
  return (
    <div className="prov-pane engine-devices-pane">
      <div ref={listRef} className="prov-pane-list" role="group" aria-label="Devices" onKeyDown={move}>
        {entries.map((entry) => {
          const on = entry.node === chosen?.node
          return (
            <div
              key={entry.deviceId ?? entry.node}
              className={`prov-item engine-device-item${on ? ' is-selected' : ''}${entry.quiet ? ' is-off' : ''}`}
              data-device-node={entry.node}
            >
              <div className="prov-item-main">
                <button
                  type="button"
                  className="prov-item-hit"
                  aria-label={entry.name}
                  aria-pressed={on}
                  // One tab stop: the arrows move between rows.
                  tabIndex={on ? 0 : -1}
                  onClick={() => onSelect(entry.deviceId ?? entry.node)}
                />
                <span className="prov-logo engine-device-icon">{entry.icon}</span>
                <span className="prov-item-text">
                  <span className="prov-item-title">
                    <span className="prov-item-name">{entry.name}</span>
                  </span>
                  <span className="engine-device-line">
                    {dots && <StatusDot status={entry.status} />}
                    {entry.status.tone !== 'ok' && (
                      <>
                        <span className={entry.status.tone === 'warn' ? 'settings-status-warn' : undefined} title={entry.status.detail}>
                          {entry.status.short}
                        </span>
                        {' · '}
                      </>
                    )}
                    {!!entry.needs?.length && (
                      <>
                        <span
                          className="settings-status-warn"
                          data-device-needs=""
                          title={entry.needs.map((need) => need.line).join('\n')}
                        >
                          {entry.needs[0]!.word}
                        </span>
                        {' · '}
                      </>
                    )}
                    <DirectionLabel direction={entry.direction} place={place} />
                  </span>
                  {entry.about && <span className="engine-device-line engine-device-about" data-device-about="">{entry.about}</span>}
                </span>
              </div>
            </div>
          )
        })}
      </div>
      <div className="prov-pane-editor">
        {chosen && (
          <div key={chosen.deviceId ?? chosen.node} className="prov-editor engine-device-detail" data-device-detail={chosen.node}>
            <div className="engine-device-head">
              <span className="engine-device-icon">{chosen.icon}</span>
              <span className="engine-device-title">
                <span className="engine-device-name">
                  {onRename && chosen.canRename !== false ? (
                    <DeviceNickname
                      name={chosen.name}
                      realName={chosen.realName}
                      disabled={busy}
                      onSave={(name) => onRename(chosen.node, name)}
                    >
                      <span title={[chosen.realName && `Its own name: ${chosen.realName}`, chosen.idTip].filter(Boolean).join('\n') || undefined}>
                        {chosen.name}
                      </span>
                    </DeviceNickname>
                  ) : (
                    <span title={chosen.idTip}>{chosen.name}</span>
                  )}
                </span>
                <span className="engine-device-line">
                  {dots && <StatusDot status={chosen.status} />}
                  <span className={chosen.status.tone === 'warn' ? 'settings-status-warn' : undefined} title={chosen.status.detail}>
                    {chosen.status.line}
                  </span>
                  {chosen.how && (
                    <>
                      {' · '}
                      <span title={chosen.howDetail}>{chosen.how}</span>
                    </>
                  )}
                  {' · '}
                  <DirectionLabel direction={chosen.direction} place={place} />
                </span>
              </span>
              {chosen.menu.length > 0 && <RowMenu label={`Actions for ${chosen.name}`} items={chosen.menu} disabled={busy} />}
            </div>
            {chosen.detail}
          </div>
        )}
      </div>
    </div>
  )
}
