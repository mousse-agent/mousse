import { useState, type ReactNode } from 'react'
import { computerFailureLine } from '../../../shared/bridge/computerErrors'
import {
  cutsCaller,
  type RemoteDevice,
  type RemoteDevicePolicyChange,
  type RemoteDevicesOperation,
  type RemoteDevicesView,
  type RemoteDevicesWrite
} from '../../../shared/bridge/remoteDevices'
import type { BotLevel } from '../../../shared/net/local'
import {
  dismissDevicesWrite,
  retryDevicesWrite,
  useRemoteDevices,
  writeRemoteDevices,
  type DevicesFailure,
  type DevicesWriteState,
  type RemoteDevicesState
} from '../../lib/devicesComputer'
import { Trash2 } from '../../lib/icons'
import { Switch } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { DevicePills } from './page/DevicePills'
import { DevicesHead } from './page/DevicesHead'
import type { DeviceView } from './page/deviceView'
import { HereCard, type PanelId } from './page/HereCard'
import { DeviceIcon } from './page/marks'
import { PageProvider, type PageApi, type PageCall } from './page/pageApi'
import { ExactPanel } from './page/PairPanels'
import { CardHead, Dot, IconButton, Line, TextButton } from './page/parts'
import { platformWord, shortVersion } from './page/versions'
import '../../styles/devices.css'
import './engine.css'
import './page/devices-page.css'

/** "10:42", the time a computer went offline, as the line names it. */
const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** The one muted line under the toolbar: why the page can't be changed, or nothing when it can. */
export function remoteDevicesLine(state: RemoteDevicesState, name: string, self: string): string | undefined {
  switch (state.kind) {
    case 'loading':
      return undefined
    case 'ready':
      return state.view.level === 'full' ? undefined : `${name} lets ${self} view its devices. Full control is set on ${name}.`
    case 'stale':
      return `${failureWords(state.failure, name, state.since)}. Showing its last settings.`
    case 'unavailable':
      if (state.failure === 'update') return `Update Mousse on ${name} to see its devices here.`
      if (state.failure === 'denied') return `${name} doesn't share its devices with ${self}.`
      return `${failureWords(state.failure, name)}.`
  }
}

function failureWords(failure: DevicesFailure, name: string, since?: number): string {
  if (failure === 'offline' && since) return `${name} is offline (since ${clock(since)})`
  if (failure === 'error') return `${name} didn’t answer`
  return computerFailureLine(failure, name)
}

/** One change's state, where it was made: on its way, refused with why, or its answer lost until Check. */
function WriteLine({ write, name, onRetry }: { write: DevicesWriteState; name: string; onRetry: () => void }) {
  if (write.kind === 'refused')
    return (
      <p role="alert" className="dp-warn">
        {write.why}
      </p>
    )
  if (write.kind === 'saving')
    return (
      <p className="dp-muted dp-saving" data-saving="">
        <DelayedLoader size="small" delayMs={0} label={`Saving on ${name}`} />
        Saving on {name}…
      </p>
    )
  return (
    <div className="dp-foot">
      <span className="dp-warn">{write.denied ? `May have happened. Access changed on ${name}.` : 'May have happened'}</span>
      <TextButton onClick={onRetry}>Check</TextButton>
    </div>
  )
}

/** One device of that computer's list, as the page shows a device. */
function rowView(row: RemoteDevice, place: string, removable: boolean): DeviceView {
  const platform = platformWord(row.platform)
  return {
    node: row.device,
    others: [],
    name: row.name,
    phone: row.kind === 'phone',
    ...(platform ? { platform } : {}),
    ...(row.version ? { version: shortVersion(row.version), versionDetail: `Mousse ${row.version}` } : {}),
    fromAccount: false,
    inside: row.direction === 'out' ? 'never' : row.policy.blocked ? 'blocked' : 'on',
    policy: row.policy,
    ...(row.kind === 'phone' ? {} : { outside: row.direction === 'in' ? ('never' as const) : ('on' as const) }),
    online: row.online,
    line: row.removing
      ? { tone: 'warn', text: `Removing from ${place}…`, detail: `Started on ${place}, not finished.` }
      : row.online
        ? { tone: 'ok', text: 'Connected' }
        : { tone: 'off', text: 'Offline' },
    ways: [],
    removable,
    stale: false
  }
}

const BOT_LEVELS: ReadonlyArray<{ value: BotLevel; label: string }> = [
  { value: 'off', label: 'None' },
  { value: 'use', label: 'Use' },
  { value: 'full', label: 'Use and set up' }
]

/**
 * A change waiting for the person to confirm it: one that ends this computer's own Full control there, or removing a
 * device there. Without `title` and `line` it is the Full control one.
 */
