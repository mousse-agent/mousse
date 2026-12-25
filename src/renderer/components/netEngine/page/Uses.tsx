import type { ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AccessAsk, AccessThere } from '../../../../shared/netEngine/deviceAccess'
import type { AskedLevel, Level as AccessLevel } from '../../../../shared/people'
import { useBotsStore } from '../../../stores/botsStore'
import { Select } from '../../ui/Select'
import { ACCESS_OPTIONS, accessThereWords, levelName } from './accessWords'
import type { DeviceView } from './deviceView'
import { usePage } from './pageApi'
import { Faces, Line, TextButton } from './parts'
import { offThere, useAccessThere } from './useAccessThere'

/** What this computer may do on another one, which that one decides: asked for here, given there. */
export function Uses({ view }: { view: DeviceView }) {
  const there = view.engine?.access.there
  if (there) return <Level view={view} there={there} />
  return view.legacy ? <LegacyUses view={view} /> : null
}

/** The bots of the other computer that this one can use. */
function Bots({ view }: { view: DeviceView }) {
  const bots = useBotsStore(useShallow((state) => state.bots.filter((bot) => bot.lives?.node === view.node)))
  return (
    <Line label="Bots" title={`${view.name} decides which of its bots you can use`}>
      {bots.length ? <Faces bots={bots} /> : <b>None</b>}
    </Line>
  )
}

/** The level as far as it is known, whatever stands in the way of using it now. */
const levelOf = (there: AccessThere): AccessLevel | undefined =>
  there.kind === 'level' ? there.level : there.kind === 'offline' || there.kind === 'reading' ? there.last : undefined

function Level({ view, there }: { view: DeviceView; there: AccessThere }) {
  const page = usePage()
  const { name, node } = view
  const asked = there.ask.state !== 'none' && (
    <Asked name={name} ask={there.ask} away={there.kind === 'offline'} onEnd={() => void page.act('netEngine.access.cancel', { node })} />
  )
  // What stands in the way of the pairing itself is said between the two cards.
  if (there.kind === 'unavailable' && there.why === 'link') return asked && <div className="dp-uses">{asked}</div>
  if (there.kind === 'unavailable')
    return <Nothing words={`${name} added this computer over SSH. That lets it use this one, not the other way round.`}>{asked}</Nothing>

  const level = levelOf(there)
  const words = there.ask.state === 'none' ? hint(name, there, level) : undefined
  return (
    <div className="dp-uses">
      <Line big={level === 'off'} label={level === 'off' ? 'No access' : 'Access'} title={level === 'off' ? undefined : `${name} decides this`}>
        {there.kind === 'level' && there.ask.state !== 'waiting' && there.raise.length > 0 ? (
          <Select<AskedLevel>
            size="small"
            align="end"
            className="dp-select"
            ariaLabel={`Your access to ${name}`}
            value={there.level === 'off' ? undefined : there.level}
            placeholder="Ask for…"
            options={ACCESS_OPTIONS.flatMap((option) =>
              option.value === there.level ? [option] : there.raise.includes(option.value) ? [{ ...option, group: `Ask ${name} for` }] : []
            )}
            disabled={page.busy}
            onChange={(next) => void (next !== there.level && page.act('netEngine.access.ask', { node, level: next }))}
          />
        ) : (
          level !== 'off' && (
            <b className={there.kind === 'level' ? undefined : 'dp-muted'}>
              {level ? levelName(level) : there.kind === 'reading' ? 'Checking…' : 'Not known yet'}
            </b>
          )
        )}
      </Line>
      {asked}
      {words && <p className="dp-muted">{words}</p>}
      {level && level !== 'off' && <Bots view={view} />}
    </div>
  )
}

/** What to know about a level with no request open. */
function hint(name: string, there: AccessThere, level: AccessLevel | undefined): string | undefined {
  if (there.kind === 'offline') return level === undefined ? `It shows once ${name} is connected.` : level === 'off' ? `${name} isn’t connected right now.` : undefined
  if (there.kind !== 'level' || level !== 'off') return undefined
  return there.raise.length ? `Someone has to say yes on ${name}.` : `${name} can’t be asked right now.`
}

/** The request to that computer's owner: open, or how it ended until this owner has read it. */
function Asked({ name, ask, away, onEnd }: { name: string; ask: Exclude<AccessAsk, { state: 'none' }>; away: boolean; onEnd: () => void }) {
  const page = usePage()
  const level = `“${levelName(ask.level)}”`
  const words = {
    waiting: away ? `Asked for ${level}. ${name} isn’t connected right now.` : `Asked for ${level}. Someone has to say yes on ${name}.`,
    declined: `${name} said no to ${level}.`,
    expired: `No one on ${name} answered about ${level}.`
  }
  return (
    <div className="dp-asked" role="status">
      <p className="dp-muted">
        {words[ask.state]}
      </p>
      <TextButton title={ask.state === 'waiting' ? 'Takes the request back' : undefined} disabled={page.busy} onClick={onEnd}>
        {ask.state === 'waiting' ? 'Cancel' : 'OK'}
      </TextButton>
    </div>
  )
}

const Nothing = ({ words, children }: { words: string; children?: ReactNode }) => (
  <div className="dp-uses">
    <Line big label="No access" />
    <p className="dp-muted">{words}</p>
    {children}
  </div>
)

/** A computer of the old networking, which knows no requests: what it says this one may do there. */
function LegacyUses({ view }: { view: DeviceView }) {
  const { name, node } = view
  const there = useAccessThere(view.online ? node : undefined)
  const words = accessThereWords(there)
  if (offThere(there)) return <Nothing words={`${name} turned it off. It can be turned on there.`} />
  return (
    <div className="dp-uses">
      {words && (
        <>
          <Line label="Access" title={`${name} decides this`}>
            <b>
              {words}
            </b>
          </Line>
          <Bots view={view} />
        </>
      )}
      <p className="dp-muted">{view.removable ? 'Remove it to stop using it.' : 'Remove it on the computer that paired it to stop using it.'}</p>
    </div>
  )
}
