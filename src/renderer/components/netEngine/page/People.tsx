import { Fragment, useState, type ReactNode } from 'react'
import type { PeopleView, PersonDevice, PersonRow, Whose } from '../../../../shared/people'
import { askPeople, isMe, LEVEL_WORDS, levelWords, useEnds } from '../../../lib/people'
import { ChevronDown } from '../../../lib/icons'
import { errorText } from '../../devices/useDaemonCall'
import { Segmented } from '../../settings/SettingsRow'
import { showToast } from '../../ui/Toast'
import { DeviceIcon } from './marks'
import type { Tone } from './pairState'
import { Dot } from './parts'
import { platformWord } from './versions'
import { NOT_ANSWERED, whoseAnswer, WhoseQuestion, type WhoseDraft } from './Whose'

/** What a device's pill shows beside its name. */
export interface PillState {
  tone: Tone
  /** Its state in words, for the tooltip. */
  status: string
}

/** What is open on the page: a person's own part, or a device. */
export type Opened = { person: string } | { device: string }
export const isOpen = (opened: Opened | undefined, device: string): boolean => !!opened && 'device' in opened && opened.device === device

interface ListProps {
  opened: Opened | undefined
  onOpen: (opened: Opened | undefined) => void
  /** Absent where a device has nothing to open. */
  pill: (device: PersonDevice) => PillState
  /** The device that is open, face to face with this computer. */
  duo?: ReactNode
}

function DevicePill({ device, opened, onOpen, pill }: Omit<ListProps, 'duo'> & { device: PersonDevice }) {
  const { tone, status } = pill(device)
  const on = isOpen(opened, device.device)
  return (
    <button
      type="button"
      className={`dp-pill${on ? ' selected' : ''}${tone === 'off' ? ' dim' : ''}`}
      aria-pressed={on}
      title={`${device.name}: ${status}`}
      data-device-node={device.device}
      onClick={() => onOpen(on ? undefined : { device: device.device })}
    >
      <DeviceIcon phone={device.kind === 'phone'} />
      <span>{device.name}</span>
      {(tone === 'ask' || tone === 'warn') && <Dot tone={tone} title={tone === 'ask' ? 'Wants in' : 'Needs a look'} />}
    </button>
  )
}

/** Mine, then each person as one row with their devices. What is open shows under its row: a device between two parts of the list. */
export function PeopleList({ people, view, panel, ...list }: ListProps & { people: readonly PersonRow[]; view: PeopleView; panel: (person: PersonRow) => ReactNode }) {
  const { opened, onOpen, duo } = list
  const at = opened && 'device' in opened ? people.findIndex((person) => person.devices.some(({ device }) => device === opened.device)) : -1
  const parts = at < 0 || !duo ? [people] : [people.slice(0, at + 1), people.slice(at + 1)]
  return (
    <>
      {parts.map((rows, index) => (
        <Fragment key={index}>
          {index === 1 && duo}
          {rows.length > 0 && (
            <ul className="pp" aria-label={index ? 'More people' : 'People'}>
              {rows.map((person) => {
                const open = !!opened && 'person' in opened && opened.person === person.id
                const name = isMe(person.id) ? 'Mine' : person.name
                return (
                  <li key={person.id} className={person.level === 'off' ? 'off' : undefined}>
                    <div className="pp-row">
                      <button type="button" className="pp-who" aria-expanded={open} title={open ? undefined : isMe(person.id) ? 'What your devices did here' : `${name}: level, projects and what they did here`} onClick={() => onOpen(open ? undefined : { person: person.id })}>
                        <span>
                          <b>{name}</b>
                          {!isMe(person.id) && <small title={levelWords(person, view.tickable)}>{levelWords(person, view.tickable)}</small>}
                        </span>
                        <ChevronDown size={13} aria-hidden="true" />
                      </button>
                      <div className="dp-pills">
                        {person.devices.map((device) => (
                          <DevicePill key={device.device} device={device} {...list} />
                        ))}
                      </div>
                    </div>
                    {open && panel(person)}
                  </li>
                )
              })}
            </ul>
          )}
        </Fragment>
      ))}
    </>
  )
}

/** Devices the list of people doesn't know. */
export const LostDevices = ({ devices, ...list }: Omit<ListProps, 'duo'> & { devices: readonly PersonDevice[] }) => (
  <ul className="pp" aria-label="Devices">
    <li>
      <div className="pp-row">
        <div className="dp-pills">
          {devices.map((device) => (
            <DevicePill key={device.device} device={device} {...list} />
          ))}
        </div>
      </div>
    </li>
  </ul>
)

