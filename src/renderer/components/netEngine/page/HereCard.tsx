import { Fragment, useState, type ReactNode } from 'react'
import { ME } from '../../../../shared/accessByPerson'
import type { AskedLevel, Level, Whose } from '../../../../shared/people'
import { WORKS_ON_THREADS } from '../../../lib/netDevices'
import { ChevronRight, Settings } from '../../../lib/icons'
import { Switch } from '../../settings/SettingsRow'
import { Select } from '../../ui/Select'
import { useShownInvitation } from '../inviteAsks'
import { ACCESS_OPTIONS, accessChoice, asksForWords, asSomebody, levelName } from './accessWords'
import { answerCall, DEFAULT_ANSWER, firstAnswer, type AskAnswer, type DeviceAsk } from './asks'
import type { DeviceView } from './deviceView'
import { DeviceIcon } from './marks'
import { usePage, type PageCall } from './pageApi'
import { CardHead, Face, Faces, IconButton, Line, PageHead, Side, TextButton } from './parts'
import { SET_DEVICE_BOTS, type DeviceBot } from './useDeviceBots'
import { shortVersion } from './versions'

/** What this computer's card shows: everything a device may do here in short, or its bots one by one. */
export type HerePage = 'home' | 'bots'

const SELECT = 'dp-select'

/** Why a device that was never let in can't be let in now (`AccessHere.change`). */
const cannotWords = {
  now: (name: string) => name,
  offline: (name: string) => `${name} needs to be connected first.`,
  link: (name: string) => `${name} needs pairing first.`,
  one_way: (name: string) => `You added ${name} over SSH. That lets you use it, not the other way round.`
}

/** Under the switch while it is off. */
const offWords = ({ engine }: DeviceView): string =>
  engine?.access.here.change === 'one_way' ? 'It can’t do anything here: only you use it.' : 'It can’t do anything here.'

/** Its access is on and it isn't using it. One let in starts by itself, unless its Mousse is too old for that. */
const unusedWords = ({ name, behind }: DeviceView): string =>
  behind ? `${name} doesn’t use this computer yet. It needs an update first.` : `${name} doesn’t use this computer yet. If it stays like this, update Mousse on ${name}.`

const ThisHead = ({ children }: { children?: ReactNode }) => {
  const { platform, current } = usePage()
  const sub = [platform, current && `Mousse ${shortVersion(current)}`].filter(Boolean).join(' · ')
  return (
    <div className="dp-page-head">
      <span className="dp-head-text">
        <b>This computer</b>
        {sub && <small title={sub}>{sub}</small>}
      </span>
      {children}
    </div>
  )
}

/** The top of this computer's card in Add a device. */
export const ThisComputerHead = ({ children }: { children?: ReactNode }) => {
  const { platform, current } = usePage()
  return (
    <CardHead icon={<DeviceIcon phone={false} size={17} />} name="This computer" sub={[platform, current && `Mousse ${shortVersion(current)}`].filter(Boolean).join(' · ')}>
      {children}
    </CardHead>
  )
}

/** The left card: this computer, and what the device may do on it. Everything here is this owner's to change. */
export function HereCard({
  view,
  shown,
  onShow,
  bots,
  botsComing,
  reloadBots,
  onActivity,
  onWorksOnThreads
}: {
  view: DeviceView
  shown: HerePage
  onShow: (page: HerePage) => void
  /** This computer's bots as the device gets them; none while they aren't read, or there are none. */
  bots?: readonly DeviceBot[]
  /** They are being read: their row keeps its place. */
  botsComing?: boolean
  reloadBots?: () => void
  /** Shows what the device did here lately. */
  onActivity?: () => void
  /** A device of the old networking: its "Works on threads", where this computer can give it. */
  onWorksOnThreads?: (on: boolean) => void
}) {
  const { name } = view
  const at: HerePage = !view.inside || !view.policy || (shown === 'bots' && !bots?.length) ? 'home' : shown
  const home = () => onShow('home')
  return (
    <Side id="here" label={`What ${name} can do on this computer`}>
      <div key={at} className="dp-page">
        {at === 'bots' ? (
          <BotsPage view={view} bots={bots!} reload={() => reloadBots?.()} onBack={home} />
        ) : (
          <HomePage view={view} bots={bots} botsComing={botsComing} onShow={onShow} onActivity={view.phone ? undefined : onActivity} onWorksOnThreads={onWorksOnThreads} />
        )}
      </div>
    </Side>
  )
}

