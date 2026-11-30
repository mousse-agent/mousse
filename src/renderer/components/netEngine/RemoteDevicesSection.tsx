import { useState, type ReactNode } from 'react'
import { Laptop, Monitor, Smartphone } from '../../lib/icons'
import { computerFailureLine } from '../../../shared/bridge/computerErrors'
import {
  cutsCaller,
  type RemoteDevice,
  type RemoteDevicePolicyChange,
  type RemoteDevicesOperation,
  type RemoteDevicesView,
  type RemoteDevicesWrite
} from '../../../shared/bridge/remoteDevices'
import { accessPreset, type AccessPresetId } from '../../../shared/net/accessPresets'
import type { NodeId } from '../../../shared/net'
import {
  dismissDevicesWrite,
  retryDevicesWrite,
  useRemoteDevices,
  writeRemoteDevices,
  type DevicesFailure,
  type DevicesWriteState,
  type RemoteDevicesState
} from '../../lib/devicesComputer'
import { DeviceAccessView } from '../devices/DeviceAccessRows'
import { DeviceBotsView } from '../devices/DeviceBotsRow'
import { DeviceLimitsDialog } from '../devices/DeviceLimitsDialog'
import { DevicePresetView } from '../devices/DevicePresetRow'
import { WorkHereRow } from '../devices/WorkHereRow'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { DevicesPane, type PaneEntry } from './DevicesPane'
import '../../styles/devices.css'
import './engine.css'

const PLATFORM_WORDS: Readonly<Record<string, string>> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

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
  if (failure === 'error') return `${name} didn't answer`
  return computerFailureLine(failure, name)
}