interface Cut {
  action: string
  run: () => void
  title?: string
  line?: string
}

/**
 * Settings → Devices of another of the user's computers (`node`, called `name`), as that computer answers it: its
 * devices and what each may do there, and its "Let my other devices work here". Full control there makes it editable;
 * anything else shows it read-only with one line saying why. A change says it is being saved until that computer's
 * receipt; a change that ends this computer's own Full control there asks first.
 */
export function RemoteDevicesSection({ node, name, picker, onBack }: { node: string; name: string; picker: ReactNode; onBack: () => void }) {
  const { state, writes } = useRemoteDevices(node)
  const [selected, setSelected] = useState<string>()
  const [panel, setPanel] = useState<PanelId>()
  const [cut, setCut] = useState<Cut>()
  const list: RemoteDevicesView | undefined = state.kind === 'ready' || state.kind === 'stale' ? state.view : undefined
  const callerRow = list?.devices.find((row) => row.caller)
  const self = callerRow?.name ?? 'This computer'
  const editable = state.kind === 'ready' && state.view.level === 'full'
  const line = remoteDevicesLine(state, name, self)
  const row = list?.devices.find((item) => item.device === selected) ?? list?.devices[0]

  /** Sends one change, asking first when it ends this computer's own Full control there. */
  const change = (
    key: string,
    method: RemoteDevicesWrite,
    params: Record<string, unknown>,
    operation: RemoteDevicesOperation,
    action: string,
    ask?: Pick<Cut, 'title' | 'line'>
  ) => {
    const send = (confirmed: boolean) =>
      void writeRemoteDevices(node, name, key, method, confirmed ? { ...params, confirmed: true } : params, undefined, () =>
        setCut({ action, run: () => send(true) })
      )
    dismissDevicesWrite(node, key)
    if (callerRow && cutsCaller(operation, callerRow.device, callerRow.policy)) setCut({ action, run: () => send(true) })
    else if (ask) setCut({ action, run: () => send(false), ...ask })
    else send(false)
  }
  const lines = (prefix: string) =>
    Object.entries(writes)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, write]) => <WriteLine key={key} write={write} name={name} onRetry={() => void retryDevicesWrite(node, name, key)} />)

  const device = row?.device ?? ''
  const prefix = `${device}:`
  // While one change of this device is on its way, its other controls wait too: each write names the row it saw.
  const waiting = Object.entries(writes).some(([key, write]) => key.startsWith(prefix) && write.kind === 'saving')
  const setPolicy = (fields: RemoteDevicePolicyChange) =>
    row &&
    change(
      `${prefix}${Object.keys(fields).join()}`,
      'devices.policy',
      { device, change: fields, revision: row.revision },
      { kind: 'policy', device, change: fields },
      'Lower access'
    )
  const remove = () =>
    row &&
    change(
      `${prefix}remove`,
      'devices.remove',
      { device, revision: row.revision },
      { kind: 'remove', device },
      'Remove',
      // A removal already started there: Remove again only finishes it.
      row.removing ? undefined : { title: `Remove ${row.name} from ${name}?`, line: `${name} and ${row.name} can’t use each other any more.` }
    )
  // The cards ask for the same two things as on this computer's own page; here they are sent to that computer.
  const send = async ({ params }: PageCall): Promise<boolean> => {
    const { node: _node, blocked, ...fields } = params
    if (!row) return false
    if (typeof blocked === 'boolean')
      change(`${prefix}block`, 'devices.block', { device, blocked, revision: row.revision }, { kind: 'block', device, blocked }, 'Turn off')
    else setPolicy(fields as RemoteDevicePolicyChange)
    return true
  }
  const page: PageApi = {
    platform: '',
    busy: !editable || waiting,
    act: (method, params) => send({ method, params }),
    change: (_message, call) => send(call),
    attempt: (call) => send(call).then(() => undefined),
    pair: () => undefined,
    remove,
    thisComputer: () => undefined,
    reload: () => undefined
  }
  const view = row && rowView(row, name, editable)
  const bots = row?.policy.bots
  const work = list?.workOnThreads
  return (
    <PageProvider value={page}>
      <div className="dp" data-remote-devices={node} data-remote-state={state.kind}>
        <DevicesHead computerMenu={picker} />
        <p className="dp-banner">
          <span>
            <b>You’re changing {name}</b>, not this computer.{line && <span className="dp-muted"> {line}</span>}
          </span>
          <TextButton onClick={onBack}>Back to this computer</TextButton>
        </p>
        {state.kind === 'loading' && <DelayedLoader size="small" label={`Reading ${name}'s devices`} />}
        {list && !list.devices.length && <p className="dp-note">No devices on {name}.</p>}
        {list && list.devices.length > 0 && (
          <DevicePills
            pills={list.devices.map((item) => {
              const { node: id, name: label, phone, line: status } = rowView(item, name, false)
              return { node: id, name: label, phone, tone: status.tone, status: status.text, fromAccount: false }
            })}
            selected={device}
            onSelect={(next) => {
              setSelected(next)
              setPanel(undefined)
            }}
          />
        )}
        {row && view && (
          <div className={`dp-pair${state.kind === 'stale' ? ' stale' : ''}`} key={device}>
            <HereCard
              view={view}
              panel={panel}
              onPanel={setPanel}
              place={{
                name,
                head: <CardHead icon={<DeviceIcon phone={false} size={17} />} name={name} sub="The computer you’re changing" />,
                bots: bots !== undefined && (
                  <Line label="Bots" title={botsTip(row.name, bots, name)}>
                    <Select<BotLevel>
                      size="small"
                      align="end"
                      className="dp-select"
                      ariaLabel={`Bots of ${name} ${row.name} can use`}
                      value={bots}
                      options={BOT_LEVELS}
                      disabled={page.busy}
                      onChange={(level) => setPolicy({ bots: level })}
                    />
                  </Line>
                ),
                note: (
                  <>
                    {row.pending && <p className="dp-warn">Saved on {name}, not applied yet</p>}
                    {lines(prefix)}
                  </>
                )
              }}
            />
            <div className="dp-between">
              <div className="dp-status" role="status">
                <span>
                  <Dot tone={view.line.tone} />
                  {view.line.text}
                </span>
                {view.line.detail && <small>{view.line.detail}</small>}
              </div>
            </div>
            <section className="dp-card" aria-label={row.name}>
              <CardHead
                icon={<DeviceIcon phone={view.phone} size={17} />}
                name={row.name}
                sub={
                  row.caller
                    ? 'This computer'
                    : [view.platform, view.version && `Mousse ${view.version}`].filter(Boolean).join(' · ') || (view.phone ? 'Phone' : 'Computer')
                }
              >
                <IconButton label={row.removing ? `Remove ${row.name} again` : `Remove ${row.name}…`} danger disabled={page.busy} onClick={remove}>
                  <Trash2 size={15} />
                </IconButton>
              </CardHead>
              <p className="dp-muted">
                {view.phone ? 'Nothing to use on a phone.' : view.outside === 'on' ? `${name} can use it. ${row.name} decides what for.` : `${name} doesn’t use it.`}
              </p>
            </section>
            {panel === 'exact' && <ExactPanel view={view} policy={row.policy} place={name} onClose={() => setPanel(undefined)} />}
          </div>
        )}
        {work && (
          <div className="dp-remote-work">
            <Line label={`Your devices can work on ${name}`} title={`Off, no other device opens or changes ${name}’s threads.`}>
              <Switch
                checked={work.on}
                label={`Your devices can work on ${name}`}
                disabled={!editable || writes['workOnThreads']?.kind === 'saving'}
                onChange={(enabled) =>
                  change('workOnThreads', 'devices.workOnThreads', { enabled, revision: work.revision }, { kind: 'workOnThreads', enabled }, 'Turn off')
                }
              />
            </Line>
            {lines('workOnThreads')}
          </div>
        )}
      </div>

      {cut && (
        <Modal open title={cut.title ?? `${self} will lose Full control on ${name}`} onClose={() => setCut(undefined)}>
          <p className="settings-muted">{cut.line ?? `Only ${name} itself can give it back.`}</p>
          <div className="devices-dialog-actions">
            <button type="button" className="settings-btn" onClick={() => setCut(undefined)}>
              Cancel
            </button>
            <button
              type="button"
              className={cut.action === 'Remove' ? 'settings-btn danger-fill' : 'settings-btn'}
              data-action="confirm-cut"
              onClick={() => {
                const run = cut.run
                setCut(undefined)
                run()
              }}
            >
              {cut.action}
            </button>
          </div>
        </Modal>
      )}
    </PageProvider>
  )
}

/** What each level lets a device do with that computer's bots, as the row's tooltip. */
function botsTip(name: string, level: BotLevel, place: string): string {
  if (level === 'off')
    return `${name} sees none of ${place}'s bots: none is in its lists, and no chat, card or notification reaches it. Work they are doing carries on.`
  if (level === 'use')
    return `${name} chats with ${place}'s bots, answers their questions, stops them, and reads their chat, memory, browser and applets. It can't rename, set up, pause, delete or make one.`
  return `${name} does everything with ${place}'s bots, setting them up, pausing, deleting and making them included. Each bot's Devices choice in its About still applies.`
}
