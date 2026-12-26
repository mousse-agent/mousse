import { Fragment, useState, type ReactNode } from 'react'
import type { PeopleView, PersonDevice, PersonRow, Whose } from '../../../../shared/people'
import { askPeople, isMe, LEVEL_WORDS, levelWords, personOf, useEnds } from '../../../lib/people'
import { ChevronDown } from '../../../lib/icons'
import { errorText } from '../../devices/useDaemonCall'
import { Segmented } from '../../settings/SettingsRow'
import { showToast } from '../../ui/Toast'
import { DeviceIcon } from './marks'
import { usePage } from './pageApi'
import type { Tone } from './pairState'
import { Dot } from './parts'
import { PersonPanel, sameAnswer, undo } from './PersonPanel'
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
  pill: (device: PersonDevice) => PillState
  /** The device that is open, face to face with the page's computer. */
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
export function PeopleList({ people, ...list }: ListProps & { people: readonly PersonRow[] }) {
  const { place, people: view } = usePage()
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
                const name = isMe(person.id) ? place.mine : person.name
                const words = levelWords(person, view?.tickable ?? [])
                // On another computer's page a person's part is what can be changed there, or read: which projects.
                const opens = !place.node || (!isMe(person.id) && (view?.mayChange || person.level === 'read'))
                const who = (
                  <span>
                    <b>{name}</b>
                    {!isMe(person.id) && <small title={words}>{words}</small>}
                  </span>
                )
                return (
                  <li key={person.id} className={person.level === 'off' ? 'off' : undefined}>
                    <div className="pp-row">
                      {opens ? (
                        <button
                          type="button"
                          className="pp-who"
                          aria-expanded={open}
                          title={open ? undefined : place.node ? `${name}: level and projects` : isMe(person.id) ? 'What your devices did here' : `${name}: level, projects and what they did here`}
                          onClick={() => onOpen(open ? undefined : { person: person.id })}
                        >
                          {who}
                          <ChevronDown size={13} aria-hidden="true" />
                        </button>
                      ) : (
                        <span className="pp-who">{who}</span>
                      )}
                      <div className="dp-pills">
                        {person.devices.map((device) => (
                          <DevicePill key={device.device} device={device} {...list} />
                        ))}
                      </div>
                    </div>
                    {open && opens && <PersonPanel key={person.id} person={person} />}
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
  current,
  first = NOT_ANSWERED,
  firstLine = true,
  onClose
}: {
  device: Pick<PersonDevice, 'device' | 'name'>
  /** Whose it is now. */
  current?: PersonRow
  first?: WhoseDraft
  firstLine?: boolean
  onClose: () => void
}) {
  const { people, place: { node }, reload, sure } = usePage()
  const [draft, setDraft] = useState(first)
  const answer = whoseAnswer(draft, people?.people ?? [])
  const whose = answer === current?.id ? undefined : answer
  const ends = useEnds(whose === undefined ? undefined : { device: device.device, whose }, node)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async () => {
    const asked = sure ? await sure({ device: device.device, whose: whose! }) : {}
    if (!asked) return
    setBusy(true)
    setError('')
    const failed = await placeDevice(device, whose!, { node, current, people, reload, ...asked })
    setBusy(false)
    if (failed) return setError(failed)
    reload()
    onClose()
  }
  if (!people) return null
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
async function placeDevice(
  device: Pick<PersonDevice, 'device' | 'name'>,
  whose: Whose,
  { node, current, people, reload, confirmed }: { node?: string; current?: PersonRow; people?: PeopleView; reload: () => void; confirmed?: true }
): Promise<string | undefined> {
  const at = node ? { node } : {}
  const holder = (view: PeopleView) => personOf(view, [device.device])
  let placed: PersonRow | undefined
  try {
    placed = holder(await askPeople('people.place', { ...at, device: device.device, whose, ...(confirmed ? { confirmed } : {}) }))
  } catch (cause) {
    return errorText(cause)
  }
  const name = typeof whose === 'string' ? people?.people.find((person) => person.id === whose)?.name : whose.name
  // Somebody whose only device this was is forgotten with it, and has to be made again. What was confirmed can't be taken back.
  const back: Whose | undefined = !current || confirmed ? undefined : isMe(current.id) || current.devices.length > 1 ? current.id : newAgain(current)
  showToast({
    key: 'devices-change',
    message: isMe(whose as string) ? `${device.name} is yours` : `${device.name} is ${name}’s`,
    ...(back
      ? {
          action: undo(
            device.name,
            at,
            (now) => {
              const one = holder(now)
              return !!one && one.id === placed?.id && sameAnswer(one, placed)
            },
            () => askPeople('people.place', { ...at, device: device.device, whose: back }),
            reload
          )
        }
      : {})
  })
  return undefined
}

/**
 * Devices nobody has placed yet, each with what it may do for now: one press for mine, the rest of the question under
 * the row for somebody else's. It can be left and finished later.
 */
export function WhoseAreThese({ duo, ...list }: ListProps) {
  const { people, place: { node }, reload } = usePage()
  const [asking, setAsking] = useState<string>()
  const [busy, setBusy] = useState<string>()
  if (!people?.unplaced.length) return null
  const mine = async (device: PersonDevice) => {
    setBusy(device.device)
    setAsking(undefined)
    const failed = await placeDevice(device, 'me', { node, people, reload })
    setBusy(undefined)
    if (failed) showToast({ key: 'devices-change', tone: 'error', message: failed })
    reload()
  }
  return (
    <section aria-label="Whose are these?">
      <h3 className="pp-head">Whose are these?</h3>
      <ul className="pp">
        {people.unplaced.map((device) => (
          <li key={device.device}>
            <div className="pp-row">
              <div className="pp-new">
                <DevicePill device={device} {...list} />
                <small className="who-muted">
                  {platformWord(device.platform) && <span>{platformWord(device.platform)} · </span>}
                  {LEVEL_WORDS[device.level]} for now
                </small>
              </div>
              {people.mayChange && (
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
              <PlaceBox device={device} first={{ ...NOT_ANSWERED, side: 'theirs' }} firstLine={false} onClose={() => setAsking(undefined)} />
            )}
          </li>
        ))}
      </ul>
      {duo}
    </section>
  )
}