/** A change saved there but not applied yet, a lost answer, or the spinner while one waits: shown in place of the value. */
function WriteLine({ write, name, onRetry }: { write: DevicesWriteState | undefined; name: string; onRetry: () => void }): ReactNode {
  if (!write || write.kind === 'refused') return undefined
  if (write.kind === 'saving')
    return (
      <span className="remote-devices-saving" data-saving="">
        <DelayedLoader size="small" delayMs={0} label={`Saving on ${name}`} />
        Saving on {name}…
      </span>
    )
  return (
    <span className="remote-devices-saving">
      <span className="settings-status-warn">
        {write.denied ? `May have happened · access changed on ${name}` : 'May have happened'}
      </span>
      <button type="button" className="settings-btn" onClick={onRetry}>
        Check
      </button>
    </span>
  )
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
 * anything else shows it read-only with one line saying why. A change shows a spinner in place of its value until that
 * computer's receipt; a change that ends this computer's own Full control there asks first. Status is words only.
 */
export function RemoteDevicesSection({ node, name, picker }: { node: string; name: string; picker: ReactNode }) {
  const { state, writes } = useRemoteDevices(node)
  const [selected, setSelected] = useState<string>()
  const [limits, setLimits] = useState<RemoteDevice>()
  const [cut, setCut] = useState<Cut>()
  const view: RemoteDevicesView | undefined = state.kind === 'ready' || state.kind === 'stale' ? state.view : undefined
  const callerRow = view?.devices.find((row) => row.caller)
  const self = callerRow?.name ?? 'This computer'
  const editable = state.kind === 'ready' && state.view.level === 'full'
  const line = remoteDevicesLine(state, name, self)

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
  const writeOf = (key: string) => writes[key]
  const lineOf = (key: string) =>
    WriteLine({ write: writeOf(key), name, onRetry: () => void retryDevicesWrite(node, name, key) })
  const refusals = (prefix: string) =>
    Object.entries(writes)
      .filter(([key, write]) => key.startsWith(prefix) && write.kind === 'refused')
      .map(([key, write]) => (
        <p key={key} role="alert" className="chat-error devices-error">
          {(write as { why: string }).why}
        </p>
      ))

  const entryOf = (row: RemoteDevice): PaneEntry => {
    const policy = row.policy
    const computer = row.kind === 'computer'
    const prefix = `${row.device}:`
    // While one change of this device is on its way, its other controls wait too: each write names the row it saw.
    const waiting = Object.entries(writes).some(([key, write]) => key.startsWith(prefix) && write.kind === 'saving')
    const disabled = !editable || waiting
    // Access there is for a device that uses that computer (the local page's inbound gate); one it only uses has none.
    const usesIt = row.direction !== 'out' && !row.removing
    const policyChange = (key: string, fields: RemoteDevicePolicyChange, action = 'Lower access') =>
      change(
        `${prefix}${key}`,
        'devices.policy',
        { device: row.device, change: fields, revision: row.revision },
        { kind: 'policy', device: row.device, change: fields },
        action
      )
    const remove = () =>
      change(
        `${prefix}remove`,
        'devices.remove',
        { device: row.device, revision: row.revision },
        { kind: 'remove', device: row.device },
        'Remove',
        // A removal already started there: Remove again only finishes it.
        row.removing ? undefined : { title: `Remove ${row.name} from ${name}?`, line: `${row.name} can no longer use ${name}.` }
      )
    // Saved there, not applied by networking there yet: shown until that computer says it is.
    const pending = row.pending ? <span className="settings-status-warn">Saved on {name}, not applied yet</span> : undefined
    const words = [row.platform && (PLATFORM_WORDS[row.platform] ?? row.platform), row.version].filter(Boolean)
    const removeRow = (
      <SettingsRow
        indent
        title={row.removing ? `Removing from ${name}` : 'Remove'}
        description={
          lineOf(`${prefix}remove`) ??
          (row.removing ? (
            <span className="settings-status-warn">Started on {name}, not finished</span>
          ) : usesIt ? (
            `${row.name} can no longer use ${name}`
          ) : (
            `${name} no longer uses ${row.name}`
          ))
        }
        control={
          <button type="button" className="settings-btn danger" disabled={disabled} onClick={remove}>
            {row.removing ? 'Remove again' : 'Remove…'}
          </button>
        }
      />
    )
    return {
      node: row.device,
      name: row.name,
      icon: computer ? <Laptop size={16} /> : <Smartphone size={16} />,
      direction: row.direction,
      status: row.removing
        ? { short: 'Removing', line: `Removing from ${name}`, tone: 'warn' }
        : policy.blocked
          ? { short: 'Blocked', line: `Blocked on ${name}`, tone: 'warn' }
          : row.online
            ? { short: 'Connected', line: 'Connected', tone: 'ok' }
            : { short: 'Offline', line: 'Offline', tone: 'off' },
      quiet: state.kind === 'stale',
      menu: [],
      detail: (
        <>
          {words.length > 0 && (
            <SettingsGroup className="prov-editor-section">
              <SettingsRow title="Mousse" description={words.join(' · ')} />
            </SettingsGroup>
          )}
          {!usesIt && <SettingsGroup className="prov-editor-section">{removeRow}</SettingsGroup>}
          {usesIt && (
          <SettingsGroup title={`Access on ${name}`} className="prov-editor-section">
            <SettingsRow indent title="Connected" description={row.online ? `To ${name}` : `Not connected to ${name}`} />
            {computer && !policy.blocked && (
              <DevicePresetView
                node={row.device}
                policy={policy}
                disabled={disabled}
                saving={lineOf(`${prefix}preset`) ?? pending}
                onPick={(id: AccessPresetId) => policyChange('preset', { ...accessPreset(id).fields })}
              />
            )}
            {computer && !policy.blocked && (
              <SettingsRow
                indent
                title="Threads"
                description={
                  <span title="Private threads stay on that computer. Choosing projects per device isn't available yet.">
                    All projects, except private threads
                  </span>
                }
              />
            )}
            {!policy.blocked && policy.bots !== undefined && (
              <DeviceBotsView
                name={row.name}
                level={policy.bots}
                place={name}
                disabled={disabled}
                saving={lineOf(`${prefix}bots`)}
                onChange={(bots) => policyChange('bots', { bots })}
              />
            )}
            {computer && !policy.blocked && (
              <DeviceAccessView
                name={row.name}
                policy={policy}
                busy={disabled}
                place={name}
                saving={{ terminal: lineOf(`${prefix}terminal`), editor: lineOf(`${prefix}editor`) }}
                onSetTerminal={(terminal) => policyChange('terminal', { terminal })}
                onSetEditor={(editor) => policyChange('editor', { editor })}
                onAllow={() => undefined}
                onNotNow={() => undefined}
              />
            )}
            <SettingsRow
              indent
              title={policy.blocked ? `Blocked on ${name}` : 'Block'}
              description={
                lineOf(`${prefix}block`) ??
                lineOf(`${prefix}limits`) ??
                (policy.blocked ? `Everything from ${row.name} is refused on ${name}` : `Refuse everything from ${row.name} on ${name}, at once`)
              }
              control={
                <>
                  {computer && (
                    <button type="button" className="settings-btn" disabled={disabled} onClick={() => setLimits(row)}>
                      Limits…
                    </button>
                  )}
                  <button
                    type="button"
                    className={policy.blocked ? 'settings-btn' : 'settings-btn devices-block-btn'}
                    disabled={disabled}
                    onClick={() =>
                      change(
                        `${prefix}block`,
                        'devices.block',
                        { device: row.device, blocked: !policy.blocked, revision: row.revision },
                        { kind: 'block', device: row.device, blocked: !policy.blocked },
                        'Block'
                      )
                    }
                  >
                    {policy.blocked ? 'Unblock' : 'Block'}
                  </button>
                </>
              }
            />
            {removeRow}
          </SettingsGroup>
          )}
          {refusals(prefix)}
        </>
      )
    }
  }

  const work = view?.workOnThreads
  return (
    <>
      <div className="prov-page engine-devices remote-devices" data-remote-devices={node} data-remote-state={state.kind}>
        <div className="prov-toolbar">
          {line && (
            <p className="settings-muted devices-note remote-devices-line" role="status">
              {line}
            </p>
          )}
          <span className="engine-group-actions engine-toolbar-end">{picker}</span>
        </div>
        {state.kind === 'loading' && <DelayedLoader size="small" label={`Reading ${name}'s devices`} />}
        {view &&
          (view.devices.length ? (
            <DevicesPane entries={view.devices.map(entryOf)} selected={selected} onSelect={setSelected} busy={!editable} dots={false} place={name} />
          ) : (
            <p className="settings-muted devices-note">No devices on {name}.</p>
          ))}
      </div>

      {work && (
        <SettingsGroup title={name} icon={Monitor} className="devices-group">
          <WorkHereRow
            on={work.on}
            place={name}
            busy={!editable || writeOf('workOnThreads')?.kind === 'saving'}
            saving={lineOf('workOnThreads')}
            onChange={(enabled) =>
              change('workOnThreads', 'devices.workOnThreads', { enabled, revision: work.revision }, { kind: 'workOnThreads', enabled }, 'Turn off')
            }
          />
          {refusals('workOnThreads')}
        </SettingsGroup>
      )}

      {limits && (
        <DeviceLimitsDialog
          node={limits.device as NodeId}
          name={limits.name}
          policy={limits.policy}
          place={name}
          onClose={() => setLimits(undefined)}
          onDone={() => undefined}
          onSave={(fields) => {
            const { blocked: _blocked, ...rest } = fields
            const key = `${limits.device}:limits`
            change(
              key,
              'devices.policy',
              { device: limits.device, change: rest, revision: limits.revision },
              { kind: 'policy', device: limits.device, change: rest },
              'Lower access'
            )
          }}
        />
      )}

      {cut && (
        <Modal open title={cut.title ?? `${self} will lose Full control on ${name}`} onClose={() => setCut(undefined)}>
          <p className="settings-muted">{cut.line ?? `Only ${name} itself can give it back.`}</p>
          <div className="devices-dialog-actions">
            <button type="button" className="settings-btn" onClick={() => setCut(undefined)}>
              Cancel
            </button>
            <button
              type="button"
              className="settings-btn"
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
    </>
  )
}