function HomePage({
  view,
  bots,
  botsComing,
  onShow,
  onActivity,
  onWorksOnThreads
}: {
  view: DeviceView
  bots?: readonly DeviceBot[]
  botsComing?: boolean
  onShow: (page: HerePage) => void
  onActivity?: () => void
  onWorksOnThreads?: (on: boolean) => void
}) {
  const page = usePage()
  const { name, phone, policy, node } = view
  const here = view.engine?.access.here
  const on = view.inside
  const cannotLet = !on && here && here.change !== 'now' ? cannotWords[here.change](name) : undefined
  // Only a computer can be one this computer uses and never let in: a phone always is.
  const place = (whose: Whose): PageCall =>
    here && !phone && !on ? { method: 'netEngine.access.let', params: { node, whose } } : { method: 'people.place', params: { device: node, whose } }
  const set = (level: Level, message: string) =>
    void page.change(message, place(asSomebody(name, level)), {
      method: 'people.place',
      params: { device: node, whose: here?.person === ME ? ME : asSomebody(name, on && policy ? accessChoice(policy) : 'off') }
    })
  const given = bots?.filter((bot) => bot.on)
  return (
    <>
      <ThisHead>
        <IconButton label="Settings for this computer" onClick={() => page.thisComputer()}>
          <Settings size={15} />
        </IconButton>
      </ThisHead>
      {/* What another device may do is new content; this computer's head stays. */}
      <Fragment key={node}>
        <Line big label={`${name} can use it`} title={cannotLet ?? `${name} can use this computer`}>
          <Switch
            checked={on}
            label={`${name} can use this computer`}
            disabled={page.busy || !!cannotLet}
            onChange={(next) => (next ? set(DEFAULT_ANSWER, `${name} can use this computer`) : set('off', `${name} can’t use this computer any more`))}
          />
        </Line>
        {on && policy ? (
          <>
            {onWorksOnThreads && (
              <Line label="Works on threads" title="It opens and changes this computer’s threads.">
                <Switch
                  checked={!!view.legacy?.caps.includes(WORKS_ON_THREADS)}
                  label={`${name} works on threads here`}
                  disabled={page.busy}
                  onChange={onWorksOnThreads}
                />
              </Line>
            )}
            <Line label="Access">
              <Select<AskedLevel>
                size="small"
                align="end"
                className={SELECT}
                ariaLabel="Access"
                value={accessChoice(policy)}
                options={ACCESS_OPTIONS}
                disabled={page.busy}
                onChange={(level) => set(level, `${name}: ${levelName(level)}`)}
              />
            </Line>
            {here?.unused && <p className="dp-muted">{unusedWords(view)}</p>}
            {(botsComing || !!bots?.length) && (
              <Line label="Bots">
                {!!bots?.length && (
                  <button
                    type="button"
                    className="dp-open"
                    title={`${given!.length} of ${bots.length} bots`}
                    aria-label={`Bots ${name} can use: ${given!.length} of ${bots.length}`}
                    onClick={() => onShow('bots')}
                  >
                    {given!.length ? <Faces bots={given!.map((bot) => ({ id: bot.botId, look: bot.look }))} /> : <span>None</span>}
                    <ChevronRight size={13} aria-hidden="true" />
                  </button>
                )}
              </Line>
            )}
            {onActivity && (
              <button type="button" className="dp-line dp-goto" onClick={onActivity}>
                <span>What it did here</span>
                <ChevronRight size={13} aria-hidden="true" />
              </button>
            )}
          </>
        ) : (
          <p className="dp-muted">{offWords(view)}</p>
        )}
      </Fragment>
    </>
  )
}

