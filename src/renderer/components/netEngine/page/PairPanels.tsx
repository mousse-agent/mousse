import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { ACCESS_PRESETS, accessPresetOf } from '../../../../shared/net/accessPresets'
import type { AgentReach, BridgeNodePolicy } from '../../../../shared/net/local'
import {
  describeActivityEntry,
  describeDeviceActivity,
  formatBytes,
  type DeviceActivity,
  type DeviceRulesCleared,
  type DeviceRuleView
} from '../../../../shared/bridge/deviceActivity'
import { describePermissionMode, PERMISSION_MODES, type PermissionMode } from '../../../../shared/permissionMode'
import { formatAgo } from '../../../lib/formatAgo'
import { X } from '../../../lib/icons'
import { isThreadShownOrOpening, openThread } from '../../../lib/openThread'
import { useAppStore } from '../../../stores/appStore'
import { AGENT_REACH_CHOICES } from '../../devices/DeviceLimitsDialog'
import { BotFace } from '../../bots/face/BotFace'
import { Switch } from '../../settings/SettingsRow'
import { Select } from '../../ui/Select'
import { before } from './accessWords'
import type { DeviceView } from './deviceView'
import { usePage } from './pageApi'
import { IconButton, PanelRow, TextButton } from './parts'
import { SET_DEVICE_BOTS, type DeviceBot } from './useDeviceBots'

function Panel({ title, side, extra, onClose, children }: { title: string; side?: 'here'; extra?: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <section className={`dp-panel${side ? ' here' : ''}`} aria-label={title}>
      <div className="dp-panel-head">
        <b>{title}</b>
        {extra}
        <IconButton label="Close" onClick={onClose}>
          <X size={14} />
        </IconButton>
      </div>
      {children}
    </section>
  )
}

const REFRESH_MS = 10_000

