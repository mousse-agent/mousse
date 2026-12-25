import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { computerFailureLine } from '../../../shared/bridge/computerErrors'
import {
  cutsCaller,
  type RemoteDevicePolicyChange,
  type RemoteDevicesOperation,
  type RemoteDevicesView,
  type RemoteDevicesWrite
} from '../../../shared/bridge/remoteDevices'
import type { Running } from '../../../shared/bridge/workRunning'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
import type { PlatformRequestMethod } from '../../../shared/platform'
import {
  dismissDevicesWrite,
  retryDevicesWrite,
  useRemoteDevices,
  writeRemoteDevices,
  type DevicesFailure,
  type DevicesWriteState,
  type RemoteDevicesState
} from '../../lib/devicesComputer'
import { Switch } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { followCards } from './page/cardMotion'
import { DevicesBody } from './page/DevicesBody'
import { DevicesHead, FIND_FROM } from './page/DevicesHead'
import { orderViews, remoteView } from './page/deviceView'
import { PageProvider, type PageApi, type PageCall } from './page/pageApi'
import { Line, TextButton } from './page/parts'
import { placeOf } from './page/place'
import { RunningDialog, type RunningAsk } from './page/RunningDialog'
import { computerWord } from './page/versions'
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

/** A change that ends this computer's own Full control there, until the person confirms it. */
interface Cut {
  action: string
  run: () => void
}

/** One change as that computer takes it: what the cards ask for on this computer's own page, made into its row there. */
interface Change {
  /** The control it was made at. */
  key: string
  method: RemoteDevicesWrite
  params: Record<string, unknown>
  operation: RemoteDevicesOperation
  /** The button that confirms it, when it ends this computer's own Full control there. */
  action: string
}

/**
 * The changes this page can make there, by the request a control makes on this computer's own page. A control whose
 * request isn't here isn't drawn (`PageApi.can`).
 */
const THERE: Partial<Record<PlatformRequestMethod, (device: string, fields: Record<string, unknown>) => Change>> = {
  'netEngine.access.let': (device, fields) => {
    const access = fields.access as AccessPresetFields
    return { key: 'let', method: 'devices.let', params: { access }, operation: { kind: 'let', device, access }, action: 'Let in' }
  },
  'bridge.policy': (device, fields) => {
    const { blocked, ...rest } = fields
    if (typeof blocked === 'boolean')
      return { key: 'block', method: 'devices.block', params: { blocked }, operation: { kind: 'block', device, blocked }, action: 'Turn off' }
    const change = rest as RemoteDevicePolicyChange
    return { key: Object.keys(change).join(), method: 'devices.policy', params: { change }, operation: { kind: 'policy', device, change }, action: 'Lower access' }
  },
  'bots.forDevice.set': (device, { botIds }) =>
    ({ key: 'bots', method: 'devices.bots', params: { botIds }, operation: { kind: 'bots', device, botIds: botIds as string[] }, action: 'Turn off' }),
  'netEngine.remove': (device) => ({ key: 'remove', method: 'devices.remove', params: {}, operation: { kind: 'remove', device }, action: 'Remove' })
}

/**
 * Settings → Devices of another of the user's computers (`node`, called `name`): the page that computer shows of itself,
 * drawn by the same parts (`DevicesBody`) from what it answers, and its "Let my other devices work here". Full control
 * there makes it editable; anything else shows it read-only with one line saying why. A change says it is being saved
 * until that computer's receipt; a change that ends this computer's own Full control there asks first.
 */
