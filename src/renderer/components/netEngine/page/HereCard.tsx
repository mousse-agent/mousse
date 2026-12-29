import { useState, type ReactNode } from 'react'
import type { AccessRow, DeviceBotSummary } from '../../../../shared/access'
import { ChevronLeft, ChevronRight } from '../../../lib/icons'
import { Switch } from '../../settings/SettingsRow'
import type { DeviceView } from './deviceView'
import { DeviceIcon } from './marks'
import { DeviceMode } from './Mode'
import { usePage } from './pageApi'
import type { Place } from './place'
import { CardHead, Face, Faces, IconButton, Line, Side, SideName, TextButton } from './parts'
import { shortVersion } from './versions'

const useAbout = () => {
  const { platform, current } = usePage()
  return [platform, current && `Mousse ${shortVersion(current)}`].filter(Boolean).join(' · ')
}

/** The top of this computer's card in Add a device. */
export const ThisComputerHead = ({ children }: { children?: ReactNode }) => (
  <CardHead icon={<DeviceIcon phone={false} size={17} />} name="This computer" sub={useAbout()}>
    {children}
  </CardHead>
)

/** Why the mode of a device that doesn't use this computer can't be changed now (`AccessHere.change`). */
const cannot = ({ node, name }: Place) => ({
  now: undefined,
  offline: 'It needs to be connected first.',
  link: 'It needs pairing first.',
  one_way: `You added it over SSH, so only ${node ? `${name} uses` : 'you use'} it.`
})

/** The left card: the computer whose page it is, and what the device may do on it. The card stays; what it says of a device is new. */
export function HereCard({ view, row }: { view: DeviceView; row?: AccessRow }) {
  const { place, can, access } = usePage()
  const { node, behind, engine } = view
  const [sub, setSub] = useState<{ node: string; page: 'bots' }>()
  const here = engine?.access.here
  const why = here && cannot(place)[here.change]
  const level = here?.level ?? row?.level
  const bots = access?.bots
  const about = useAbout()
  const showBots = level === 'full' && !!bots?.length && !!row
  const botsOpen = showBots && sub?.node === node && sub.page === 'bots'
  const givenIds = new Set(row?.bots?.on ?? [])
  const given = bots?.filter((bot) => givenIds.has(bot.botId)) ?? []

  if (botsOpen && bots && row) {
    return (
      <Side id="here" label={place.start}>
        <BotsPage row={row} bots={bots} givenIds={givenIds} onBack={() => setSub(undefined)} />
      </Side>
    )
  }

  return (
    <Side id="here" label={place.start}>
      <SideName name={place.start} sub={about} />
      <div key={node} className="dp-uses">
        {row && <DeviceMode row={row} now={row.fresh && !why ? {} : { level, projects: row.projects }} fixed={!!why || !can('deviceAccess.set')} />}
        {showBots && (
          <Line label="Bots">
            <button
              type="button"
              className="dp-open"
              title={`${given.length} of ${bots.length} bots`}
              aria-label={`Bots ${row.name} can use: ${given.length} of ${bots.length}`}
              onClick={() => setSub({ node, page: 'bots' })}
            >
              {given.length ? <Faces bots={given.map((bot) => ({ id: bot.botId, look: bot.look }))} /> : <span>None</span>}
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </Line>
        )}
        {why && <p className="dp-muted">{why}</p>}
        {here?.unused && <p className="dp-muted">It doesn’t use {place.name} yet{behind ? ': it needs an update first' : ''}.</p>}
      </div>
    </Side>
  )
}

/** Which of this computer's bots a Full device can use, one switch each. */
function BotsPage({ row, bots, givenIds, onBack }: { row: AccessRow; bots: readonly DeviceBotSummary[]; givenIds: ReadonlySet<string>; onBack: () => void }) {
  const page = usePage()
  const { place: { node: target } } = page
  const on = bots.filter((bot) => givenIds.has(bot.botId)).map((bot) => bot.botId)
  const scope = bots.map((bot) => bot.botId)
  const at = target ? { node: target } : {}
  const set = (botIds: string[], message: string) =>
    void page.change(
      message,
      { method: 'deviceAccess.setBots', params: { ...at, device: row.device, botIds, scope } },
      { method: 'deviceAccess.setBots', params: { ...at, device: row.device, botIds: on, scope } }
    )
  const all = on.length === bots.length
  const fixed = page.busy || !page.can('deviceAccess.setBots') || !!row.caller
  return (
    <div className="dp-bots-view">
      <div className="dp-bots-head">
        <IconButton label="Back" onClick={onBack}>
          <ChevronLeft size={14} aria-hidden="true" />
        </IconButton>
        <span className="dp-head-text">
          <b>Bots</b>
          <small>for {row.name}</small>
        </span>
        <TextButton
          disabled={fixed}
          title={row.caller ? 'A computer can’t change which of these bots it can reach itself.' : undefined}
          onClick={() =>
            all
              ? set([], `${row.name} can’t use your bots`)
              : set(scope, `${row.name} can use all your bots`)
          }
        >
          {all ? 'All off' : 'All on'}
        </TextButton>
      </div>
      <div className="dp-bots">
        {bots.map((bot) => {
          const checked = givenIds.has(bot.botId)
          return (
            <div key={bot.botId} className={`dp-line dp-bot${checked ? '' : ' off'}`}>
              <Face look={bot.look} size={24} />
              <span className="dp-bot-name">
                <b title={bot.name}>{bot.name}</b>
                {bot.every && <small>On all Full devices</small>}
              </span>
              <Switch
                checked={checked}
                label={`${row.name} can use ${bot.name}`}
                disabled={fixed}
                onChange={(next) =>
                  set(
                    next ? [...on, bot.botId] : on.filter((id) => id !== bot.botId),
                    `${row.name} ${next ? 'can' : 'can’t'} use ${bot.name}`
                  )
                }
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}
