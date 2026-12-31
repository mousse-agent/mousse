import { useCallback, useEffect, useMemo, useState } from 'react'
import { CUA_DRIVER_VERSION, type ComputerUseStatus } from '../../../shared/computerUse'
import { normalizeAgentAccessSettings, type MousseSettings, type MousseSettingsUpdate } from '../../../shared/settings'
import { ArrowUp, Copy, Monitor, RefreshCw, RotateCcwArrow } from '../../lib/icons'
import { Turning } from '../../lib/turning'
import { showToast } from '../ui/Toast'
import { SettingsGroup, SettingsRow, Switch } from './SettingsRow'
import '../../styles/computerUse.css'
import { errorMessage } from '../../lib/errorText'

/** Why Mousse finds or installs Cua Driver instead of shipping it, for the status row's tooltip. */
export const CUA_DRIVER_WHY = 'Cua Driver (MIT) is found or installed, not bundled: it is about 65 MB per platform, and on macOS its own signed app keeps the Accessibility and Screen Recording grants. Each Mousse uses one version of it and updates it along with Mousse. Mousse runs it with its usage telemetry off.'

/** The status word, in plain words. */
export function driverStateText(status: ComputerUseStatus | null): string {
  if (!status) return 'Checking…'
  if (status.state === 'installing') return 'Installing…'
  if (status.update === 'waiting') return 'Update waiting'
  if (status.update === 'running') return 'Updating…'
  if (status.update === 'failed') return 'Update failed'
  if (status.state === 'found') return 'Installed'
  if (status.state === 'broken') return "Didn't start"
  return 'Not installed'
}

/**
 * How the found driver differs from the version this Mousse uses, in a few words; nothing when it is that version or
 * is being updated to it.
 */
export function driverPinText(status: ComputerUseStatus): string | undefined {
  if (status.state !== 'found' || !status.pin || status.pin === 'same' || status.update === 'waiting' || status.update === 'running') return undefined
  const pinned = `v${status.pinnedVersion ?? CUA_DRIVER_VERSION}`
  if (status.source !== 'chosen' && status.pin === 'newer') return `newer than ${pinned}`
  return `Mousse uses ${pinned}`
}

/** Where the driver came from, in a few words. */
function sourceText(status: ComputerUseStatus): string | undefined {
  if (status.source === 'chosen') return 'chosen by you'
  if (status.source === 'path') return 'on the PATH'
  if (status.source === 'default') return 'installer folder'
  return undefined
}

interface Client {
  status(refresh?: boolean): Promise<ComputerUseStatus>
  install(): Promise<ComputerUseStatus>
}

function useClient(): Client | null {
  return useMemo(() => {
    const transport = window.mousse?.platformRequest
    if (!transport) return null
    return {
      status: (refresh) => transport.request<ComputerUseStatus>('computerUse.status', refresh ? { refresh: true } : {}),
      install: () => transport.request<ComputerUseStatus>('computerUse.install', {})
    }
  }, [])
}

/**
 * Settings → Computer use: whether agents may see and operate apps on this computer (on by default for threads; a bot
 * needs "use the computer"), and Cua Driver's state, with Install, Check again and a chosen driver. Install also turns
 * "Agents can use this computer" on, once the driver it installed runs.
 */
