import type { ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AccessAsk, AccessThere } from '../../../../shared/netEngine/deviceAccess'
import type { AskedLevel } from '../../../../shared/access'
import { LEVEL_WORDS } from '../../../lib/access'
import { useBotsStore } from '../../../stores/botsStore'
import type { DeviceView } from './deviceView'
import { askable, levelOnOld, levelThere } from '../../../lib/levelThere'
import { usePage, type PageCall } from './pageApi'
import { Faces, Line, TextButton } from './parts'
import { useAccessThere } from './useAccessThere'

/** What the computer whose page it is may do on another one, which only that one decides; more is asked for here. */
export function Uses({ view }: { view: DeviceView }) {
  const there = view.engine?.access.there
  if (there) return <Level view={view} there={there} />
  return view.legacy ? <OldUses view={view} /> : null
}

/** The bots of the other computer that this one can use; what another computer can use is between those two. */
function Bots({ view }: { view: DeviceView }) {
  const { place } = usePage()
  const bots = useBotsStore(useShallow((state) => state.bots.filter((bot) => bot.lives?.node === view.node)))
  return bots.length && !place.node ? (
    <Line label="Bots">
      <Faces bots={bots} />
    </Line>
  ) : null
}

function Level({ view, there }: { view: DeviceView; there: AccessThere }) {
  const page = usePage()
  const { place } = page
  const label = place.node ? `${place.name}’s access` : 'Your access'
  const { name, node } = view
  /** The request for `level` there, or without one to take it back. That computer makes it itself when this is its page from afar. */
  const call = (level?: AskedLevel): PageCall =>
    place.node
      ? { method: 'devices.ask', params: { node: place.node, device: node, ...(level ? { level } : {}) } }
      : level
        ? { method: 'netEngine.access.ask', params: { node, level } }
        : { method: 'netEngine.access.cancel', params: { node } }
  const act = ({ method, params }: PageCall) => void page.act(method, params)
  const asked = there.ask.state !== 'none' && (
    <Asked name={name} ask={there.ask} away={there.kind === 'offline'} onEnd={page.can(call().method) ? () => act(call()) : undefined} />
  )
  // What stands in the way of the pairing itself is said between the two cards.
  if (there.kind === 'unavailable' && there.why === 'link') return asked && <div className="dp-uses">{asked}</div>
  if (there.kind === 'unavailable')
    return (
      <div className="dp-uses">
        <Line label={label}>
          <b>{LEVEL_WORDS.off}</b>
        </Line>
        <p className="dp-muted">It added {place.name} over SSH, so only it uses {place.node ? place.name : 'this one'}.</p>
        {asked}
      </div>
    )
  const level = levelThere(there)
  const more = there.ask.state === 'none' && page.can(call('full').method) ? askable(there) : []
  return (
    <div className="dp-uses">
      <Line label={label} title={`${name} decides this`}>
        <b className={there.kind === 'level' ? undefined : 'dp-muted'}>{level ? LEVEL_WORDS[level] : there.kind === 'reading' ? 'Checking…' : 'Not known yet'}</b>
      </Line>
      {asked}
      {more.length > 0 && (
        <span className="dp-actions end">
          {more.map((wanted) => (
            <AskFor key={wanted} level={wanted} disabled={page.busy} onAsk={() => act(call(wanted))} />
          ))}
        </span>
      )}
      {level && level !== 'off' && <Bots view={view} />}
    </div>
  )
}

const AskFor = ({ level, disabled, onAsk }: { level: AskedLevel; disabled: boolean; onAsk: () => void }) => (
  <button type="button" className="settings-btn" disabled={disabled} onClick={onAsk}>
    Ask for {LEVEL_WORDS[level]}
  </button>
)

/** The request to that computer's owner: open, or how it ended until this owner has read it. */
function Asked({ name, ask, away, onEnd }: { name: string; ask: Exclude<AccessAsk, { state: 'none' }>; away: boolean; onEnd?: () => void }): ReactNode {
  const page = usePage()
  const level = LEVEL_WORDS[ask.level]
  const words = {
    waiting: away ? `Asked for ${level}. ${name} isn’t connected right now.` : `Asked for ${level}. Someone has to say yes on ${name}.`,
    declined: `${name} said no to ${level}.`,
    expired: `No one on ${name} answered about ${level}.`
  }
  return (
    <div className="dp-asked" role="status">
      <p className="dp-muted">{words[ask.state]}</p>
      {onEnd && (
        <TextButton title={ask.state === 'waiting' ? 'Takes the request back' : undefined} disabled={page.busy} onClick={onEnd}>
          {ask.state === 'waiting' ? 'Cancel' : 'OK'}
        </TextButton>
      )}
    </div>
  )
}

/** A computer of the older network, which knows no requests: what it says this one may do there. */
function OldUses({ view }: { view: DeviceView }) {
  const level = levelOnOld(useAccessThere(view.online ? view.node : undefined))
  return level ? (
    <div className="dp-uses">
      <Line label="Your access" title={`${view.name} decides this`}>
        <b>{LEVEL_WORDS[level]}</b>
      </Line>
      {level !== 'off' && <Bots view={view} />}
    </div>
  ) : null
}
