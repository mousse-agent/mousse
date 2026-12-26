import { useState } from 'react'
import { ME } from '../../../../shared/accessByPerson'
import type { PeopleView, PersonDevice, PersonRow, Whose } from '../../../../shared/people'
import { askPeople, isMe, LEVEL_WORDS, levelWords, personOf, useEnds } from '../../../lib/people'
import { ChevronDown } from '../../../lib/icons'
import { errorText } from '../../devices/useDaemonCall'
import { Segmented } from '../../settings/SettingsRow'
import { showToast } from '../../ui/Toast'
import { DeviceIcon, MousseMark } from './marks'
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

/** What is open on the page: a device, and a person's own part besides. */
export interface Opened {
  device?: string
  person?: string
}

interface ListProps {
  opened: Opened
  onOpen: (opened: Opened) => void
  pill: (device: PersonDevice) => PillState
  /** On the owner's Mousse ID. */
  onAccount: (device: PersonDevice) => boolean
}

function DevicePill({ device, opened, onOpen, pill }: ListProps & { device: PersonDevice }) {
  const { tone, status } = pill(device)
  const on = opened.device === device.device
  return (
    <button
      type="button"
      className={`dp-pill${on ? ' selected' : ''}${tone === 'off' ? ' dim' : ''}`}
      aria-pressed={on}
      title={`${device.name}: ${status}`}
      data-device-node={device.device}
      onClick={() => onOpen({ ...opened, device: device.device })}
    >
      <DeviceIcon phone={device.kind === 'phone'} />
      <span>{device.name}</span>
      {(tone === 'ask' || tone === 'warn') && <Dot tone={tone} title={tone === 'ask' ? 'Wants in' : 'Needs a look'} />}
    </button>
  )
}

/** One row of devices: whose they are, or the Mousse ID's mark, and what opens under it. */
function Row({ person, devices, mark, plain, ...list }: ListProps & {
  person: PersonRow
  devices: readonly PersonDevice[]
  /** The row of the Mousse ID. */
  mark?: boolean
  /** The person's part opens at another row. */
  plain?: boolean
}) {
  const { place, people } = usePage()
  const { opened, onOpen } = list
  const me = isMe(person.id)
  const open = !plain && opened.person === person.id
  const name = me ? place.mine : person.name
  const words = levelWords(person, people?.tickable ?? [])
  // On another computer's page a person's part is what can be changed there, or read: which projects.
  const opens = !plain && (!place.node || (!me && (people?.mayChange || person.level === 'read')))
  const who = mark ? (
    <MousseMark size={18} />
  ) : (
    <span>
      <b>{name}</b>
      {!me && <small title={words}>{words}</small>}
    </span>
  )
  const title = place.node ? `${name}: level and projects` : me ? `${mark ? 'On your Mousse ID: what' : 'What'} your devices did here` : `${name}: level, projects and what they did here`
  return (
    <li className={person.level === 'off' ? 'off' : undefined}>
      <div className="pp-row">
        {opens ? (
          <button type="button" className="pp-who" aria-expanded={open} title={open ? undefined : title} aria-label={mark ? title : undefined} onClick={() => onOpen({ ...opened, person: open ? undefined : person.id })}>
            {who}
            {!mark && <ChevronDown size={13} aria-hidden="true" />}
          </button>
        ) : (
          <span className="pp-who" title={mark ? 'On the Mousse ID' : undefined}>
            {who}
          </span>
        )}
        <div className="dp-pills">
          {devices.map((device) => (
            <DevicePill key={device.device} device={device} {...list} />
          ))}
        </div>
      </div>
      {open && opens && <PersonPanel key={person.id} person={person} />}
    </li>
  )
}

/** My devices on the Mousse ID in a row of their own, then my others, then each person as one row with theirs. */
export function PeopleList({ people, ...list }: ListProps & { people: readonly PersonRow[] }) {
  const mine = people.find(({ id }) => isMe(id))
  const account = mine?.devices.filter(list.onAccount) ?? []
  const rows = people
    .map((person) => ({ person, devices: person === mine ? person.devices.filter((device) => !account.includes(device)) : person.devices }))
    .filter(({ devices }) => devices.length)
  return (
    <>
      {mine && account.length > 0 && (
        <ul className="pp pp-id" aria-label="On the Mousse ID">
          <Row person={mine} devices={account} mark {...list} />
        </ul>
      )}
      {rows.length > 0 && (
        <ul className="pp" aria-label="People">
          {rows.map(({ person, devices }) => (
            <Row key={person.id} person={person} devices={devices} plain={person === mine && account.length > 0} {...list} />
          ))}
        </ul>
      )}
    </>
  )
}

/** Devices the list of people doesn't know. */
export const LostDevices = ({ devices, ...list }: ListProps & { devices: readonly PersonDevice[] }) => (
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

/** The answer there is already. */
const answered = ({ id, name }: PersonRow): WhoseDraft => (isMe(id) ? { side: 'mine', name: '' } : { side: 'theirs', name })

/** Whose a device is, asked and saved, with what the answer ends. */
export function PlaceBox({
  device,
  current,
  first = current ? answered(current) : NOT_ANSWERED,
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
 * Devices nobody has placed yet, each with what it may do for now. One on the Mousse ID is the owner's, so it only waits
 * for a yes. Any other is asked about: one press for mine, the rest of the question under the row for somebody else's.
 * It can be left and finished later.
 */
export function WhoseAreThese(list: ListProps) {
  const { people, place: { node }, reload } = usePage()
  const [asking, setAsking] = useState<string>()
  const [busy, setBusy] = useState<string>()
  if (!people?.unplaced.length) return null
  const mine = async (device: PersonDevice) => {
    setBusy(device.device)
    setAsking(undefined)
    const failed = await placeDevice(device, ME, { node, people, reload })
    setBusy(undefined)
    if (failed) showToast({ key: 'devices-change', tone: 'error', message: failed })
    reload()
  }
  return [true, false].map((account) => {
    const devices = people.unplaced.filter((device) => list.onAccount(device) === account)
    if (!devices.length) return null
    const title = account ? 'New on the Mousse ID' : 'Whose are these?'
    return (
      <section key={title} aria-label={title}>
        <h3 className="pp-head">{title}</h3>
        <ul className="pp">
          {devices.map((device) => (
            <li key={device.device} data-mousse-decision="">
              <div className="pp-row">
                <div className="pp-new">
                  <DevicePill device={device} {...list} />
                  <small className="who-muted">
                    {platformWord(device.platform) && <span>{platformWord(device.platform)} · </span>}
                    {LEVEL_WORDS[device.level]} for now
                  </small>
                </div>
                {!people.mayChange ? null : account ? (
                  <button type="button" className="settings-btn" disabled={!!busy} onClick={() => void mine(device)}>
                    Allow
                  </button>
                ) : (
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
      </section>
    )
  })
}
