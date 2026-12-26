import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { computerFailureLine } from '../../../shared/bridge/computerErrors'
import type { RemoteDevicesView } from '../../../shared/bridge/remoteDevices'
import { useComputerProjectsStore } from '../../lib/computerProjects'
import { useComputersStore } from '../../lib/computers'
import { askPeople, useAnswer } from '../../lib/people'
import { DelayedLoader } from '../ui/DelayedLoader'
import { followCards } from './page/cardMotion'
import { DevicesBody, pageDevices } from './page/DevicesBody'
import { DevicesHead, FIND_FROM } from './page/DevicesHead'
import { orderViews, remoteView } from './page/deviceView'
import { PageProvider, type PageApi } from './page/pageApi'
import { TextButton } from './page/parts'
import type { Opened } from './page/People'
import { placeOf } from './page/place'
import { usePageRequests } from './page/usePageRequests'
import { computerWord } from './page/versions'
import '../../styles/devices.css'
import './engine.css'
import './page/devices-page.css'

/** Its answer with the times in it moved from that computer's clock to this one's. */
function onThisClock(view: RemoteDevicesView, now: number): RemoteDevicesView {
  const ahead = now - view.now
  const devices = view.devices.map((device) => ({
    ...device,
    ...(device.lastSeenAt === undefined ? {} : { lastSeenAt: device.lastSeenAt + ahead }),
    ...(device.link?.directMisses
      ? { link: { ...device.link, directMisses: device.link.directMisses.map((miss) => ({ ...miss, at: miss.at + ahead })) } }
      : {})
  }))
  return { ...view, now, devices }
}

/** Who that computer's devices belong to, and how it is connected to each: read together, so they are of one moment. */
const askThere = async (node: string) => {
  const [people, devices] = await Promise.all([
    askPeople('people.list', { node }),
    window.mousse.platformRequest.request<RemoteDevicesView>('devices.read', { node })
  ])
  return { people, there: onThisClock(devices, Date.now()) }
}

/**
 * Settings → Devices of another of the owner's computers (`node`, called `name`): the page that computer shows of itself,
 * drawn by the same parts (`DevicesBody`) from what it answers. It decides who may change its people.
 */
export function RemoteDevicesSection({ node, name, picker, onBack }: { node: string; name: string; picker: ReactNode; onBack: () => void }) {
  const { answer, asked, read } = useAnswer(node, () => askThere(node))
  const status = useComputersStore((state) => state.statuses[node]?.kind)
  // Its lists say when something changed there.
  const changed = useComputerProjectsStore((state) => state.lists[node]?.devices)
  useEffect(read, [read, status, changed])
  const { error, ...requests } = usePageRequests(read)
  const [chosen, setChosen] = useState<Opened | null>()
  const [removing, setRemoving] = useState<string>()
  const [find, setFind] = useState('')
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => (root.current ? followCards(root.current) : undefined), [])

  const failure = status && status !== 'online' ? computerFailureLine(status, name) : asked && !answer ? `${name} didn’t answer` : undefined
  const mayChange = !failure && !!answer?.people.mayChange
  const people = useMemo(() => answer && { ...answer.people, mayChange }, [answer, mayChange])
  const owned = answer?.people.mayChange !== false
  const place = useMemo(() => placeOf(name, node, owned), [name, node, owned])
  const views = useMemo(
    () => (answer ? orderViews(answer.there.devices.map((item) => remoteView(item, answer.there, place, mayChange, Date.now()))) : []),
    [answer, place, mayChange]
  )
  const line = failure ? `${failure}.` : people && !mayChange ? 'Only its owner changes this.' : undefined
  const page: PageApi = {
    place,
    people,
    // Whose a device is, what a person may do and removing a device: the rest is done on that computer itself.
    can: (method) => mayChange && method.startsWith('people.'),
    current: answer?.there.about.version,
    platform: computerWord(answer?.there.about.platform),
    ...requests,
    remove: (device) => {
      setChosen({ device })
      setRemoving(device)
    },
    reload: read
  }
  const count = pageDevices(people, views).all.length
  return (
    <PageProvider value={page}>
      <div ref={root} className="dp" data-remote-devices={node}>
        <DevicesHead computerMenu={picker} find={count >= FIND_FROM ? { text: find, onText: setFind } : undefined} />
        <p className="dp-banner">
          <span>
            <b>{line ? 'You’re looking at' : 'You’re changing'} {name}</b>, not this computer.{line && <span className="dp-muted"> {line}</span>}
          </span>
          <TextButton onClick={onBack}>Back to this computer</TextButton>
        </p>
        {error && (
          <p role="alert" className="chat-error dp-note">
            {error}
          </p>
        )}
        {!asked && <DelayedLoader size="small" label={`Reading ${name}'s devices`} />}
        {people && !count && <p className="dp-note">No devices on {name}.</p>}
        <DevicesBody
          views={views}
          notices={mayChange}
          chosen={chosen}
          onChoose={setChosen}
          removing={removing}
          onRemoving={setRemoving}
          find={find}
          stale={!!failure}
        />
      </div>
    </PageProvider>
  )
}
