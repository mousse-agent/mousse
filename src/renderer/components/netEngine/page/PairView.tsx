import { useState, type CSSProperties, type ReactNode } from 'react'
import type { SshRecordView } from '../../../../shared/net/local'
import type { DeviceAsk } from './asks'
import { Between, type BetweenBox } from './Between'
import type { DeviceView } from './deviceView'
import { AskCard, HereCard, LettingCard, type HerePage } from './HereCard'
import { ActivityPanel, DiagnosticsPanel } from './PairPanels'
import { Dot } from './parts'
import { AskingDevice, ThereCard, type ThereBox } from './ThereCard'
import { usePage } from './pageApi'
import type { DeviceUpdate } from './useDeviceUpdates'
import { useDeviceBots } from './useDeviceBots'

/** The two sides and what is between them, as tall as the ways they are joined by. */
export const Duo = ({ ways, stale, children }: { ways: number; stale?: boolean; children: ReactNode }) => (
  <div className={`dp-duo${stale ? ' stale' : ''}`} style={{ '--ways': Math.max(ways, 1) } as CSSProperties}>
    {children}
  </div>
)

/** This computer and one device, face to face: what each may do on the other, and how they connect between them. */
export function PairView({
  view,
  ask,
  update,
  record,
  removing,
  onRemoving,
  onRename,
  onUndoSetup,
  onWorksOnThreads,
  note,
  stale
}: {
  view: DeviceView
  /** It wants to use this computer too, and waits for a yes. */
  ask?: DeviceAsk
  update?: DeviceUpdate
  /** Mousse set it up over SSH. */
  record?: SshRecordView
  /** Remove is open: other parts of the page open it too. */
  removing: boolean
  onRemoving: (open: boolean) => void
  onRename?: (node: string, name: string | undefined) => Promise<void>
  onUndoSetup?: (record: SshRecordView) => void
  onWorksOnThreads?: (on: boolean) => void
  /** Under what the device may do: how a change of it is doing. */
  note?: ReactNode
  /** The last answer of a computer that can't be reached now. */
  stale?: boolean
}) {
  const { can } = usePage()
  const { policy, node } = view
  // Another device takes the same places, so everything travels there; what was open on the last one is not.
  const at = `${node}${view.state?.kind === 'no_way' ? ' no way' : ''}`
  const [home, setHome] = useState<{ node: string; page: HerePage; activity?: boolean }>()
  const [opened, setOpened] = useState<{ at: string; box?: BetweenBox | ThereBox }>()
  const [diagnostics, setDiagnostics] = useState(false)
  const shown = home?.node === node ? home : { node, page: 'home' as const }
  // Nothing connects with every way off: the list to turn one on is the whole point then.
  const box = removing ? 'remove' : opened?.at === at ? opened.box : view.state?.kind === 'no_way' && can('netEngine.way.set') ? 'add' : undefined
  const open = (next: BetweenBox | ThereBox | undefined) => {
    if ((next === 'remove') !== removing) onRemoving(next === 'remove')
    setOpened({ at, ...(next && next !== 'remove' ? { box: next } : {}) })
  }
  const { bots, coming, load } = useDeviceBots(view.inside === 'on' && can('bots.forDevice.get') ? node : undefined, policy?.bots)
  return (
    <>
      <Duo ways={view.ways.length} stale={stale}>
        {ask ? (
          <AskCard key={ask.request} ask={ask} phone={view.phone} />
        ) : (
          <HereCard
            view={view}
            shown={shown.page}
            onShow={(next) => setHome({ ...shown, page: next })}
            bots={view.bots?.list ?? bots ?? undefined}
            botsComing={coming}
            reloadBots={() => void load()}
            onActivity={can('bridge.activity') ? () => setHome({ ...shown, activity: !shown.activity }) : undefined}
            onWorksOnThreads={onWorksOnThreads}
            note={note}
          />
        )}
        <Between
          key={node}
          view={view}
          box={box === 'details' || box === 'remove' ? undefined : box}
          onBox={open}
          diagnostics={diagnostics}
          onDiagnostics={setDiagnostics}
        />
        <ThereCard
          view={view}
          box={box === 'details' || box === 'remove' ? box : undefined}
          onBox={open}
          update={update?.button}
          version={update?.action}
          versionNote={update?.note}
          onRename={onRename && ((name) => onRename(node, name))}
          onUndoSetup={record && onUndoSetup ? () => onUndoSetup(record) : undefined}
        />
      </Duo>
      {!ask && shown.activity && <ActivityPanel key={node} view={view} onClose={() => setHome({ ...shown, activity: false })} />}
      {diagnostics && <DiagnosticsPanel view={view} onClose={() => setDiagnostics(false)} />}
    </>
  )
}

/** A device that isn't let in yet: the question on the left, what it said about itself on the right. */
export const AskView = ({ ask }: { ask: DeviceAsk }) => (
  <Duo ways={2}>
    {ask.letting ? <LettingCard ask={ask} /> : <AskCard key={ask.request} ask={ask} phone={ask.phone} />}
    <div className="dp-mid">
      <div className="dp-slot" role="status">
        <span className="dp-status-text">
          <Dot tone="ask" waiting />
          <span>{ask.letting === 'away' ? 'Waiting for it to come back' : ask.letting ? 'Letting it in…' : 'Waiting for you'}</span>
        </span>
      </div>
    </div>
    <AskingDevice ask={ask} />
  </Duo>
)