export function RemoteDevicesSection({ node, name, picker, onBack }: { node: string; name: string; picker: ReactNode; onBack: () => void }) {
  const { state, writes } = useRemoteDevices(node)
  const [selected, setSelected] = useState<string>()
  const [removing, setRemoving] = useState<string>()
  const [find, setFind] = useState('')
  const [cut, setCut] = useState<Cut>()
  const [asking, setAsking] = useState<RunningAsk>()
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => (root.current ? followCards(root.current) : undefined), [])
  const list: RemoteDevicesView | undefined = state.kind === 'ready' || state.kind === 'stale' ? state.view : undefined
  const place = useMemo(() => placeOf(name), [name])
  const views = useMemo(() => (list ? orderViews(list.devices.map((item) => remoteView(item, list, place, Date.now()))) : []), [list, place])
  const callerRow = list?.devices.find((row) => row.caller)
  const self = callerRow?.name ?? 'This computer'
  const editable = state.kind === 'ready' && state.view.level === 'full'
  const line = remoteDevicesLine(state, name, self)
  const show = (device: string) => {
    setSelected(device)
    setRemoving(undefined)
  }

  /** Sends one change, asking first when it ends this computer's own Full control there. */
  const change = (key: string, { method, params, operation, action }: Omit<Change, 'key'>, of = 'It') => {
    // Lowering a device's access, or removing it, while its threads run there asks what becomes of them first.
    const does = ({ let: undefined, policy: 'lower', block: 'off', bots: undefined, remove: 'remove', workOnThreads: undefined } as const)[operation.kind]
    const send = (confirmed: boolean, running: Running | undefined = does && 'ask') =>
      void writeRemoteDevices(node, name, key, method, { ...params, ...(confirmed ? { confirmed } : {}), ...(running ? { running } : {}) }, {
        onNeedsConfirm: () => setCut({ action, run: () => send(true, running) }),
        onWorkRunning: (work) =>
          setAsking({
            name: of,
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
    else send(false)
  }
  const lines = (prefix: string) =>
    Object.entries(writes)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, write]) => <WriteLine key={key} write={write} name={name} onRetry={() => void retryDevicesWrite(node, name, key)} />)

  // The parts ask for the same things as on this computer's own page; here they are sent to that computer.
  const send = async ({ method, params: { node: device, ...fields } }: PageCall): Promise<boolean> => {
    const row = list?.devices.find((item) => item.device === device)
    const made = row && THERE[method]?.(row.device, fields)
    if (!made) return false
    change(`${row.device}:${made.key}`, { ...made, params: { ...made.params, device: row.device, revision: made.operation.kind === 'bots' ? row.bots?.revision : row.revision } }, row.name)
    // How it goes is said at the device.
    setSelected(row.device)
    return true
  }
  const page: PageApi = {
    place,
    can: (method) => method in THERE,
    current: list?.about.version,
    platform: computerWord(list?.about.platform),
    // One change at a time: each names the row it saw.
    busy: !editable || Object.entries(writes).some(([key, write]) => key !== 'workOnThreads' && write.kind === 'saving'),
    act: (method, params) => send({ method, params }),
    change: (_message, call) => send(call),
    attempt: (call) => send(call).then(() => undefined),
    remove: (device) => {
      setSelected(device)
      setRemoving(device)
    },
    reload: () => undefined
  }
  const work = list?.workOnThreads
  return (
    <PageProvider value={page}>
      <div ref={root} className="dp" data-remote-devices={node} data-remote-state={state.kind}>
        <DevicesHead computerMenu={picker} find={views.length >= FIND_FROM ? { text: find, onText: setFind } : undefined} />
        <p className="dp-banner">
          <span>
            <b>You’re changing {name}</b>, not this computer.{line && <span className="dp-muted"> {line}</span>}
          </span>
          <TextButton onClick={onBack}>Back to this computer</TextButton>
        </p>
        {state.kind === 'loading' && <DelayedLoader size="small" label={`Reading ${name}'s devices`} />}
        {list && !views.length && <p className="dp-note">No devices on {name}.</p>}
        <DevicesBody
          views={views}
          notices={list?.level === 'full'}
          selected={selected}
          onShow={show}
          removing={removing}
          onRemoving={setRemoving}
          find={find}
          extra={(view) => ({ note: <>{lines(`${view.node}:`)}</>, stale: state.kind === 'stale' })}
        />
        {work && (
          <div className="dp-remote-work">
            <Line label={`Your devices can work on ${name}`} title={`Off, no other device opens or changes ${name}’s threads.`}>
              <Switch
                checked={work.on}
                label={`Your devices can work on ${name}`}
                disabled={!editable || writes['workOnThreads']?.kind === 'saving'}
                onChange={(enabled) =>
                  change('workOnThreads', {
                    method: 'devices.workOnThreads',
                    params: { enabled, revision: work.revision },
                    operation: { kind: 'workOnThreads', enabled },
                    action: 'Turn off'
                  })
                }
              />
            </Line>
            {lines('workOnThreads')}
          </div>
        )}
      </div>

      {asking && <RunningDialog ask={asking} />}
      {cut && (
        <Modal open title={`${self} will lose Full control on ${name}`} onClose={() => setCut(undefined)}>
          <p className="settings-muted">Only {name} itself can give it back.</p>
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