/** Which of this computer's bots the device can use, one switch each. */
function BotsPage({ view, bots, reload, onBack }: { view: DeviceView; bots: readonly DeviceBot[]; reload: () => void; onBack: () => void }) {
  const page = usePage()
  const { node, name, policy } = view
  const on = bots.filter((bot) => bot.on).map((bot) => bot.botId)
  const set = (botIds: string[], message: string) =>
    void page
      .change(message, { method: SET_DEVICE_BOTS, params: { node, botIds } }, { method: SET_DEVICE_BOTS, params: { node, botIds: on } })
      .then(reload)
  const all = on.length === bots.length
  return (
    <>
      <PageHead title="Bots" sub={`for ${name}`} onBack={onBack}>
        <TextButton
          disabled={page.busy}
          onClick={() => (all ? set([], `${name} can’t use your bots`) : set(bots.map((bot) => bot.botId), `${name} can use all your bots`))}
        >
          {all ? 'All off' : 'All on'}
        </TextButton>
      </PageHead>
      <div
        className="dp-bots"
        title={policy && (policy.bots === 'full' ? 'It can also set these bots up and make new ones.' : 'It uses them once it has Full.')}
      >
        {bots.map((bot) => (
          <div key={bot.botId} className={`dp-line dp-bot${bot.on ? '' : ' off'}`}>
            <Face look={bot.look} size={24} />
            <span className="dp-bot-name">
              <b title={bot.name}>{bot.name}</b>
              {bot.every && <small>On all your devices</small>}
            </span>
            <Switch
              checked={bot.on}
              label={`${name} can use ${bot.name}`}
              disabled={page.busy}
              onChange={(next) => set(next ? [...on, bot.botId] : on.filter((id) => id !== bot.botId), `${name} ${next ? 'can' : 'can’t'} use ${bot.name}`)}
            />
          </div>
        ))}
      </div>
    </>
  )
}

/** The left card while a device waits for a yes: the question, what it would get, and the two answers. */
export function AskCard({ ask }: { ask: DeviceAsk }) {
  const page = usePage()
  // It is asked right here: no notification for it.
  useShownInvitation(ask.invitation)
  const [answer, setAnswer] = useState<AskAnswer>(firstAnswer(ask))
  const words = ask.wants && asksForWords(ask.wants, ask.has ?? 'off')
  const [waiting, setWaiting] = useState(false)
  const send = async (yes: boolean) => {
    setWaiting(true)
    await sendAnswer(page, ask, yes && answer)
    setWaiting(false)
  }
  const busy = page.busy || waiting
  return (
    <Side id="here" label="This computer">
      <div className="dp-page asking" data-mousse-decision="">
        <ThisHead />
        <p className="dp-ask">{words?.question(ask.name) ?? `Let ${ask.name} use this computer?`}</p>
        {words && <p className="dp-muted">{words.line}</p>}
        {/* A request gives the level it names, and a device that was somebody's here stays theirs. */}
        {ask.wants ? null : answer === 'keep' ? (
          <p className="dp-muted">It gets back what it had here.</p>
        ) : (
          <Line label="Access">
            <Select<AskedLevel>
              size="small"
              align="end"
              className={SELECT}
              ariaLabel="Access"
              value={answer}
              options={ACCESS_OPTIONS}
              disabled={busy}
              onChange={setAnswer}
            />
          </Line>
        )}
        <div className="dp-actions end">
          <button type="button" className="settings-btn" disabled={busy} onClick={() => void send(false)}>
            Don’t allow
          </button>
          <button type="button" className="settings-btn ui-btn-primary" disabled={busy} onClick={() => void send(true)}>
            Allow
          </button>
        </div>
      </div>
    </Side>
  )
}

/** The left card after a yes, until the device is really in: the yes can still be taken back. */
export function LettingCard({ ask }: { ask: DeviceAsk }) {
  const page = usePage()
  return (
    <Side id="here" label="This computer">
      <div className="dp-page">
        <ThisHead />
        <p className="dp-muted">You let {ask.name} in. It shows up as soon as it’s connected.</p>
        {ask.invitation && (
          <div className="dp-actions end">
            <button type="button" className="settings-btn" disabled={page.busy} onClick={() => void page.act('netEngine.invite.cancel', { invitation: ask.invitation })}>
              Cancel
            </button>
          </div>
        )}
      </div>
    </Side>
  )
}

/** Answers `ask`, and says what came of it. A no to a phone of the Mousse ID can be taken back. */
export function sendAnswer(page: ReturnType<typeof usePage>, ask: DeviceAsk, answer: AskAnswer | false): Promise<boolean> {
  return page.change(
    answer ? `${ask.name} can use this computer` : `${ask.name} was not let in`,
    answerCall(ask, answer, page.status),
    !answer && ask.kind === 'account' && ask.identity ? { method: 'netEngine.account.unblock', params: { id: ask.identity } } : undefined
  )
}
