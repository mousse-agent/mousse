import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { computerFailureLine } from '../../../shared/bridge/computerErrors'
import {
  cutsCaller,
  type RemoteDevice,
  type RemoteDevicePolicyChange,
  type RemoteDevicesOperation,
  type RemoteDevicesView,
  type RemoteDevicesWrite
} from '../../../shared/bridge/remoteDevices'
import type { Running } from '../../../shared/bridge/workRunning'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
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
import { LineWords } from './page/Between'
import { DevicePills } from './page/DevicePills'
import { DevicesHead } from './page/DevicesHead'
import type { DeviceView } from './page/deviceView'
import { HereCard, type HerePage } from './page/HereCard'
import { followCards } from './page/cardMotion'
import { PageProvider, type PageApi, type PageCall } from './page/pageApi'
import { Duo } from './page/PairView'
import { IconButton, Line, Side, SideName, TextButton } from './page/parts'
import { RunningDialog, type RunningAsk } from './page/RunningDialog'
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
        ? { tone: 'ok', text: 'Connected', quiet: true }
        : { tone: 'off', text: 'Offline', quiet: true },
    ways: [],
    removable,
    stale: false
  }
}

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
  const [shown, setShown] = useState<HerePage>('home')
  const [cut, setCut] = useState<Cut>()
  const [asking, setAsking] = useState<RunningAsk>()
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => (root.current ? followCards(root.current) : undefined), [])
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
    // Lowering a device's access, or removing it, while its threads run there asks what becomes of them first.
    const does = ({ let: undefined, policy: 'lower', block: 'off', remove: 'remove', workOnThreads: undefined } as const)[operation.kind]
    const send = (confirmed: boolean, running: Running | undefined = does && 'ask') =>
      void writeRemoteDevices(node, name, key, method, { ...params, ...(confirmed ? { confirmed } : {}), ...(running ? { running } : {}) }, {
        onNeedsConfirm: () => setCut({ action, run: () => send(true, running) }),
        onWorkRunning: (work) =>
          setAsking({
            name: row?.name ?? 'It',
            work,
            change: does!,
            place: name,
            onChoose: (choice) => {
              setAsking(undefined)
              if (choice) send(confirmed, { then: choice, runs: work.runs })
            }
          })
      })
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
  // The cards ask for the same things as on this computer's own page; here they are sent to that computer.
  const send = async ({ method, params }: PageCall): Promise<boolean> => {
    const { node: _node, blocked, ...fields } = params
    if (!row) return false
    if (method === 'netEngine.access.let') {
      const access = fields.access as AccessPresetFields
      change(`${prefix}let`, 'devices.let', { device, access, revision: row.revision }, { kind: 'let', device, access }, 'Let in')
    } else if (typeof blocked === 'boolean')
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
  const work = list?.workOnThreads
  return (
    <PageProvider value={page}>
      <div ref={root} className="dp" data-remote-devices={node} data-remote-state={state.kind}>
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
              setShown('home')
            }}
          />
        )}
        {row && view && (
          <Duo ways={1} stale={state.kind === 'stale'}>
            <HereCard view={view} shown={shown} onShow={setShown} place={{ name, note: <>{lines(prefix)}</> }} />
            <div key={device} className="dp-mid">
              <div className="dp-slot" role="status">
                <LineWords line={view.line} bare />
              </div>
              {view.line.detail && <small className="dp-muted">{view.line.detail}</small>}
            </div>
            <Side
              id="there"
              label={row.name}
              node={device}
              shape={view.phone ? (view.tablet ? 'tablet' : 'phone') : undefined}
              manage={
                <IconButton label={row.removing ? `Remove ${row.name} again` : `Remove ${row.name}…`} danger disabled={page.busy} onClick={remove}>
                  <Trash2 size={14} />
                  {view.phone && <span>Remove</span>}
                </IconButton>
              }
            >
              <SideName
                name={row.name}
                sub={
                  row.caller
                    ? 'This computer'
                    : [view.platform, view.version && `Mousse ${view.version}`].filter(Boolean).join(' · ') || (view.phone ? 'Phone' : 'Computer')
                }
              />
              {!view.phone && (
                <p className="dp-muted">{view.outside === 'on' ? `${name} can use it. ${row.name} decides what for.` : `${name} doesn’t use it.`}</p>
              )}
            </Side>
          </Duo>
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

      {asking && <RunningDialog ask={asking} />}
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
