import { Fragment, useState, type ReactNode } from 'react'
import type { AgentReach, BridgeNodePolicy } from '../../../../shared/net/local'
import { describePermissionMode, PERMISSION_MODES, type PermissionMode } from '../../../../shared/permissionMode'
import { WORKS_ON_THREADS } from '../../../lib/netDevices'
import { ChevronRight, Settings } from '../../../lib/icons'
import { Switch } from '../../settings/SettingsRow'
import { Select } from '../../ui/Select'
import { useShownInvitation } from '../inviteAsks'
import { accessChange, accessChoice, accessName, accessOptions, asksForWords, before, levelName, type AccessChoice } from './accessWords'
import { accessPresetOf, type AccessPresetFields } from '../../../../shared/net/accessPresets'
import { answerCall, answerFields, firstAnswer, type AskAnswer, type DeviceAsk } from './asks'
import type { DeviceView } from './deviceView'
import { DeviceIcon } from './marks'
import { usePage, type PageCall } from './pageApi'
import { CardHead, Face, Faces, IconButton, Line, PageHead, Side, TextButton } from './parts'
import { SET_DEVICE_BOTS, type DeviceBot } from './useDeviceBots'
import { shortVersion } from './versions'

/** What this computer's card shows: everything a device may do here in short, its bots one by one, or the rare rest. */
export type HerePage = 'home' | 'bots' | 'advanced'

const SELECT = 'dp-select'

/** What a device let in with the switch may do here: what was chosen for it before, else Work on threads. */
const letAccess = (policy: DeviceView['policy']): AccessPresetFields => {
  const fields = answerFields('work')
  return policy ? { ...fields, ...before(policy, fields) } : fields
}

/** Why a device that was never let in can't be let in now (`AccessHere.change`). */
const cannotWords = {
  now: (name: string) => name,
  offline: (name: string) => `${name} needs to be connected first.`,
  link: (name: string) => `${name} needs pairing first.`,
  one_way: (name: string) => `You added ${name} over SSH. That lets you use it, not the other way round.`
}

/** Under the switch while it is off: what turning it on gives, as far as that is chosen already. */
function offWords({ engine, inside }: DeviceView): string {
  const here = engine?.access.here
  if (here?.kept && here.kept !== 'none') return `It can’t do anything here. Turned on, it has “${levelName(here.kept)}”.`
  if (here?.change === 'one_way') return 'It can’t do anything here: only you use it.'
  return inside === 'blocked' ? 'It can’t do anything here. Its settings are kept.' : 'It can’t do anything here.'
}

/** Its access is on and it isn't using it. One let in starts by itself, unless its Mousse is too old for that. */
const unusedWords = ({ name, behind }: DeviceView): string =>
  behind ? `${name} doesn’t use this computer yet. It needs an update first.` : `${name} doesn’t use this computer yet. If it stays like this, update Mousse on ${name}.`

/** What a device's agents may change here, in the order shown. */
const AGENT_REACH_CHOICES: ReadonlyArray<{ value: AgentReach; label: string }> = [
  { value: 'none', label: 'Nothing' },
  { value: 'launched', label: 'Threads they started' },
  { value: 'all', label: 'All threads' }
]

/** The top of a card, the same on this computer's and on another's page about itself. */
const Head = ({ name, sub, children }: { name: string; sub?: string; children?: ReactNode }) => (
  <div className="dp-page-head">
    <span className="dp-head-text">
      <b title={name}>{name}</b>
      {sub && <small title={sub}>{sub}</small>}
    </span>
    {children}
  </div>
)

