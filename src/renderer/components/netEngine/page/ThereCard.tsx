import type { ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ArrowUp, Info, Trash2, Unlink } from '../../../lib/icons'
import { useBotsStore } from '../../../stores/botsStore'
import { Switch } from '../../settings/SettingsRow'
import { accessThereWords } from './accessWords'
import type { DeviceAsk } from './asks'
import type { DeviceView } from './deviceView'
import { DetailsBox, type VersionAction } from './DetailsBox'
import { MousseMark } from './marks'
import { usePage } from './pageApi'
import { Faces, Fade, IconButton, Line, Popup, Side, SideName, TextButton } from './parts'
import { RemoveBox } from './RemoveCard'
import { offThere, useAccessThere } from './useAccessThere'

/** The line under "You can use it" while that is off: what turning it on does, or why it can't be turned on now. */
export function notUsedLine(view: DeviceView): string {
  const { name, outside, fromAccount } = view
  const other = view.engine?.other
  if (outside === 'asking') return fromAccount ? `Connecting. Someone may have to say yes on ${name}.` : `Someone has to say yes on ${name}.`
  if (other?.offer !== 'ask') return `${name} can’t be asked right now.`
  if (other.blocked) return `${name} isn’t connected right now.`
  if (other.asked === 'away') return `Couldn’t reach ${name}. Open Mousse on it and try again.`
  if (other.asked === 'expired') return `No one said yes on ${name}.`
  if (outside === 'stopped') return 'You stopped using it.'
  if (outside === 'refused') return fromAccount ? `${name} doesn’t let this computer in right now.` : `${name} said no.`
  return fromAccount ? `Someone may have to say yes on ${name}.` : `${name} is asked first.`
}

/** What can be open at the device's own card. */
export type ThereBox = 'details' | 'remove'

const shapeOf = (view: Pick<DeviceView, 'phone' | 'tablet'>) => (view.phone ? (view.tablet ? 'tablet' : 'phone') : undefined)

/** The mark of a device the Mousse ID brought: small beside a computer's name, large on a phone. */
const FromAccount = () => (
  <span role="img" aria-label="From your Mousse ID" title="From your Mousse ID">
    <MousseMark size={34} />
  </span>
)

/**
 * Details and Remove (Unlink, for a device of the Mousse ID): icons beside a computer's name, small labels under a
 * phone. What they open lies over the page.
 */
function Manage({ view, box, onBox, children }: { view: DeviceView; box?: ThereBox; onBox: (box: ThereBox | undefined) => void; children?: ReactNode }) {
  const { name, phone, fromAccount, removable } = view
  const verb = fromAccount ? 'Unlink' : 'Remove'
  return (
    <div className="dp-manage" data-box={box}>
      <IconButton label={`Name, version and ID of ${name}`} opens open={box === 'details'} move="there-details" onClick={() => onBox(box === 'details' ? undefined : 'details')}>
        <Info size={14} />
        {phone && <span>Details</span>}
      </IconButton>
      {removable && (
        <IconButton label={`${verb} ${name}…`} opens open={box === 'remove'} danger move="there-remove" onClick={() => onBox(box === 'remove' ? undefined : 'remove')}>
          {fromAccount ? <Unlink size={14} /> : <Trash2 size={14} />}
          {phone && <span>{verb}</span>}
        </IconButton>
      )}
      {children}
    </div>
  )
}

