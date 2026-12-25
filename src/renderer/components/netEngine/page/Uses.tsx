import { useState, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AccessAsk, AccessLevel, AccessLevelNow, AccessThere } from '../../../../shared/netEngine/deviceAccess'
import { isAccessPresetId } from '../../../../shared/net/accessPresets'
import { useBotsStore } from '../../../stores/botsStore'
import { Select, type SelectOption } from '../../ui/Select'
import { accessThereWords, levelName, levelsInOrder } from './accessWords'
import type { DeviceView } from './deviceView'
import { usePage } from './pageApi'
import { deliberate, Faces, Line, TextButton } from './parts'
import { offThere, useAccessThere } from './useAccessThere'

/** What this computer may do on another one, which that one decides: asked for here, given up here, given there. */
export function Uses({ view }: { view: DeviceView }) {
  const there = view.engine?.access.there
  if (there) return <Level view={view} there={there} />
  return view.legacy ? <LegacyUses view={view} /> : null
}

/** The bots of the other computer that this one can use. */
function Bots({ view }: { view: DeviceView }) {
  const page = usePage()
  const bots = useBotsStore(useShallow((state) => state.bots.filter((bot) => bot.lives?.node === view.node)))
  // Which of them another computer can use is between those two.
  if (page.place.other) return null
  return (
    <Line label="Bots" title={`${view.name} decides which of its bots you can use`}>
      {bots.length ? <Faces bots={bots} /> : <b>None</b>}
    </Line>
  )
}

/** The level as far as it is known, whatever stands in the way of using it now. */
const levelOf = (there: AccessThere): AccessLevelNow | undefined =>
  there.kind === 'level' ? there.level : there.kind === 'offline' || there.kind === 'reading' ? there.last : undefined

function Level({ view, there }: { view: DeviceView; there: AccessThere }) {
  const page = usePage()
  const { name, node } = view
  const { place } = page
  const raise = there.kind === 'level' && page.can('netEngine.access.ask') ? there.raise : []
  const lowers = there.kind === 'level' && page.can('netEngine.access.lower') ? there.lower : []
  const [picked, setPicked] = useState<{ node: string; level: AccessLevel }>()
  const asked = there.ask.state !== 'none' && (
    <Asked name={name} ask={there.ask} away={there.kind === 'offline'} onEnd={page.can('netEngine.access.cancel') ? () => void page.act('netEngine.access.cancel', { node }) : undefined} />
  )
  // What stands in the way of the pairing itself is said between the two cards.
  if (there.kind === 'unavailable' && there.why === 'link') return asked && <div className="dp-uses">{asked}</div>
  if (there.kind === 'unavailable')
    return <Nothing words={`${name} added ${place.name} over SSH. That lets it use ${place.other ? place.name : 'this one'}, not the other way round.`}>{asked}</Nothing>
  if (there.kind === 'off') return <Nothing words={`No other computer can work on ${name} now. That’s turned on there.`}>{asked}</Nothing>

  const level = levelOf(there)
  // Only while it still is less than what this computer has.
  const lowering = there.kind === 'level' && picked?.node === node && there.lower.includes(picked.level) ? picked.level : undefined
  const pick = (next: AccessLevelNow) => {
    if (there.kind !== 'level') return
    if (isAccessPresetId(next) && there.raise.includes(next)) return void page.act('netEngine.access.ask', { node, level: next })
    if (next !== 'custom' && there.lower.includes(next)) setPicked({ node, level: next })
  }
  const lower = (to: AccessLevel) => {
    setPicked(undefined)
    void page.change(to === 'none' ? `You gave up your access to ${name}` : `Your access to ${name}: ${levelName(to)}`, {
      method: 'netEngine.access.lower',
      params: { node, level: to }
    })
  }
  const words = lowering ? undefined : there.ask.state === 'none' ? hint(name, there, level, page.can('netEngine.access.ask')) : undefined
  return (
    <div className="dp-uses">
      <Line big={level === 'none'} label={level === 'none' ? 'No access' : 'Access'} title={level === 'none' ? undefined : `${name} decides this`}>
        {there.kind === 'level' && there.ask.state !== 'waiting' && (raise.length > 0 || lowers.length > 0) ? (
          <Select<AccessLevelNow>
            size="small"
            align="end"
            className="dp-select"
            ariaLabel={`Your access to ${name}`}
            value={level === 'none' ? undefined : level}
            placeholder="Ask for…"
            options={options(name, there)}
            disabled={page.busy}
            onChange={pick}
          />
        ) : (
          level !== 'none' && (
            <b className={there.kind === 'level' ? undefined : 'dp-muted'}>
              {level ? levelName(level) : there.kind === 'reading' ? 'Checking…' : 'Not known yet'}
            </b>
          )
        )}
      </Line>
      {lowering && (
        <div className="dp-asked" data-mousse-decision="">
          <p className="dp-muted">
            {lowering === 'none' ? `Give up your access to ${name}?` : `Go down to “${levelName(lowering)}”?`} Only someone on {name} can raise it again.
          </p>
          <div className="dp-actions end">
            <button type="button" className="settings-btn" onClick={() => setPicked(undefined)}>
              Cancel
            </button>
            <button type="button" className="settings-btn danger" disabled={page.busy} onClick={deliberate(() => lower(lowering))}>
              {lowering === 'none' ? 'Give it up' : 'Go down'}
            </button>
          </div>
        </div>
      )}
      {!lowering && asked}
      {words && <p className="dp-muted">{words}</p>}
      {level && level !== 'none' && <Bots view={view} />}
    </div>
  )
}

/** The levels it can go to from the one it has: less at once, more once someone there says yes. */
function options(name: string, there: Extract<AccessThere, { kind: 'level' }>): SelectOption<AccessLevelNow>[] {
  const now: AccessLevelNow[] = there.level === 'none' ? [] : [there.level]
  return [
    ...levelsInOrder([...now, ...there.lower]).map((value) => ({ value, label: levelName(value), textValue: levelName(value) })),
    ...levelsInOrder(there.raise).map((value) => ({ value, label: levelName(value), textValue: levelName(value), group: `Ask ${name} for` }))
  ]
}

/** What to know about a level with no request open. */
function hint(name: string, there: AccessThere, level: AccessLevelNow | undefined, ask: boolean): string | undefined {
  if (there.kind === 'offline') return level === undefined ? `It shows once ${name} is connected.` : level === 'none' ? `${name} isn’t connected right now.` : undefined
  if (there.kind !== 'level' || level !== 'none' || !ask) return undefined
  return there.raise.length ? `Someone has to say yes on ${name}.` : `${name} can’t be asked right now.`
}

/** The request to that computer's owner: open, or how it ended until this owner has read it. */
function Asked({ name, ask, away, onEnd }: { name: string; ask: Exclude<AccessAsk, { state: 'none' }>; away: boolean; onEnd?: () => void }) {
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
      {onEnd && (
        <TextButton title={ask.state === 'waiting' ? 'Takes the request back' : undefined} disabled={page.busy} onClick={onEnd}>
          {ask.state === 'waiting' ? 'Cancel' : 'OK'}
        </TextButton>
      )}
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