/** Whose a device is, asked and saved, with what the answer ends. */
export function PlaceBox({
  device,
  people,
  node,
  current,
  first = NOT_ANSWERED,
  firstLine = true,
  onDone,
  onClose
}: {
  device: Pick<PersonDevice, 'device' | 'name'>
  people: PeopleView
  node?: string
  /** Whose it is now. */
  current?: PersonRow
  first?: WhoseDraft
  firstLine?: boolean
  onDone: () => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState(first)
  const answer = whoseAnswer(draft, people.people)
  const whose = answer === current?.id ? undefined : answer
  const ends = useEnds(whose === undefined ? undefined : { device: device.device, whose }, node)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async () => {
    setBusy(true)
    setError('')
    const failed = await place(device, whose!, { node, current, people })
    setBusy(false)
    if (failed) return setError(failed)
    onDone()
    onClose()
  }
  return (
    <div className="who-box pp-place">
      <WhoseQuestion value={draft} people={people} current={current?.id} firstLine={firstLine} disabled={busy} onChange={setDraft} />
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
      <span className="who-actions">
        {whose !== undefined && ends && <span className="who-ends">{ends}</span>}
        <button type="button" className="settings-btn" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="settings-btn ui-btn-primary" disabled={busy || whose === undefined || ends === undefined} onClick={() => void save()}>
          Save
        </button>
      </span>
    </div>
  )
}

const newAgain = ({ name, level, projects }: PersonRow): Whose => ({ name, level, ...(level === 'read' ? { projects } : {}) })

/** Puts a device in somebody's hands and says so; the words of what went wrong, if it did. */
async function place(
  device: Pick<PersonDevice, 'device' | 'name'>,
  whose: Whose,
  { node, current, people }: { node?: string; current?: PersonRow; people: PeopleView }
): Promise<string | undefined> {
  const at = node ? { node } : {}
  try {
    await askPeople('people.place', { ...at, device: device.device, whose })
  } catch (cause) {
    return errorText(cause)
  }
  const name = typeof whose === 'string' ? people.people.find((person) => person.id === whose)?.name : whose.name
  // Somebody whose only device this was is forgotten with it, and has to be made again.
  const back: Whose | undefined = current && (isMe(current.id) || current.devices.length > 1 ? current.id : newAgain(current))
  showToast({
    key: 'devices-change',
    message: isMe(whose as string) ? `${device.name} is yours` : `${device.name} is ${name}’s`,
    ...(back ? { action: { label: 'Undo', run: () => void askPeople('people.place', { ...at, device: device.device, whose: back }).catch(() => undefined) } } : {})
  })
  return undefined
}

/**
 * Devices nobody has placed yet, each with what it may do until then: one press for mine, the rest of the question under
 * the row for somebody else's. It can be left and finished later.
 */
export function WhoseAreThese({
  view,
  node,
  onDone,
  duo,
  ...list
}: ListProps & { view: PeopleView; node?: string; onDone: () => void }) {
  const [asking, setAsking] = useState<string>()
  const [busy, setBusy] = useState<string>()
  if (!view.unplaced.length) return null
  const mine = async (device: PersonDevice) => {
    setBusy(device.device)
    setAsking(undefined)
    const failed = await place(device, 'me', { node, people: view })
    setBusy(undefined)
    if (failed) showToast({ key: 'devices-change', tone: 'error', message: failed })
    onDone()
  }
  return (
    <section aria-label="Whose are these?">
      <h3 className="pp-head">Whose are these?</h3>
      <ul className="pp">
        {view.unplaced.map((device) => (
          <li key={device.device}>
            <div className="pp-row">
              <div className="pp-new">
                <DevicePill device={device} {...list} />
                <small className="who-muted">{[platformWord(device.platform), `${LEVEL_WORDS[device.level]} until then`].filter(Boolean).join(' · ')}</small>
              </div>
              {view.mayChange && (
                <Segmented<'mine' | 'theirs' | ''>
                  ariaLabel={`Whose is ${device.name}?`}
                  value={asking === device.device ? 'theirs' : ''}
                  options={[
                    { value: 'mine', label: 'Mine' },
                    { value: 'theirs', label: 'Someone else’s' }
                  ]}
                  disabled={!!busy}
                  onChange={(side) => (side === 'mine' ? void mine(device) : setAsking(device.device))}
                />
              )}
            </div>
            {asking === device.device && (
              <PlaceBox device={device} people={view} node={node} first={{ ...NOT_ANSWERED, side: 'theirs' }} firstLine={false} onDone={onDone} onClose={() => setAsking(undefined)} />
            )}
          </li>
        ))}
      </ul>
      {duo}
    </section>
  )
}