/** The right side: the device, in its own shape, and what this computer can do on it. The device decides that, so nothing here edits it. */
export function ThereCard({
  view,
  box,
  onBox,
  update,
  version,
  versionNote,
  onRename,
  onUndoSetup
}: {
  view: DeviceView
  box?: ThereBox
  onBox: (box: ThereBox | undefined) => void
  /** Update, beside a version that is behind. */
  update?: { title: string; run: () => void }
  /** What can be done about its version, and where, as its details say it. */
  version?: VersionAction
  versionNote?: string
  onRename: (name: string | undefined) => Promise<void>
  onUndoSetup?: () => void
}) {
  const page = usePage()
  const { name, phone, outside } = view
  // Just let in and not connected yet: whether it is a phone or a computer is for it to say, or for the Mousse ID.
  const unmet = !phone && !view.fromAccount && outside === 'never' && !view.platform && !view.version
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
    words.map((word) => <Fade key={word} text={word} title={view.versionDetail} />)
  ) : (
    <Fade text={words.join(' · ') || (phone ? 'Phone' : unmet ? 'Not connected yet' : 'Computer')} title={view.versionDetail} />
  )
  const close = () => onBox(undefined)
  return (
    <Side id="there" label={phone ? name : `What you can do on ${name}`} shape={shapeOf(view)} node={view.node}>
      <SideName id="there" name={name} mark={view.fromAccount && <FromAccount />} sub={sub} />
      {!phone && !unmet && <Uses view={view} />}
      <Manage view={view} box={box} onBox={onBox}>
        {box === 'details' && (
          <Popup label={`About ${name}`} end onClose={close}>
            <DetailsBox key={view.node} view={view} version={version} versionNote={versionNote} onRename={onRename} onUndoSetup={onUndoSetup} />
          </Popup>
        )}
        {box === 'remove' && (
          <Popup label={`${view.fromAccount ? 'Unlink' : 'Remove'} ${name}`} end onClose={close}>
            <RemoveBox key={view.node} view={view} onClose={close} />
          </Popup>
        )}
      </Manage>
    </Side>
  )
}

/** What this computer can do on another one: whether it uses it at all, and what that one allows. */
function Uses({ view }: { view: DeviceView }) {
  const page = usePage()
  const { name, node, outside } = view
  const there = useAccessThere(outside === 'on' && view.online ? node : undefined, view.online, `${view.engine?.accessSaid} ${view.engine?.listsError}`)
  const words = accessThereWords(there)
  const off = offThere(there)
  const bots = useBotsStore(useShallow((state) => state.bots.filter((bot) => bot.lives?.node === node)))
  const flip = (next: boolean) => {
    if (next) return void page.act('netEngine.access.ask', { node })
    // This was the only direction: there is nothing left to keep, so it is a Remove.
    if (view.inside === 'never') return page.remove(node)
    void page.change(`You stopped using ${name}`, { method: 'netEngine.remove', params: { node, direction: 'out' } })
  }
  const other = view.engine?.other
  return (
    <div className="dp-uses">
      <Line big label="You can use it" title={off ? `Turned off on ${name}` : undefined}>
        {outside === 'asking' ? (
          <span className="dp-value">
            <span className="dp-muted">Asking…</span>
            <TextButton title="Takes the request back" disabled={page.busy} onClick={() => void page.act('netEngine.access.cancel', { node })}>
              Cancel
            </TextButton>
          </span>
        ) : (
          <Switch
            checked={outside === 'on' && !off}
            label={`You can use ${name}`}
            disabled={page.busy || off || !!view.legacy || (outside !== 'on' && (other?.offer !== 'ask' || !!other.blocked))}
            onChange={flip}
          />
        )}
      </Line>
      {off ? (
        <p className="dp-muted">{name} turned this off. It can be turned on there.</p>
      ) : outside === 'on' ? (
        <>
          {words && (
            <>
              <Line label="Access" title={`${name} decides this`}>
                <b>{words}</b>
              </Line>
              <Line label="Bots" title={`${name} decides which of its bots you can use`}>
                {bots.length ? <Faces of="there" bots={bots} /> : <b>None</b>}
              </Line>
            </>
          )}
          {view.legacy && <p className="dp-muted">{view.removable ? 'Remove it to stop using it.' : 'Remove it on the computer that paired it to stop using it.'}</p>}
        </>
      ) : (
        <p className="dp-muted">{notUsedLine(view)}</p>
      )}
    </div>
  )
}

/** The right side of a device that isn't let in yet: only what it said about itself. */
export const AskingDevice = ({ ask }: { ask: DeviceAsk }) => (
  <Side id="there" label={ask.name} shape={ask.phone ? 'phone' : undefined}>
    <SideName id="there" name={ask.name} mark={ask.kind === 'account' && <FromAccount />} sub={<Fade text={ask.platform ?? 'Not let in yet'} />} />
    <div className="dp-said">
      {ask.shortId && (
        <p title="It shows the same one, so you can tell it’s yours.">
          <span className="dp-muted">ID</span> <code>{ask.shortId}</code>
        </p>
      )}
      <p className="dp-muted">{ask.kind === 'account' ? 'It signed in with your Mousse ID.' : 'It used a code or link from this computer.'}</p>
    </div>
  </Side>
)
