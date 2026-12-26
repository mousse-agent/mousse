import type { ReactNode } from 'react'
import type { PersonRow } from '../../../../shared/people'
import { ArrowUp, Info, Trash2, Unlink } from '../../../lib/icons'
import { isMe } from '../../../lib/people'
import type { DeviceView } from './deviceView'
import { asksWhose, DetailsBox, hasDetails, type VersionAction } from './DetailsBox'
import { MousseMark } from './marks'
import { usePage } from './pageApi'
import { IconButton, Popup, Side, SideName, TextButton } from './parts'
import { RemoveBox } from './RemoveCard'
import { Uses } from './Uses'

/** What can be open at the device's own card. */
export type ThereBox = 'details' | 'remove'

const shapeOf = (view: Pick<DeviceView, 'phone' | 'tablet'>) => (view.phone ? (view.tablet ? 'tablet' : 'phone') : undefined)

/** The mark of a device on the Mousse ID: small beside a computer's name, large on a phone. */
const OnAccount = () => (
  <span role="img" aria-label="On the Mousse ID" title="On the Mousse ID">
    <MousseMark size={34} />
  </span>
)

/**
 * Details and Remove (Unlink, for a device of the Mousse ID): icons beside a computer's name, small labels under a
 * phone. What they open lies over the page.
 */
function Manage({ view, whose, box, onBox, children }: { view: DeviceView; /** Its details say whose it is. */ whose: boolean; box?: ThereBox; onBox: (box: ThereBox | undefined) => void; children?: ReactNode }) {
  const { name, phone, fromAccount, removable } = view
  const verb = fromAccount ? 'Unlink' : 'Remove'
  const rename = usePage().can('bridge.nickname')
  return (
    <>
      {(whose || hasDetails(view, rename)) && (
        <IconButton label={`About ${name}`} opens open={box === 'details'} onClick={() => onBox(box === 'details' ? undefined : 'details')}>
          <Info size={14} />
          {phone && <span>Details</span>}
        </IconButton>
      )}
      {removable && (
        <IconButton label={`${verb} ${name}…`} opens open={box === 'remove'} danger onClick={() => onBox(box === 'remove' ? undefined : 'remove')}>
          {fromAccount ? <Unlink size={14} /> : <Trash2 size={14} />}
          {phone && <span>{verb}</span>}
        </IconButton>
      )}
      {children}
    </>
  )
}

/** The right side: the device, in its own shape, and what this computer can do on it. The device decides that, so nothing here edits it. */
export function ThereCard({
  view,
  person,
  box,
  onBox,
  update,
  version,
  versionNote,
  onRename,
  onUndoSetup
}: {
  view: DeviceView
  /** Whose it is, once that is said. */
  person?: PersonRow
  box?: ThereBox
  onBox: (box: ThereBox | undefined) => void
  /** Update, beside a version that is behind. */
  update?: { title: string; run: () => void }
  /** What can be done about its version, and where, as its details say it. */
  version?: VersionAction
  versionNote?: string
  onRename?: (name: string | undefined) => Promise<void>
  onUndoSetup?: () => void
}) {
  const page = usePage()
  const { name, phone, outside } = view
  // Just let in and not connected yet: whether it is a phone or a computer is for it to say, or for the Mousse ID.
  const unmet =
    !phone && !view.fromAccount && view.engine?.access.there?.kind === 'offline' && outside === 'never' && !view.platform && !view.version
  const words = [view.platform, view.version && (phone ? view.version : `Mousse ${view.version}`)].filter((word): word is string => !!word)
  const sub: ReactNode = view.behind ? (
    <>
      <span className="dp-warn" title={view.versionDetail}>
        {view.behind}
      </span>
      {update && (
        <TextButton className="accent dp-update" title={update.title} disabled={page.busy} onClick={update.run}>
          <ArrowUp size={12} aria-hidden="true" /> Update
        </TextButton>
      )}
    </>
  ) : phone && words.length ? (
    words.map((word) => (
      <span key={word} title={view.versionDetail}>
        {word}
      </span>
    ))
  ) : (
    <span title={view.versionDetail}>{words.join(' · ') || (phone ? 'Phone' : unmet ? 'Not connected yet' : 'Computer')}</span>
  )
  const close = () => onBox(undefined)
  const whose = asksWhose(view, person) && !!page.people?.mayChange
  return (
    <Side
      id="there"
      label={phone ? name : `What ${page.place.node ? page.place.name : 'you'} can do on ${name}`}
      shape={shapeOf(view)}
      node={view.node}
      manage={
        <Manage view={view} whose={whose} box={box} onBox={onBox}>
          {box === 'details' && (
            <Popup label={`About ${name}`} end onClose={close}>
              <DetailsBox view={view} person={whose ? person : undefined} version={version} versionNote={versionNote} onRename={onRename} onUndoSetup={onUndoSetup} />
            </Popup>
          )}
          {box === 'remove' && (
            <Popup label={`${view.fromAccount ? 'Unlink' : 'Remove'} ${name}`} end onClose={close}>
              <RemoveBox view={view} onClose={close} />
            </Popup>
          )}
        </Manage>
      }
    >
      <SideName name={name} mark={view.onAccount && <OnAccount />} sub={sub} />
      {!phone && !unmet && <Uses view={view} mine={!!person && isMe(person.id)} />}
    </Side>
  )
}