export function ComputerUseSettings({ settings, onUpdate }: { settings: MousseSettings; onUpdate: (partial: MousseSettingsUpdate) => Promise<void> }) {
  const access = normalizeAgentAccessSettings(settings.agentAccess)
  const client = useClient()
  const [status, setStatus] = useState<ComputerUseStatus | null>(null)
  const [busy, setBusy] = useState<'check' | 'install' | 'update' | null>(null)

  const load = useCallback(async (refresh: boolean) => {
    if (!client) return
    try {
      setStatus(await client.status(refresh))
    } catch (error) {
      showToast({ key: 'computer-use', tone: 'error', message: "Couldn't check Cua Driver.", detail: errorMessage(error) })
    }
  }, [client])

  // Looks again whenever the chosen driver changes.
  useEffect(() => { void load(false) }, [load, access.computerDriver])
  // Mousse's own update of the driver started, ended or failed.
  useEffect(() => window.mousse?.computerUse?.onDriverChanged?.(() => void load(false)), [load])

  // Always the whole setting: a partial write must not drop the approvals switch or the computer list.
  const save = (next: Partial<typeof access>) => onUpdate({ agentAccess: { ...access, ...next } })

  const check = async () => {
    setBusy('check')
    try { await load(true) } finally { setBusy(null) }
  }
  const install = async () => {
    if (!client) return
    setBusy('install')
    setStatus((current) => (current ? { ...current, state: 'installing', error: undefined } : current))
    try {
      const next = await client.install()
      setStatus(next)
      if (next.state === 'found') showToast({ key: 'computer-use', message: `Cua Driver ${next.version ?? ''} installed.`.replace('  ', ' ') })
      // Installing is asking for computer use: it is on once the driver runs, never after a failed install.
      if (next.state === 'found' && !next.error && !access.computerUse) await save({ computerUse: true })
    } catch (error) {
      showToast({ key: 'computer-use', tone: 'error', message: "Couldn't install Cua Driver.", detail: errorMessage(error) })
      await load(true)
    } finally {
      setBusy(null)
    }
  }
  // Update (an older driver while computer use is off) and Retry (after an update failed): the pinned version.
  const update = async () => {
    if (!client) return
    setBusy('update')
    setStatus((current) => (current ? { ...current, update: 'running', updateError: undefined } : current))
    try {
      const next = await client.install()
      setStatus(next)
      if (next.pin === 'same') showToast({ key: 'computer-use', message: `Cua Driver updated to v${next.version}.` })
    } catch (error) {
      showToast({ key: 'computer-use', tone: 'error', message: "Couldn't update Cua Driver.", detail: errorMessage(error) })
      await load(true)
    } finally {
      setBusy(null)
    }
  }
  const choose = async () => {
    const path = await window.mousse?.computerUse?.chooseDriver()
    if (path) await save({ computerDriver: path })
  }
  const copyCommand = async () => {
    if (!status?.installCommand) return
    try {
      await navigator.clipboard.writeText(status.installCommand)
      showToast({ key: 'computer-use', message: 'Install command copied.' })
    } catch {
      showToast({ key: 'computer-use', tone: 'error', message: "Couldn't copy the command." })
    }
  }

  const state = status?.state
  const updating = status?.update === 'waiting' || status?.update === 'running' || busy === 'update'
  const tone = updating ? 'muted' : status?.update === 'failed' ? 'warn' : state === 'found' ? 'ok' : state === 'broken' ? 'bad' : state === 'missing' ? 'warn' : 'muted'
  const needsInstall = state === 'missing' || state === 'broken'
  const installing = state === 'installing' || busy === 'install'
  const source = status ? sourceText(status) : undefined
  const pinned = `v${status?.pinnedVersion ?? CUA_DRIVER_VERSION}`
  const pinText = status ? driverPinText(status) : undefined
  // An older driver Mousse found by itself that is not updating: computer use is off, or its update was tried already.
  const canUpdate = state === 'found' && status?.source !== 'chosen' && status?.pin === 'older' && !updating
  const updateError = status?.update === 'failed' ? `Couldn't update to ${pinned}: ${status.updateError ?? 'the installer failed.'}` : undefined
  const busyAny = busy !== null || installing || updating

  return (
    <section id="computer" className="settings-section">
      <SettingsGroup title="Cua Driver" icon={Monitor}>
        <SettingsRow
          title={<span title={CUA_DRIVER_WHY}>Cua Driver</span>}
          anchor="computer-driver"
          className="cu-driver-row"
          description={
            <span className="cu-status" data-testid="computer-driver-status" aria-live="polite">
              <span className={`cu-state cu-state-${tone}`} title={status?.update === 'waiting' ? 'It updates once no agent is using it.' : undefined}>
                {installing ? 'Installing…' : busy === 'update' && !status?.update ? 'Updating…' : driverStateText(status)}
              </span>
              {status?.version && <span className="cu-pill">{updating ? `v${status.version} → ${pinned}` : `v${status.version}`}</span>}
              {pinText && <span className="cu-quiet" title={status?.source === 'chosen' ? 'The driver you chose is used as it is.' : 'Mousse never goes back to an older version.'}>{pinText}</span>}
              {!pinText && !updating && source && state === 'found' && <span className="cu-quiet">{source}</span>}
            </span>
          }
          control={
            <span className="cu-actions">
              {(canUpdate || status?.update === 'failed') && status?.installable && (
                <button
                  type="button"
                  className="settings-icon-btn cu-icon-btn cu-icon-accent"
                  title={status?.update === 'failed' ? `Try the update to ${pinned} again` : `Update to ${pinned}`}
                  aria-label={status?.update === 'failed' ? `Try the update to ${pinned} again` : `Update to ${pinned}`}
                  disabled={busyAny}
                  onClick={() => void update()}
                >
                  {status?.update === 'failed' ? <RotateCcwArrow size={15} /> : <ArrowUp size={15} />}
                </button>
              )}
              <button
                type="button"
                className="settings-icon-btn cu-icon-btn"
                title="Check again"
                aria-label="Check again"
                disabled={busyAny}
                onClick={() => void check()}
              >
                {busy === 'check' ? <Turning className="icon-spin"><RefreshCw size={15} /></Turning> : <RefreshCw size={15} />}
              </button>
              {(needsInstall || installing) && status?.installable && (
                <button type="button" className="cu-btn cu-btn-primary" disabled={installing} onClick={() => void install()}>
                  {installing ? 'Installing…' : state === 'broken' ? 'Reinstall' : 'Install'}
                </button>
              )}
            </span>
          }
        />
        <div className={`cu-panel${status?.path || status?.error || updateError || (needsInstall && status?.installCommand) ? ' open' : ''}`} aria-hidden={!(status?.path || status?.error || updateError)}>
          <div className="cu-panel-inner">
            {status?.path && <code className="cu-path" title={status.path}>{status.path}</code>}
            {status?.error && <p className="cu-error settings-status-bad">{status.error}</p>}
            {updateError && !status?.error && <p className="cu-error settings-status-bad" role="alert">{updateError}</p>}
            {needsInstall && status?.installCommand && !installing && (
              <p className="cu-command">
                <span className="cu-quiet">Or run</span>
                <code title={status.installCommand}>{status.installCommand}</code>
                <button type="button" className="settings-icon-btn cu-icon-btn" title="Copy" aria-label="Copy the install command" onClick={() => void copyCommand()}>
                  <Copy size={14} />
                </button>
              </p>
            )}
          </div>
        </div>
        <SettingsRow
          title="Driver"
          anchor="computer-driver-path"
          description={access.computerDriver ? <span title={access.computerDriver}>Your choice</span> : 'Found automatically'}
          control={
            <span className="cu-actions">
              {access.computerDriver && (
                <button type="button" className="cu-btn" onClick={() => void save({ computerDriver: '' })}>Automatic</button>
              )}
              <button type="button" className="cu-btn" onClick={() => void choose()}>Choose…</button>
            </span>
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Agents">
        <SettingsRow
          title="Agents can use this computer"
          anchor="computer-agents"
          htmlFor="computer-agents"
          description={<span title={'Threads get it by default. A bot needs "Use the computer" in its About, and the threads it starts get it only while it has that.'}>Threads by default; bots when allowed.</span>}
          control={<Switch id="computer-agents" label="Agents can use this computer" checked={access.computerUse} onChange={(computerUse) => void save({ computerUse })} />}
        />
      </SettingsGroup>
    </section>
  )
}
