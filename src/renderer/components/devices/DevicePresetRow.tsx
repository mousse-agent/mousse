import type { ReactNode } from 'react'
import { Segmented, SettingsRow } from '../settings/SettingsRow'
import { useDaemonCall } from './useDaemonCall'
import { ACCESS_PRESETS, accessPreset, shownPresetOf, type AccessPresetId } from '../../../shared/net/accessPresets'
import type { BridgeNodePolicy } from '../../../shared/net/local'
import type { Device } from '../../lib/netDevices'

const CUSTOM_DETAIL = 'These switches and the bot level match none of the three. Change them one by one, or pick one of the three.'

/**
 * The preset row itself: one of three presets above the device's single switches, or Custom with none picked. Shown
 * for this computer's devices and, read from there, for another computer's. `saving` stands in for the value while a
 * change waits for its answer. A policy that does not report every field shows nothing.
 */
export function DevicePresetView({
  node,
  policy,
  disabled,
  saving,
  onPick
}: {
  node: string
  policy: BridgeNodePolicy
  disabled: boolean
  /** Shown in place of the value while a change is on its way. */
  saving?: ReactNode
  onPick: (id: AccessPresetId) => void
}) {
  const current = shownPresetOf(policy)
  if (!current) return null
  const shown = current === 'custom' ? undefined : accessPreset(current)
  return (
    <SettingsRow
      indent
      title="Access from this device"
      titleId={`device-preset-${node}`}
      description={saving ?? (shown
        ? <span title={shown.detail}>{shown.line}</span>
        : <span title={CUSTOM_DETAIL}>Custom</span>)}
      control={<Segmented<AccessPresetId | 'custom'>
        value={current}
        ariaLabelledBy={`device-preset-${node}`}
        disabled={disabled}
        options={ACCESS_PRESETS.map((preset) => ({ value: preset.id, label: preset.label, title: preset.detail }))}
        onChange={(id) => { if (id !== 'custom') onPick(id) }}
      />}
    />
  )
}

/**
 * What another computer may do here, as one of three presets (`shared/net/accessPresets.ts`) above its single switches.
 * Fields that match none show as Custom, with no preset picked. A service that does not report every field shows none.
 */
export function DevicePresetRow({ device, onChanged }: { device: Device; onChanged: () => void }) {
  const { busy, error, call } = useDaemonCall()
  const policy = device.policy
  if (!policy) return null
  const pick = async (id: AccessPresetId) => {
    if (await call('bridge.policy', { node: device.node, ...accessPreset(id).fields })) onChanged()
  }
  return <>
    <DevicePresetView node={device.node} policy={policy} disabled={busy} onPick={(id) => void pick(id)} />
    {error && <p role="alert" className="chat-error devices-error">{error}</p>}
  </>
}
