import { useState, type ReactNode } from 'react'
import { WORKS_ON_THREADS } from '../../../lib/netDevices'
import { ArrowLeft, ChevronRight, History, Settings, Sliders } from '../../../lib/icons'
import { Switch } from '../../settings/SettingsRow'
import { Select } from '../../ui/Select'
import { useShownInvitation } from '../inviteAsks'
import { accessChange, accessChoice, accessName, accessOptions, before, type AccessChoice } from './accessWords'
import { accessPresetOf, type AccessPresetFields } from '../../../../shared/net/accessPresets'
import { answerCall, answerFields, firstAnswer, type AskAnswer, type DeviceAsk } from './asks'
import type { DeviceView } from './deviceView'
import { DeviceIcon } from './marks'
import { usePage, type PageCall } from './pageApi'
import { CardHead, IconButton, Line, TextButton } from './parts'
import { botsWord, type DeviceBot } from './useDeviceBots'
import { shortVersion } from './versions'

/** What can open under the two cards. */
export type PanelId = 'activity' | 'exact' | 'bots' | 'details'

const SELECT = 'dp-select'

/** What a device let in with the switch may do here: what was chosen for it before, else Work on threads. */
const letAccess = (policy: DeviceView['policy']): AccessPresetFields => {
  const fields = answerFields('work')
  return policy ? { ...fields, ...before(policy, fields) } : fields
}

/** The top of this computer's card, the same wherever it shows. */
export function ThisComputerHead({ children }: { children?: ReactNode }) {
  const { platform, current } = usePage()
  return (
    <CardHead icon={<DeviceIcon phone={false} size={17} />} name="This computer" sub={[platform, current && `Mousse ${shortVersion(current)}`].filter(Boolean).join(' · ')}>
      {children}
    </CardHead>
  )
}

const Cog = () => {
  const page = usePage()
  return (
    <IconButton label="Settings for this computer" onClick={() => page.thisComputer()}>
      <Settings size={15} />
    </IconButton>
  )
}

/** The left card: this computer, and what the device may do on it. Everything here is this owner's to change. */
export function HereCard({
  view,
  panel,
  onPanel,
  bots,
  onWorksOnThreads,
  place
}: {
  view: DeviceView
  panel?: PanelId
  onPanel: (panel: PanelId | undefined) => void
  /** This computer's bots as the device gets them; none while they aren't read, or there are none. */
  bots?: readonly DeviceBot[]
  /** A device of the old networking: its "Works on threads", where this computer can give it. */
  onWorksOnThreads?: (on: boolean) => void
  /** Another computer's page, read from there: its name and card top, and why something can't be changed. */
  place?: { name: string; head: ReactNode; note?: ReactNode }
}) {
  const page = usePage()
  const { name, phone, policy, node } = view
  const on = view.inside === 'on'
  const toggle = (id: PanelId) => onPanel(panel === id ? undefined : id)
  const other = view.engine?.other
  const here = place?.name ?? 'this computer'
  const cannotLet = view.inside === 'never' && (other?.offer !== 'let' || !!other.blocked)
  const flip = (next: boolean) => {
    if (view.inside === 'never') {
      void page.change(`${name} can use ${here}`, { method: 'netEngine.access.let', params: { node, access: letAccess(policy) } })
      return
    }
    const call = (blocked: boolean): PageCall => ({ method: 'bridge.policy', params: { node, blocked } })
    void page.change(next ? `${name} can use ${here}` : `${name} can’t use ${here} any more`, call(!next), call(next))
  }
  const pick = (choice: AccessChoice) => {
    if (choice === 'custom') return onPanel('exact')
    if (!policy) return
    const change = accessChange(choice)
    void page.change(
      `${name}: ${accessName(choice)}`,
      { method: 'bridge.policy', params: { node, ...change } },
      { method: 'bridge.policy', params: { node, ...before(policy, change) } }
    )
  }
  const threads = view.legacy?.caps.includes(WORKS_ON_THREADS)
  return (
    <section className="dp-card" aria-label={`What ${name} can do on ${here}`}>
      {place?.head ?? (
        <ThisComputerHead>
          {!phone && policy && (
            <IconButton label={`What ${name} did here`} open={panel === 'activity'} onClick={() => toggle('activity')}>
              <History size={15} />
            </IconButton>
          )}
          <Cog />
        </ThisComputerHead>
      )}
      <Line
        big
        label={
          <>
            <ArrowLeft size={15} aria-hidden="true" /> {name} can use it
          </>
        }
        title={cannotLet ? (other?.blocked ?? `${name} needs to be connected first.`) : undefined}
      >
        <Switch checked={on} label={`${name} can use ${here}`} disabled={page.busy || cannotLet || (view.inside !== 'never' && !policy)} onChange={flip} />
      </Line>
      {on && view.engine?.inUnused && <p className="dp-muted">{`“You can use it” is off on ${name}, so it doesn’t use ${here} now.`}</p>}
      {on && policy ? (
        <>
          {onWorksOnThreads && (
            <Line label="Works on threads" title={`It opens and changes this computer’s threads.`}>
              <Switch checked={!!threads} label={`${name} works on threads here`} disabled={page.busy} onChange={onWorksOnThreads} />
            </Line>
          )}
          <Line label="Access">
            <span className="dp-value">
              {!phone && (
                <IconButton label={`Choose exactly what ${name} can do`} open={panel === 'exact'} onClick={() => toggle('exact')}>
                  <Sliders size={15} />
                </IconButton>
              )}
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
            </span>
          </Line>
          {!!bots?.length && (
            <Line label="Bots">
              <button
                type="button"
                className={`dp-open${panel === 'bots' ? ' on' : ''}`}
                aria-expanded={panel === 'bots'}
                title={`Choose which bots ${name} can use`}
                onClick={() => toggle('bots')}
              >
                {botsWord(bots)} <ChevronRight size={13} aria-hidden="true" />
              </button>
            </Line>
          )}
          {page.status?.workOnThreads === false && (
            <div className="dp-foot">
              <span className="dp-warn">Work here is off</span>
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
            </div>
          )}
        </>
      ) : (
        <p className="dp-muted">
          {view.inside === 'blocked' ? 'It can’t do anything here. Its settings are kept.' : 'It can’t do anything here.'}
        </p>
      )}
      {place?.note}
    </section>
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
  const [waiting, setWaiting] = useState(false)
  const send = async (yes: boolean) => {
    setWaiting(true)
    await sendAnswer(page, ask, yes && answer)
    setWaiting(false)
  }
  const busy = page.busy || waiting
  return (
    <section className="dp-card asking" aria-label="This computer" data-mousse-decision="">
      <ThisComputerHead />
      <p className="dp-ask">Let {ask.name} use this computer?</p>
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
    </section>
  )
}

/** The left card after a yes, until the device is really in: the yes can still be taken back. */
export function LettingCard({ ask }: { ask: DeviceAsk }) {
  const page = usePage()
  return (
    <section className="dp-card" aria-label="This computer">
      <ThisComputerHead />
      <p className="dp-muted">You let {ask.name} in. It shows up as soon as it’s connected.</p>
      {ask.invitation && (
        <div className="dp-actions end">
          <button
            type="button"
            className="settings-btn"
            disabled={page.busy}
            onClick={() => void page.act('netEngine.invite.cancel', { invitation: ask.invitation })}
          >
            Cancel
          </button>
        </div>
      )}
    </section>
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
