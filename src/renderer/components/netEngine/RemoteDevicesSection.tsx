import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { computerFailureLine } from '../../../shared/bridge/computerErrors'
import type { PeopleView, PersonDevice, PersonRow } from '../../../shared/people'
import { useComputerProjectsStore } from '../../lib/computerProjects'
import { useComputersStore } from '../../lib/computers'
import { askPeople, personOf, useEnds, usePeople } from '../../lib/people'
import { errorText } from '../devices/useDaemonCall'
import { DelayedLoader } from '../ui/DelayedLoader'
import { showToast } from '../ui/Toast'
import { followCards } from './page/cardMotion'
import { DevicesHead, FIND_FROM } from './page/DevicesHead'
import { deliberate, TextButton } from './page/parts'
import { PeopleList, PlaceBox, WhoseAreThese, type Opened, type PillState } from './page/People'
import { PersonPanel } from './page/PersonPanel'
import { platformWord, shortVersion } from './page/versions'
import '../../styles/devices.css'
import './engine.css'
import './page/devices-page.css'

const pill = ({ online, removing }: PersonDevice): PillState =>
  removing ? { tone: 'warn', status: 'Not removed yet' } : online ? { tone: 'ok', status: 'Connected' } : { tone: 'off', status: 'Offline' }

/** One device of that computer: whose it is, and removing it there. */
function RemoteDevice({ device, person, people, node, onDone }: { device: PersonDevice; person?: PersonRow; people: PeopleView; node: string; onDone: () => void }) {
  const [doing, setDoing] = useState<'move' | 'remove'>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const ends = useEnds(doing === 'remove' ? { device: device.device, remove: true } : undefined, node)
  const remove = async () => {
    setBusy(true)
    setError('')
    try {
      await askPeople('people.remove', { node, device: device.device })
      showToast({ key: 'devices-change', message: `${device.name} is removed` })
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
      onDone()
    }
  }
  const about = [device.caller && 'This computer', platformWord(device.platform), device.version && `Mousse ${shortVersion(device.version)}`, pill(device).status].filter(Boolean)
  return (
    <section className="dp-ask pp-device" aria-label={device.name}>
      <p className="ask-title">
        <b>{device.name}</b>
        <span className="who-muted">{about.join(' · ')}</span>
      </p>
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
      {doing === 'move' && <PlaceBox device={device} people={people} node={node} current={person} onDone={onDone} onClose={() => setDoing(undefined)} />}
      {people.mayChange && doing !== 'move' && (
        <span className="who-actions">
          {doing === 'remove' && <span className="who-ends">{ends}</span>}
          {doing === 'remove' ? (
            <button type="button" className="settings-btn" disabled={busy} onClick={() => setDoing(undefined)}>
              Cancel
            </button>
          ) : (
            <button type="button" className="settings-btn" onClick={() => setDoing('move')}>
              Whose is it…
            </button>
          )}
          {doing === 'remove' ? (
            <button type="button" className="settings-btn danger-fill" disabled={busy || ends === undefined} onClick={deliberate(() => void remove())}>
              Remove
            </button>
          ) : (
            <button type="button" className="settings-btn danger" onClick={() => setDoing('remove')}>
              Remove…
            </button>
          )}
        </span>
      )}
    </section>
  )
}

/** Settings → Devices of another of the owner's computers (`node`, called `name`), as that computer answers it: its people and their devices. */
export function RemoteDevicesSection({ node, name, picker, onBack }: { node: string; name: string; picker: ReactNode; onBack: () => void }) {
  const { people: held, asked, read } = usePeople(node)
  const status = useComputersStore((state) => state.statuses[node]?.kind)
  // Its lists say when something changed there.
  const changed = useComputerProjectsStore((state) => state.lists[node]?.devices)
  useEffect(read, [read, status, changed])
  const [opened, setOpened] = useState<Opened>()
  const [find, setFind] = useState('')
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => (root.current ? followCards(root.current) : undefined), [])

  const failure = status && status !== 'online' ? computerFailureLine(status, name) : asked && !held ? `${name} didn’t answer` : undefined
  const people = held && (failure ? { ...held, mayChange: false } : held)
  const line = failure ? `${failure}.` : people && !people.mayChange ? `Only the owner of ${name} changes this.` : undefined
  const wanted = find.trim().toLowerCase()
  const has = (text: string) => text.toLowerCase().includes(wanted)
  const rows = (people?.people ?? [])
    .map((person) => (!wanted || has(person.name) ? person : { ...person, devices: person.devices.filter((device) => has(device.name)) }))
    .filter((person) => person.devices.length > 0)
  const all = people ? [...people.people.flatMap((person) => person.devices), ...people.unplaced] : []
  const device = opened && 'device' in opened ? all.find((item) => item.device === opened.device) : undefined
  const unplaced = !!device && !!people?.unplaced.some((item) => item.device === device.device)
  const card = device && people && <RemoteDevice key={device.device} device={device} person={personOf(people, [device.device])} people={people} node={node} onDone={read} />
  const list = { opened, onOpen: setOpened, pill }
  return (
    <div ref={root} className="dp" data-remote-devices={node}>
      <DevicesHead computerMenu={picker} find={all.length >= FIND_FROM ? { text: find, onText: setFind } : undefined} />
      <p className="dp-banner">
        <span>
          <b>You’re changing {name}</b>, not this computer.{line && <span className="dp-muted"> {line}</span>}
        </span>
        <TextButton onClick={onBack}>Back to this computer</TextButton>
      </p>
      {!asked && <DelayedLoader size="small" label={`Reading ${name}'s devices`} />}
      {people && !all.length && <p className="dp-note">No devices on {name}.</p>}
      {people && <WhoseAreThese view={people} node={node} onDone={read} {...list} duo={unplaced && card} />}
      {people && rows.length > 0 && (
        <PeopleList
          people={rows}
          view={people}
          {...list}
          duo={!unplaced && card}
          panel={(person) => <PersonPanel key={person.id} person={person} view={people} node={node} onDone={read} />}
        />
      )}
    </div>
  )
}