/** What the device did on this computer lately, and what it may run without asking. */
export function ActivityPanel({ view, onClose }: { view: DeviceView; onClose: () => void }) {
  const page = usePage()
  const { node, name } = view
  const [activity, setActivity] = useState<DeviceActivity | null>()
  const load = useCallback(
    () =>
      window.mousse.platformRequest
        .request<DeviceActivity>('bridge.activity', { node })
        .catch(() => null),
    [node]
  )
  useEffect(() => {
    let live = true
    const read = () => void load().then((value) => live && setActivity((held) => value ?? held ?? null))
    read()
    const timer = setInterval(read, REFRESH_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [load])
  const clear = async (rule?: DeviceRuleView) => {
    const answer = (await page.act('bridge.clearDeviceRules', {
      node,
      ...(rule ? { threadId: rule.threadId, ruleId: rule.rule.id } : {})
    })) as DeviceRulesCleared | undefined
    if (answer?.rules) setActivity((held) => held && { ...held, rules: answer.rules })
  }
  const show = (threadId: string) =>
    void openThread(threadId).then(() => {
      if (isThreadShownOrOpening(threadId)) useAppStore.getState().setSettingsOpen(false)
    })
  const did = activity && describeDeviceActivity(activity.counts)
  const extra = activity && [
    activity.uncertain ? `${activity.uncertain} may not have finished` : '',
    activity.refused ? `${activity.refused} refused` : ''
  ].filter(Boolean)
  return (
    <Panel title={`What ${name} did here`} side="here" onClose={onClose}>
      {activity === undefined ? null : !activity ? (
        <p className="dp-muted">This can’t be read right now.</p>
      ) : (
        <>
          <p className="dp-muted">
            {did ? `Last 7 days: ${did}` : 'It changed nothing here in the last 7 days'}
            {extra?.length ? ` (${extra.join(', ')})` : ''}.
          </p>
          {activity.entries.length > 0 && (
            <ul className="dp-activity">
              {activity.entries.map((entry, index) => (
                <li key={`${entry.at}-${entry.method}-${index}`} className={entry.kind === 'refused' ? 'refused' : undefined}>
                  <span className="dp-muted">{formatAgo(entry.at, Date.now())}</span>
                  <span>
                    {describeActivityEntry(entry)}
                    {entry.actor === 'agent' && ' by an agent'}
                    {entry.thread && (
                      <>
                        {' in '}
                        <ThreadName id={entry.thread.id} name={entry.thread.name} onOpen={show} />
                      </>
                    )}
                    {entry.project?.name && `, project ${entry.project.name}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {activity.reads.calls > 0 && (
            <p className="dp-muted">
              It read from this computer {activity.reads.calls === 1 ? 'once' : `${activity.reads.calls} times`} ({formatBytes(activity.reads.bytes)}) in the last day.
            </p>
          )}
          {activity.rules.length > 0 && (
            <div className="dp-rules">
              <div className="dp-panel-head">
                <b>Runs without asking</b>
                <TextButton disabled={page.busy} title="It asks again next time" onClick={() => void clear()}>
                  Clear all
                </TextButton>
              </div>
              {activity.rules.map((rule) => (
                <div key={`${rule.threadId}/${rule.rule.id}`} className="dp-line">
                  <span className="dp-rule">
                    <code>{rule.rule.summary || rule.rule.permissionKey}</code>
                    <span className="dp-muted">
                      {' in '}
                      <ThreadName id={rule.threadId} name={rule.threadName} onOpen={show} />
                    </span>
                  </span>
                  <TextButton disabled={page.busy} onClick={() => void clear(rule)}>
                    Clear
                  </TextButton>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Panel>
  )
}

function ThreadName({ id, name, onOpen }: { id: string; name: string | null; onOpen: (id: string) => void }) {
  if (name === null) return <>a deleted thread</>
  return (
    <button type="button" className="dp-link" title="Open this thread" onClick={() => onOpen(id)}>
      {name || 'Untitled thread'}
    </button>
  )
}

/** Every single thing Access sets, one by one. Each change counts at once. */
export function ExactPanel({ view, policy, place, onClose }: { view: DeviceView; policy: BridgeNodePolicy; /** The computer it is about, when it isn't this one. */ place?: string; onClose: () => void }) {
  const page = usePage()
  const { node, name } = view
  const set = (change: Partial<BridgeNodePolicy>, message: string) =>
    void page.change(message, { method: 'bridge.policy', params: { node, ...change } }, { method: 'bridge.policy', params: { node, ...before(policy, change) } })
  const preset = accessPresetOf(policy)
  const here = place ? `on ${place}` : 'here'
  const flag = (key: 'work' | 'terminal' | 'editor', title: string, text: string) =>
    policy[key] !== undefined && (
      <PanelRow title={title} text={text}>
        <Switch checked={!!policy[key]} label={title} disabled={page.busy} onChange={(on) => set({ [key]: on }, `${title}: ${on ? 'on' : 'off'} for ${name}`)} />
      </PanelRow>
    )
  return (
    <Panel
      title={`What ${name} can do ${here}`}
      side="here"
      extra={<span className="dp-muted">{preset && preset !== 'custom' ? ACCESS_PRESETS.find((item) => item.id === preset)!.label : 'Custom'}</span>}
      onClose={onClose}
    >
      <div className="dp-panel-grid" data-mousse-guarded="">
        {flag('work', 'Work on threads', 'Start, answer and stop them')}
        {flag('terminal', 'Terminals', `A shell ${here}, as you`)}
        {flag('editor', 'Editor connections', `Its editor opens folders ${here}, as you`)}
        <PanelRow title="Highest permission mode" text={`In threads it starts ${here}`}>
          <Select<PermissionMode>
            size="small"
            align="end"
            className="dp-select"
            ariaLabel="Highest permission mode"
            value={policy.maxPermissionMode}
            options={PERMISSION_MODES.map((mode) => ({ value: mode, label: describePermissionMode(mode) }))}
            disabled={page.busy}
            onChange={(maxPermissionMode) => set({ maxPermissionMode }, `${name}: up to ${describePermissionMode(maxPermissionMode)}`)}
          />
        </PanelRow>
        {policy.agentReach !== undefined && (
          <PanelRow title="Its agents can change" text={place ? `On ${place}` : 'On this computer'}>
            <Select<AgentReach>
              size="small"
              align="end"
              className="dp-select"
              ariaLabel="Its agents can change"
              value={policy.agentReach}
              options={AGENT_REACH_CHOICES}
              disabled={page.busy}
              onChange={(agentReach) => set({ agentReach }, `Changed what ${name}’s agents can do ${here}`)}
            />
          </PanelRow>
        )}
      </div>
      <p className="dp-muted">Private threads are never shared.</p>
    </Panel>
  )
}

/** Which of this computer's bots the device can use, one switch each. */
export function BotsPanel({ view, bots, reload, onClose }: { view: DeviceView; bots: readonly DeviceBot[]; reload: () => void; onClose: () => void }) {
  const page = usePage()
  const { node, name, policy } = view
  const on = bots.filter((bot) => bot.on).map((bot) => bot.botId)
  const set = (botIds: string[], message: string) =>
    void page
      .change(message, { method: SET_DEVICE_BOTS, params: { node, botIds } }, { method: SET_DEVICE_BOTS, params: { node, botIds: on } })
      .then(reload)
  const all = on.length === bots.length
  const manage = policy?.bots === 'full'
  return (
    <Panel
      title={`Bots ${name} can use`}
      side="here"
      extra={
        <TextButton
          disabled={page.busy}
          onClick={() => (all ? set([], `${name} can’t use your bots`) : set(bots.map((bot) => bot.botId), `${name} can use all your bots`))}
        >
          {all ? 'Turn all off' : 'Turn all on'}
        </TextButton>
      }
      onClose={onClose}
    >
      <div className="dp-panel-grid">
        {bots.map((bot) => (
          <div key={bot.botId} className="dp-panel-row">
            <BotFace look={bot.look} state="idle" size={24} view="head" still />
            <span className="dp-panel-text">
              <b>{bot.name}</b>
              {bot.every && <small>On all your devices</small>}
            </span>
            <Switch
              checked={bot.on}
              label={`${name} can use ${bot.name}`}
              disabled={page.busy}
              onChange={(next) =>
                set(next ? [...on, bot.botId] : on.filter((id) => id !== bot.botId), `${name} ${next ? 'can' : 'can’t'} use ${bot.name}`)
              }
            />
          </div>
        ))}
      </div>
      {on.length > 0 && policy?.bots && (
        <div className="dp-rules">
          <PanelRow title="Set bots up" text="It can change these bots and make new ones">
            <Switch
              checked={manage}
              label={`${name} can set bots up`}
              disabled={page.busy}
              onChange={(next) =>
                void page.change(
                  next ? `${name} can set bots up` : `${name} can only use bots`,
                  { method: 'bridge.policy', params: { node, bots: next ? 'full' : 'use' } },
                  { method: 'bridge.policy', params: { node, bots: policy.bots } }
                )
              }
            />
          </PanelRow>
        </div>
      )}
    </Panel>
  )
}

/** Something to do about the device's Mousse version, and why, as the Details panel shows it. */
export interface VersionAction {
  label: string
  title: string
  primary?: boolean
  run: () => void
}

/** The device's name here, its version, and its id. */
export function DetailsPanel({
  view,
  version,
  versionNote,
  onRename,
  onUndoSetup,
  onClose
}: {
  view: DeviceView
  version?: VersionAction
  /** Where it is updated, when it can't be done from here. */
  versionNote?: string
  onRename: (name: string | undefined) => Promise<void>
  /** Mousse set the device up over SSH, and can take that back. */
  onUndoSetup?: () => void
  onClose: () => void
}) {
  const page = usePage()
  const [name, setName] = useState(view.name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => setName(view.name), [view.name])
  const save = async (next: string | undefined) => {
    setSaving(true)
    setError('')
    try {
      await onRename(next)
    } catch {
      setError('The name couldn’t be saved. Try again.')
    } finally {
      setSaving(false)
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void save(name.trim() || undefined)
  }
  const mousse = view.version ? `Mousse ${view.version}` : 'It hasn’t said'
  return (
    <Panel title={view.name} onClose={onClose}>
      <div className="dp-panel-grid">
        <form className="dp-panel-row" onSubmit={submit}>
          <span className="dp-panel-text">
            <b>Name</b>
            <small>
              {error ? (
                <span role="alert" className="dp-warn">
                  {error}
                </span>
              ) : view.realName ? (
                <>
                  Its own name is {view.realName}.{' '}
                  <button type="button" className="dp-link" disabled={saving} onClick={() => void save(undefined)}>
                    Use it
                  </button>
                </>
              ) : (
                'Only on this computer'
              )}
            </small>
          </span>
          <input className="settings-input dp-name-input" aria-label="Name" autoComplete="off" maxLength={64} value={name} disabled={saving} onChange={(event) => setName(event.target.value)} />
          <button type="submit" className="settings-btn" disabled={saving || name.trim() === view.name}>
            Save
          </button>
        </form>
        <PanelRow
          title={view.phone ? 'Phone app' : 'Version'}
          text={
            <span title={view.versionDetail}>
              {view.behind ? `Behind this computer: ${view.behind}.` : mousse}
              {versionNote && ` ${versionNote}`}
            </span>
          }
        >
          {version && (
            <button type="button" className={`settings-btn${version.primary ? ' ui-btn-primary' : ''}`} title={version.title} disabled={page.busy} onClick={version.run}>
              {version.label}
            </button>
          )}
        </PanelRow>
        {view.shortId && (
          <PanelRow title="ID" text={`${view.shortId}. Both sides show the same one.`}>
            <button type="button" className="settings-btn" onClick={() => void navigator.clipboard.writeText(view.shortId!)}>
              Copy
            </button>
          </PanelRow>
        )}
        {onUndoSetup && (
          <PanelRow title="Set up over SSH" text="Mousse installed it there from this computer">
            <button type="button" className="settings-btn" disabled={page.busy} onClick={onUndoSetup}>
              Undo setup…
            </button>
          </PanelRow>
        )}
      </div>
    </Panel>
  )
}