const ThisHead = ({ children }: { children?: ReactNode }) => {
  const { platform, current } = usePage()
  return (
    <Head name="This computer" sub={[platform, current && `Mousse ${shortVersion(current)}`].filter(Boolean).join(' · ')}>
      {children}
    </Head>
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
  onWorksOnThreads,
  place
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
  /** Another computer's page, read from there: its name, and why something can't be changed. */
  place?: { name: string; note?: ReactNode }
}) {
  const { policy, name } = view
  const usable = view.inside === 'on' && !!policy
  const at: HerePage = !usable || (shown === 'bots' && !bots?.length) ? 'home' : shown
  const home = () => onShow('home')
  return (
    <Side id="here" label={`What ${name} can do on ${place?.name ?? 'this computer'}`}>
      <div key={at} className="dp-page">
        {at === 'bots' ? (
          <BotsPage view={view} bots={bots!} reload={() => reloadBots?.()} onBack={home} />
        ) : at === 'advanced' ? (
          <AdvancedPage view={view} policy={policy!} place={place?.name} onBack={home} onActivity={view.phone ? undefined : onActivity} />
        ) : (
          <HomePage view={view} bots={bots} botsComing={botsComing} onShow={onShow} onWorksOnThreads={onWorksOnThreads} place={place} />
        )}
        {place?.note}
      </div>
    </Side>
  )
}

