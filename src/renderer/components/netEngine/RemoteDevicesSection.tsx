import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { AccessChange, AccessView } from '../../../shared/access'
import { computerFailureLine } from '../../../shared/bridge/computerErrors'
import type { RemoteDevicesView } from '../../../shared/bridge/remoteDevices'
import { accessCall, rowOf, useAnswer } from '../../lib/access'
import { useComputerProjectsStore } from '../../lib/computerProjects'
import { useComputersStore } from '../../lib/computers'
import type { Device } from '../../lib/netDevices'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { AskList } from './page/AskList'
import { followCards } from './page/cardMotion'
import { DevicesBody, pageDevices } from './page/DevicesBody'
import { DevicesHead, FIND_FROM } from './page/DevicesHead'
import { orderViews, remoteView } from './page/deviceView'
import { PageProvider, type PageApi } from './page/pageApi'
import { TextButton } from './page/parts'
import { placeOf } from './page/place'
import { useDeviceUpdates } from './page/useDeviceUpdates'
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

/** What that computer's devices may do there, and how it is connected to each: read together, so they are of one moment. */
const askThere = async (node: string) => {
  const [access, devices] = await Promise.all([
    accessCall('deviceAccess.list', { node }),
    window.mousse.platformRequest.request<RemoteDevicesView>('devices.read', { node })
  ])
  return { access, there: onThisClock(devices, Date.now()) }
}

/** What this computer loses on `name` with a change of itself there, in words; undefined when it loses nothing. */
function lossWords({ devices }: AccessView, ids: readonly string[], change: AccessChange, name: string): { title: string; line: string } | undefined {
  const own = rowOf({ devices, tickable: [] }, ids)
  if (!own?.caller || ('level' in change && change.level === 'full')) return undefined
  const others = devices.some((device) => !device.caller && device.kind === 'computer' && device.level === 'full')
  return { title: `${own.name} will lose Full on ${name}`, line: `Only ${name} itself${others ? ' or another computer with Full there' : ''} can give it back.` }
}

/**
 * Settings → Devices of another computer (`node`, called `name`): the page that computer shows of itself,
 * drawn by the same parts (`DevicesBody`) from what it answers. It answers and changes this only for a device with Full there.
 */
export function RemoteDevicesSection({ node, name, picker, onBack }: { node: string; name: string; picker: ReactNode; onBack: () => void }) {
  const { answer, asked, read } = useAnswer(node, () => askThere(node))
  const status = useComputersStore((state) => state.statuses[node]?.kind)
  // Its lists say when something changed there.
  const changed = useComputerProjectsStore((state) => state.lists[node]?.devices)
  useEffect(read, [read, status, changed])
  const { error, ...requests } = usePageRequests(read)
  const [chosen, setChosen] = useState<string>()
  const [removing, setRemoving] = useState<string>()
  const [find, setFind] = useState('')

  const failure = status && status !== 'online' ? computerFailureLine(status, name) : asked && !answer ? `${name} didn’t answer` : undefined
  const mayChange = !failure && !!answer
  const access = answer?.access
  const place = useMemo(() => placeOf(name, node), [name, node])
  const views = useMemo(
    () => (answer ? orderViews(answer.there.devices.map((item) => remoteView(item, answer.there, place, mayChange, Date.now()))) : []),
    [answer, place, mayChange]
  )
  // Not this computer itself, nor one of the older network, which that computer may update over SSH.
  const updatable = useMemo(
    () =>
      (answer?.there.devices ?? [])
        .filter((item) => item.link && !item.caller)
        .map((item) => ({ ...item, node: item.device as Device['node'], state: item.online ? ('open' as const) : ('closed' as const) })),
    [answer]
  )
  const updates = useDeviceUpdates(updatable, answer?.there.about.version, read, node)
  const lost = asked && !answer
  const { cut } = updates
  useEffect(() => {
    if (lost) cut()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lost])
  const [losing, setLosing] = useState<{ title: string; line: string; action: string; answer: (yes: boolean) => void }>()
  const sure = async (change: AccessChange, ends = ''): Promise<{ confirmed?: true } | undefined> => {
    const view = views.find(({ node, others }) => [node, ...others].includes(change.device as typeof node))
    const words = access && lossWords(access, view ? [view.node, ...view.others] : [change.device], change, name)
    if (!words) return {}
    const yes = await new Promise<boolean>((answer) => setLosing({ title: words.title, line: ends ? `${ends} ${words.line}` : words.line, action: 'remove' in change ? 'Remove' : 'Save', answer }))
    setLosing(undefined)
    return yes ? { confirmed: true } : undefined
  }
  const page: PageApi = {
    place,
    access,
    // What a device may do, its ways, its version, the requests for access, and removing one: the rest is done on that computer itself.
    can: (method) => mayChange && (method.startsWith('deviceAccess.') || method.startsWith('devices.')),
    current: answer?.there.about.version,
    platform: computerWord(answer?.there.about.platform),
    ...requests,
    change: async (message, call, undo) => {
      const asked = call.method === 'deviceAccess.remove' ? await sure({ device: String(call.params.device), remove: true }) : {}
      return !!asked && requests.change(message, { ...call, params: { ...call.params, ...asked } }, undo)
    },
    sure,
    remove: (device) => {
      setChosen(device)
      setRemoving(device)
    },
    reload: read
  }
  const count = pageDevices(access, views).length
  // Nothing can be answered while it can't be reached.
  const asks = mayChange ? answer.there.asks : []
  return (
    <PageProvider value={page}>
      <div ref={followCards} className="dp" data-remote-devices={node}>
        <DevicesHead computerMenu={picker} find={count >= FIND_FROM ? { text: find, onText: setFind } : undefined} />
        <p className="dp-banner">
          <span>
            <b>{failure ? 'You’re looking at' : 'You’re changing'} {name}</b>, not this computer.{failure && <span className="dp-muted"> {failure}.</span>}
          </span>
          <TextButton onClick={onBack}>Back to this computer</TextButton>
        </p>
        {error && (
          <p role="alert" className="chat-error dp-note">
            {error}
          </p>
        )}
        {!asked && <DelayedLoader size="small" label={`Reading ${name}'s devices`} />}
        {access && !count && <p className="dp-note">No devices on {name}.</p>}
        <AskList asks={asks} access={access} onDone={read} />
        <DevicesBody
          views={views}
          asking={new Set(asks.map((ask) => ask.node))}
          notices={mayChange}
          chosen={chosen}
          onChoose={setChosen}
          removing={removing}
          onRemoving={setRemoving}
          find={find}
          extra={mayChange ? (view) => ({ update: updates.updateOf(view, updatable.find((item) => item.node === view.node)) }) : undefined}
          stale={!!failure}
        />
      </div>
      {updates.dialogs}
      {losing && (
        <Modal open title={losing.title} onClose={() => losing.answer(false)}>
          <p className="settings-muted">{losing.line}</p>
          <div className="devices-dialog-actions">
            <button type="button" className="settings-btn" onClick={() => losing.answer(false)}>
              Cancel
            </button>
            <button type="button" className="settings-btn danger" onClick={() => losing.answer(true)}>
              {losing.action}
            </button>
          </div>
        </Modal>
      )}
    </PageProvider>
  )
}
