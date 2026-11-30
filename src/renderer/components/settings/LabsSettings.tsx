import { useState } from 'react'
import type { ProfilerSettings } from '../../../shared/diagnostics/profiler'
import type { MousseSettings, MousseSettingsUpdate } from '../../../shared/settings'
import { Cloud, Cpu, Gauge, MessageSquare } from '../../lib/icons'
import { showToast } from '../ui/Toast'
import { MemoryRows } from './MemoryRows'
import { SettingsAdvanced, SettingsGroup, SettingsRow, Switch } from './SettingsRow'
import { errorMessage } from '../../lib/errorText'

/** What a heap snapshot holds, said before one is written. */
export const HEAP_SNAPSHOT_WARNING = 'Holds thread text, prompts, paths and tokens. Stays on this computer; never share it.'

/**
 * Settings → Labs. Mousse ID (legacy): one switch, on by default; off, this profile's networking leaves Mousse Plus
 * alone (no sign-in, hosted relay or phone requests through it). The profiler: one switch, off by default; everything else shows only while it is on. The
 * Memory row stays in view; notices and the heap snapshot fold under Advanced. While it is on, every agent may read it
 * with the profiler tools.
 */
export function LabsSettings({ settings, onUpdate }: { settings: MousseSettings; onUpdate: (partial: MousseSettingsUpdate) => Promise<void> }) {
  const profiler = settings.experimental.profiler
  const set = (next: Partial<ProfilerSettings>) =>
    onUpdate({ experimental: { profiler: { ...profiler, ...next } } })
  return (
    <section id="labs" className="settings-section">
      <SettingsGroup title="Mousse ID" icon={Cloud}>
        <SettingsRow
          title="Mousse ID (legacy)"
          anchor="labs-plus-legacy"
          htmlFor="labs-plus-legacy"
          description={
            <span title="When off, this computer can still reach your devices over the local network, SSH, tunnels and your own relay. Your sign-in is kept for when you turn it back on.">
              Sign-in, hosted relay and phone access through the legacy service.
            </span>
          }
          control={
            <Switch
              id="labs-plus-legacy"
              label="Mousse ID (legacy)"
              checked={settings.experimental.plusLegacy !== false}
              onChange={(plusLegacy) => void onUpdate({ experimental: { plusLegacy } })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Performance" icon={Gauge}>
        <SettingsRow
          title="Performance"
          anchor="labs-hybrid-bot-faces"
          htmlFor="labs-hybrid-bot-faces"
          description={
            <span title="On: each bot's body is drawn once per state and kept as a picture, and only its flat 2D eyes move. Off: every bot face is drawn in 3D as it moves.">
              Bots use less GPU using 2D hybrid rendering
            </span>
          }
          control={
            <Switch
              id="labs-hybrid-bot-faces"
              label="Performance"
              checked={settings.experimental.hybridBotFaces === true}
              onChange={(hybridBotFaces) => void onUpdate({ experimental: { hybridBotFaces } })}
            />
          }
        />
        <SettingsRow
          title="Sidebar animations"
          anchor="labs-sidebar-animations"
          htmlFor="labs-sidebar-animations"
          description="Animate sidebar transitions, working indicators, and the read-aloud waveform."
          control={
            <Switch
              id="labs-sidebar-animations"
              label="Sidebar animations"
              checked={settings.experimental.sidebarAnimations}
              onChange={(sidebarAnimations) => void onUpdate({ experimental: { sidebarAnimations } })}
            />
          }
        />
        <SettingsRow
          title="New chat animations"
          anchor="labs-new-chat-animations"
          htmlFor="labs-new-chat-animations"
          description="Turn off for a still logo and no background wave."
          control={
            <Switch
              id="labs-new-chat-animations"
              label="New chat animations"
              checked={settings.experimental.newChatAnimations}
              onChange={(newChatAnimations) => void onUpdate({ experimental: { newChatAnimations } })}
            />
          }
        />
        <SettingsRow
          title="Shimmer animations"
          anchor="labs-shimmer-animations"
          htmlFor="labs-shimmer-animations"
          description="Animate activity labels and highlights in the sidebar."
          control={
            <Switch
              id="labs-shimmer-animations"
              label="Shimmer animations"
              checked={settings.experimental.shimmerAnimations}
              onChange={(shimmerAnimations) => void onUpdate({ experimental: { shimmerAnimations } })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Composer" icon={MessageSquare}>
        <SettingsRow
          title="Hide permissions while running"
          anchor="labs-hide-permissions-while-running"
          htmlFor="labs-hide-permissions-while-running"
          description="Hide the composer's permissions button while a thread runs; show it again once it stops."
          control={
            <Switch
              id="labs-hide-permissions-while-running"
              label="Hide permissions while running"
              checked={settings.experimental.hidePermissionsWhileRunning}
              onChange={(hidePermissionsWhileRunning) => void onUpdate({ experimental: { hidePermissionsWhileRunning } })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Profiler" icon={Cpu}>
        <SettingsRow
          title="Profiler"
          anchor="labs-profiler"
          htmlFor="labs-profiler"
          description={<span title="Samples every Mousse process about once a minute and keeps a local log of numbers only, which agents can read with the profiler tools. Off: nothing samples, logs or shows.">Memory and CPU of every Mousse process.</span>}
          control={<Switch id="labs-profiler" label="Profiler" checked={profiler.enabled} onChange={(enabled) => void set({ enabled })} />}
        />
        {profiler.enabled && <MemoryRows />}
      </SettingsGroup>
      {profiler.enabled && (
        <SettingsAdvanced>
          <SettingsGroup>
            <ProfilerAdvancedRows
              notices={settings.notifications.memoryNotices !== false}
              setNotices={(memoryNotices) => onUpdate({ notifications: { ...settings.notifications, memoryNotices } })}
            />
          </SettingsGroup>
        </SettingsAdvanced>
      )}
    </section>
  )
}

function ProfilerAdvancedRows({ notices, setNotices }: {
  notices: boolean
  setNotices: (on: boolean) => Promise<void>
}) {
  return (
    <>
      <SettingsRow
        title="Memory notices"
        anchor="labs-memory-notices"
        htmlFor="labs-memory-notices"
        description={<span title="At most once a day, with Report. The numbers are logged either way.">When memory goes above target.</span>}
        control={<Switch id="labs-memory-notices" label="Memory notices" checked={notices} onChange={(on) => void setNotices(on)} />}
      />
      <HeapSnapshotRow />
    </>
  )
}

/** Writes a service heap snapshot in one click; the row's description names what it holds. */
function HeapSnapshotRow() {
  const [busy, setBusy] = useState(false)
  const write = async () => {
    setBusy(true)
    try {
      const written = await window.mousse.diagnostics.heapSnapshot()
      showToast({ key: 'heap-snapshot', message: `Heap snapshot written (${Math.round(written.mb)} MB)`, detail: `<Mousse home>/${written.file}` })
    } catch (error) {
      showToast({ key: 'heap-snapshot', tone: 'error', message: "Couldn't write the heap snapshot.", detail: errorMessage(error) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingsRow
      title="Heap snapshot"
      anchor="labs-heap-snapshot"
      description={<span className="settings-status-warn" title={`${HEAP_SNAPSHOT_WARNING} Writing one pauses Mousse for a few seconds. Refused while a turn runs.`}>{HEAP_SNAPSHOT_WARNING}</span>}
      control={<button type="button" className="settings-btn" disabled={busy} onClick={() => void write()}>{busy ? 'Writing…' : 'Write'}</button>}
    />
  )
}