function HomePage({
  view,
  bots,
  botsComing,
  onShow,
  onWorksOnThreads,
  place
}: {
  view: DeviceView
  bots?: readonly DeviceBot[]
  botsComing?: boolean
  onShow: (page: HerePage) => void
  onWorksOnThreads?: (on: boolean) => void
  place?: { name: string }
}) {
  const page = usePage()
  const { name, phone, policy, node } = view
  const on = view.inside === 'on'
  const here = place?.name ?? 'this computer'
  const change = view.engine?.access.here.change
  const cannotLet = view.inside === 'never' && change !== undefined && change !== 'now'
  const flip = (next: boolean) => {
    if (view.inside === 'never') {
      void page.change(`${name} can use ${here}`, { method: 'netEngine.access.let', params: { node, access: letAccess(policy) } })
      return
    }
    const call = (blocked: boolean): PageCall => ({ method: 'bridge.policy', params: { node, blocked } })
    void page.change(next ? `${name} can use ${here}` : `${name} can’t use ${here} any more`, call(!next), call(next))
  }
  const pick = (choice: AccessChoice) => {
    if (choice === 'custom') return onShow('advanced')
    if (!policy) return
    const change = accessChange(choice)
    void page.change(
      `${name}: ${accessName(choice)}`,
      { method: 'bridge.policy', params: { node, ...change } },
      { method: 'bridge.policy', params: { node, ...before(policy, change) } }
    )
  }
  const given = bots?.filter((bot) => bot.on)
  return (
    <>
      {place ? (
        <Head name={place.name} sub="The computer you’re changing" />
      ) : (
        <ThisHead>
          <IconButton label="Settings for this computer" onClick={() => page.thisComputer()}>
            <Settings size={15} />
          </IconButton>
        </ThisHead>
      )}
      {/* What another device may do is new content; this computer's head stays. */}
      <Fragment key={node}>
        <Line big label={`${name} can use it`} title={cannotLet ? cannotWords[change!](name) : `${name} can use ${here}`}>
          <Switch checked={on} label={`${name} can use ${here}`} disabled={page.busy || cannotLet || (view.inside !== 'never' && !policy)} onChange={flip} />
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
              <Select<AccessChoice>
                size="small"
                align="end"
                className={SELECT}
                ariaLabel="Access"
                value={accessChoice(policy, phone)}
                options={accessOptions(phone, accessChoice(policy, phone))}
                disabled={page.busy}
                onChange={pick}
              />
            </Line>
            {view.engine?.access.here.unused && <p className="dp-muted">{unusedWords(view)}</p>}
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
            {page.status?.workOnThreads === false && (
              <Line label={<span className="dp-warn">Work here is off</span>}>
                <TextButton
                  disabled={page.busy}
                  onClick={() =>
                    void page.change(
                      'Your devices can work here again',
                      { method: 'netEngine.workOnThreads', params: { enabled: true } },
                      { method: 'netEngine.workOnThreads', params: { enabled: false } }
                    )
                  }
                >
                  Turn on
                </TextButton>
              </Line>
            )}
            {!phone && (
              <button type="button" className="dp-line dp-goto" onClick={() => onShow('advanced')}>
                <span>Advanced</span>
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
        title={policy && (policy.bots === 'full' ? 'With this access it can also set these bots up and make new ones.' : 'It chats with them. With Full control it can also set them up.')}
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

/** Every single thing Access sets, one by one, and what the device did here. Each change counts at once. */
function AdvancedPage({ view, policy, place, onBack, onActivity }: { view: DeviceView; policy: BridgeNodePolicy; place?: string; onBack: () => void; onActivity?: () => void }) {
  const page = usePage()
  const { node, name } = view
  const here = place ? `on ${place}` : 'here'
  const set = (change: Partial<BridgeNodePolicy>, message: string) =>
    void page.change(message, { method: 'bridge.policy', params: { node, ...change } }, { method: 'bridge.policy', params: { node, ...before(policy, change) } })
  const flag = (key: 'work' | 'terminal' | 'editor', label: string, title: string) =>
    policy[key] !== undefined && (
      <Line label={label} title={title}>
        <Switch checked={!!policy[key]} label={label} disabled={page.busy} onChange={(on) => set({ [key]: on }, `${label}: ${on ? 'on' : 'off'} for ${name}`)} />
      </Line>
    )
  return (
    <>
      <PageHead title="Advanced" sub={`for ${name}`} onBack={onBack} />
      <div data-mousse-guarded="">
        {flag('work', 'Work on threads', `Starts, answers and stops threads ${here}. Private threads are never shared.`)}
        {flag('terminal', 'Terminals', `Opens a shell ${here}, as you`)}
        {flag('editor', 'Editor connections', `Its editor opens folders ${here}, as you`)}
        <Line label="Permission limit" title={`The highest permission mode of threads it starts ${here}`}>
          <Select<PermissionMode>
            size="small"
            align="end"
            className={`${SELECT} tight`}
            ariaLabel="Permission limit"
            value={policy.maxPermissionMode}
            options={PERMISSION_MODES.map((mode) => ({ value: mode, label: describePermissionMode(mode) }))}
            disabled={page.busy}
            onChange={(maxPermissionMode) => set({ maxPermissionMode }, `${name}: up to ${describePermissionMode(maxPermissionMode)}`)}
          />
        </Line>
        {policy.agentReach !== undefined && (
          <Line label="Its agents change" title={`What its agents can change ${here}`}>
            <Select<AgentReach>
              size="small"
              align="end"
              className={`${SELECT} tight`}
              ariaLabel="Its agents change"
              value={policy.agentReach}
              options={AGENT_REACH_CHOICES}
              disabled={page.busy}
              onChange={(agentReach) => set({ agentReach }, `Changed what ${name}’s agents can do ${here}`)}
            />
          </Line>
        )}
      </div>
      {onActivity && (
        <button type="button" className="dp-line dp-goto" onClick={onActivity}>
          <span>What it did here</span>
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      )}
    </>
  )
}

/** The left card while a device waits for a yes: the question, what it would get, and the two answers. */
export function AskCard({ ask, phone }: { ask: DeviceAsk; phone: boolean }) {
  const page = usePage()
  // It is asked right here: no notification for it.
  useShownInvitation(ask.invitation)
  const [answer, setAnswer] = useState<AskAnswer>(firstAnswer(ask))
  const kept: AccessChoice = (ask.access && accessPresetOf(ask.access)) ?? 'custom'
  const shown = answer === 'keep' ? kept : answer
  const words = ask.wants && asksForWords(ask.wants, ask.has ?? 'none')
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
        <Line label="Access">
          <Select<AccessChoice>
            size="small"
            align="end"
            className={SELECT}
            ariaLabel="Access"
            value={shown}
            options={accessOptions(phone, kept).filter((option) => option.value !== 'custom' || (ask.access && kept === 'custom'))}
            disabled={busy}
            onChange={(access) => setAnswer(access === 'custom' || (ask.access && access === kept) ? 'keep' : access)}
          />
        </Line>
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
