import { useState, type CSSProperties, type ReactNode } from 'react'
import type { SshRecordView } from '../../../../shared/net/local'
import type { PersonRow } from '../../../../shared/people'
import { Between, type BetweenBox } from './Between'
import type { DeviceView } from './deviceView'
import { HereCard } from './HereCard'
import { usePage } from './pageApi'
import { changesWays } from './wayCalls'
import { DiagnosticsPanel } from './PairPanels'
import { ThereCard, type ThereBox } from './ThereCard'
import type { DeviceUpdate } from './useDeviceUpdates'

/** The two sides and what is between them, as tall as the ways they are joined by. */
export const Duo = ({ ways, stale, children }: { ways: number; stale?: boolean; children: ReactNode }) => (
  <div className={`dp-duo${stale ? ' stale' : ''}`} style={{ '--ways': Math.max(ways, 1) } as CSSProperties}>
    {children}
  </div>
)

/** A computer and one of its devices, face to face: whose it is, what the computer may do there, and how they connect between them. */
export function PairView({
  view,
  person,
  update,
  record,
  removing,
  onRemoving,
  onRename,
  onUndoSetup,
  stale
}: {
  view: DeviceView
  /** Whose it is, once that is said. */
  person?: PersonRow
  update?: DeviceUpdate
  /** Mousse set it up over SSH. */
  record?: SshRecordView
  /** Remove is open: other parts of the page open it too. */
  removing: boolean
  onRemoving: (open: boolean) => void
  onRename?: (node: string, name: string | undefined) => Promise<void>
  onUndoSetup?: (record: SshRecordView) => void
  /** The last answer of a computer that can't be reached now. */
  stale?: boolean
}) {
  const page = usePage()
  const { node } = view
  // Another device takes the same places, so everything travels there; what was open on the last one is not.
  const at = `${node}${view.state?.kind === 'no_way' ? ' no way' : ''}`
  const [opened, setOpened] = useState<{ at: string; box?: BetweenBox | ThereBox }>()
  const [diagnostics, setDiagnostics] = useState(false)
  // Nothing connects with every way off: the list to turn one on is the whole point then.
  const box = removing ? 'remove' : opened?.at === at ? opened.box : view.state?.kind === 'no_way' && changesWays(page) ? 'add' : undefined
  const open = (next: BetweenBox | ThereBox | undefined) => {
    if ((next === 'remove') !== removing) onRemoving(next === 'remove')
    setOpened({ at, ...(next && next !== 'remove' ? { box: next } : {}) })
  }
  return (
    <>
      <Duo ways={view.ways.length} stale={stale}>
        <HereCard key={`${node} here`} view={view} person={person} />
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
          mine={!!person && person.id === 'me'}
          box={box === 'details' || box === 'remove' ? box : undefined}
          onBox={open}
          update={update?.button}
          version={update?.action}
          versionNote={update?.note}
          onRename={onRename && ((name) => onRename(node, name))}
          onUndoSetup={record && onUndoSetup ? () => onUndoSetup(record) : undefined}
        />
      </Duo>
      {diagnostics && <DiagnosticsPanel view={view} onClose={() => setDiagnostics(false)} />}
    </>
  )
}
