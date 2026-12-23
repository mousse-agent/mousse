import { useState } from 'react'
import type { SshRecordView } from '../../../../shared/net/local'
import { Between } from './Between'
import type { DeviceAsk } from './asks'
import type { DeviceView } from './deviceView'
import { AskCard, HereCard, LettingCard, type PanelId } from './HereCard'
import { ActivityPanel, BotsPanel, DetailsPanel, ExactPanel } from './PairPanels'
import { Dot } from './parts'
import { AskingDevice, ThereCard } from './ThereCard'
import type { DeviceUpdate } from './useDeviceUpdates'
import { useDeviceBots } from './useDeviceBots'

/** This computer and one device, face to face: what each may do on the other, and how they connect between them. */
export function PairView({
  view,
  ask,
  update,
  record,
  onRename,
  onUndoSetup,
  onWorksOnThreads
}: {
  view: DeviceView
  /** It wants to use this computer too, and waits for a yes. */
  ask?: DeviceAsk
  update: DeviceUpdate
  /** Mousse set it up over SSH. */
  record?: SshRecordView
  onRename: (node: string, name: string | undefined) => Promise<void>
  onUndoSetup: (record: SshRecordView) => void
  onWorksOnThreads?: (on: boolean) => void
}) {
  const [panel, setPanel] = useState<PanelId>()
  const close = () => setPanel(undefined)
  const { policy, node } = view
  const { bots, load } = useDeviceBots(view.inside === 'on' ? node : undefined, policy?.bots)
  return (
    <div className="dp-pair">
      {ask ? <AskCard key={ask.request} ask={ask} phone={view.phone} /> : <HereCard view={view} panel={panel} onPanel={setPanel} bots={bots ?? undefined} onWorksOnThreads={onWorksOnThreads} />}
      <Between view={view} />
      <ThereCard view={view} panel={panel} onPanel={setPanel} update={update.button} />
      {!ask && panel === 'activity' && <ActivityPanel view={view} onClose={close} />}
      {!ask && panel === 'exact' && policy && <ExactPanel view={view} policy={policy} onClose={close} />}
      {!ask && panel === 'bots' && bots && <BotsPanel view={view} bots={bots} reload={() => void load()} onClose={close} />}
      {panel === 'details' && (
        <DetailsPanel
          view={view}
          version={update.action}
          versionNote={update.note}
          onRename={(name) => onRename(node, name)}
          onUndoSetup={record ? () => onUndoSetup(record) : undefined}
          onClose={close}
        />
      )}
    </div>
  )
}

/** A device that isn't let in yet: the question on the left, what it said about itself on the right. */
export const AskView = ({ ask }: { ask: DeviceAsk }) => (
  <div className="dp-pair">
    {ask.letting ? <LettingCard ask={ask} /> : <AskCard key={ask.request} ask={ask} phone={ask.phone} />}
    <div className="dp-between">
      <div className="dp-status" role="status">
        <span>
          <Dot tone="ask" waiting />
          {ask.letting === 'away' ? 'Waiting for it to come back' : ask.letting ? 'Letting it in…' : 'Waiting for you'}
        </span>
      </div>
    </div>
    <AskingDevice ask={ask} />
  </div>
)
