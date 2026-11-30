import { useEffect, useRef, useState } from 'react'
import {
  bindingFor,
  defaultBindingFor,
  formatBinding,
  getCommand,
  resolveBinding,
  sameBinding,
  type CommandId,
  type ShortcutOverrides
} from '../../../shared/commands'
import { PILL_SHORTCUT_ACTIONS, type PillShortcutCommand, type PillShortcutStatus } from '../../../shared/pill'
import { proposeBinding, resetPatch, type RecorderAction } from '../../commands/shortcutEditing'
import { Keyboard, Pencil, RotateCcw } from '../../lib/icons'
import { useAppStore } from '../../stores/appStore'
import { CopyButton } from './IconButtons'
import { SettingsGroup, SettingsRow } from './SettingsRow'
import { ConfirmNotice, ShortcutRecorder, type Pending } from './ShortcutsSettings'

const COMMANDS = Object.keys(PILL_SHORTCUT_ACTIONS) as PillShortcutCommand[]

/** What a binding's registration says on its row (rule 14): nothing while it works. */
const STATUS_TEXT: Record<NonNullable<PillShortcutStatus['bindings'][PillShortcutCommand]>, string | null> = {
  registered: null,
  'in-use': 'In use by another app',
  duplicate: 'Another pill shortcut uses these keys',
  unsupported: 'This system cannot use these keys'
}

/**
 * The command a person binds in their system's shortcut settings where Mousse cannot (a Wayland session): the
 * launcher main reports (an AppImage path, the installed executable, or `npx electron .` in development), then the
 * action. `mousse` only when main is too old to say.
 */
export const pillCommandLine = (id: PillShortcutCommand, launch: PillShortcutStatus['launchCommand']): string =>
  `${launch?.command ?? 'mousse'} --pill=${PILL_SHORTCUT_ACTIONS[id]}`

/** The desktop shortcuts' registration as main reports it; null until the first answer. */
function useShortcutStatus(): PillShortcutStatus | null {
  const [status, setStatus] = useState<PillShortcutStatus | null>(null)
  useEffect(() => {
    let live = true
    const api = window.mousse.pill
    if (!api) return
    const stop = api.onShortcutStatusChanged((next) => { if (live) setStatus(next) })
    api.shortcutStatus().then((next) => { if (live) setStatus((current) => current ?? next) }).catch(() => undefined)
    return () => {
      live = false
      stop()
    }
  }, [])
  return status
}

/**
 * Settings › Pill › Shortcuts: the five desktop commands, edited with the Shortcuts page's recorder. Overrides are
 * saved in `settings.pill.shortcuts`; the in-app list on the Shortcuts page never shows them. In a Wayland session
 * Mousse cannot hold keys while another app has focus, so the rows show the command to bind in the system instead.
 */
export function PillShortcuts({ overrides, onSave }: { overrides: ShortcutOverrides; onSave: (patch: ShortcutOverrides) => Promise<boolean> }) {
  const appPlatform = useAppStore((state) => state.appInfo?.platform)
  const platform = appPlatform ?? window.mousse.platform ?? ''
  const status = useShortcutStatus()
  const [recordingId, setRecordingId] = useState<CommandId | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const changeButtons = useRef(new Map<CommandId, HTMLButtonElement>())
  const focusAfterRecording = useRef<CommandId | null>(null)

  useEffect(() => {
    if (recordingId !== null || !focusAfterRecording.current) return
    changeButtons.current.get(focusAfterRecording.current)?.focus()
    focusAfterRecording.current = null
  }, [recordingId])

  if (status?.waylandFallback) {
    const launch = status.launchCommand
    return (
      <SettingsGroup
        title="Desktop shortcuts"
        icon={Keyboard}
        anchor="pill-shortcuts"
        description={launch?.isDevelopment
          ? "Shortcuts set in Mousse may not work in this Wayland session. This is a development build: in your system's keyboard settings, add a shortcut for each command below that runs in the Mousse checkout folder."
          : "Shortcuts set in Mousse may not work in this Wayland session. In your system's keyboard settings, add a shortcut for each command below."}
      >
        {COMMANDS.map((id) => (
          <SettingsRow
            key={id}
            title={getCommand(id).title}
            description={<code>{pillCommandLine(id, launch)}</code>}
            control={<CopyButton text={pillCommandLine(id, launch)} label={`Copy the ${getCommand(id).title} command`} />}
          />
        ))}
      </SettingsGroup>
    )
  }

  /** Another desktop command already on these keys: main would register only the first. */
  const takenBy = (id: PillShortcutCommand, binding: string): PillShortcutCommand | undefined => {
    const resolved = resolveBinding(binding, platform)
    return COMMANDS.find((other) => {
      if (other === id) return false
      const current = bindingFor(other, overrides, platform)
      return current !== null && resolveBinding(current, platform) === resolved
    })
  }

  const finishRecording = (id: PillShortcutCommand, action: RecorderAction) => {
    focusAfterRecording.current = id
    setRecordingId(null)
    if (action.type === 'ignore' || action.type === 'cancel') return
    const binding = action.type === 'unbind' ? null : action.binding
    const other = binding === null ? undefined : takenBy(id, binding)
    if (other) {
      setPending({ id, refused: `${getCommand(other).title} uses it` })
      return
    }
    const proposal = proposeBinding(id, binding, overrides, platform)
    if (proposal.kind === 'save') void onSave(proposal.patch)
    else if (proposal.kind === 'refuse') setPending({ id, refused: proposal.reason })
    else if (proposal.kind === 'confirm') setPending({ id, proposal })
  }

  const choose = (choice: 'replace' | 'keep' | 'cancel') => {
    const proposal = pending && 'proposal' in pending ? pending.proposal : null
    setPending(null)
    if (proposal && choice !== 'cancel') void onSave(proposal.keepPatch)
  }

  return (
    <SettingsGroup title="Desktop shortcuts" icon={Keyboard} anchor="pill-shortcuts" className="shortcuts-group" description="These work in every app while Show the pill is on.">
      {COMMANDS.map((id) => {
        const name = getCommand(id).title
        const binding = bindingFor(id, overrides, platform)
        const custom = overrides[id] !== undefined && !sameBinding(binding, defaultBindingFor(id, platform), platform)
        const recording = recordingId === id
        const notice = pending?.id === id ? pending : null
        const state = binding === null ? undefined : status?.bindings[id]
        const problem = state ? STATUS_TEXT[state] : null
        return (
          <SettingsRow
            key={id}
            title={name}
            titleAction={custom ? <span className="shortcut-badge">Custom</span> : undefined}
            description={problem ? <span className="settings-status-warn">{problem}</span> : undefined}
            control={
              <>
                {recording ? (
                  <ShortcutRecorder
                    platform={platform}
                    onDone={(action) => finishRecording(id, action)}
                    onBlur={() => setRecordingId((current) => (current === id ? null : current))}
                  />
                ) : binding ? (
                  <kbd className="shortcut-kbd">{formatBinding(binding, platform)}</kbd>
                ) : (
                  <span className="settings-muted">Not set</span>
                )}
                {!recording && (
                  <>
                    {custom && (
                      <button
                        type="button"
                        className="settings-icon-btn"
                        title="Reset to default"
                        aria-label={`Reset ${name} to its default shortcut`}
                        onClick={() => void onSave(resetPatch(id, overrides, platform))}
                      >
                        <RotateCcw size={14} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="settings-icon-btn"
                      title="Change shortcut"
                      aria-label={`Change ${name} shortcut`}
                      ref={(node) => {
                        if (node) changeButtons.current.set(id, node)
                        else changeButtons.current.delete(id)
                      }}
                      onClick={() => {
                        setPending(null)
                        setRecordingId(id)
                      }}
                    >
                      <Pencil size={14} />
                    </button>
                  </>
                )}
              </>
            }
          >
            {/* Only a notice makes the row a two-part row: an empty slot would still count as a body. */}
            {notice ? (
              'refused' in notice ? (
                <div className="shortcut-notice" role="alert">
                  <p>That shortcut cannot be used. {notice.refused}.</p>
                  <div className="shortcut-notice-actions">
                    <button type="button" className="settings-btn" onClick={() => setPending(null)}>OK</button>
                  </div>
                </div>
              ) : (
                <ConfirmNotice proposal={notice.proposal} onChoose={choose} />
              )
            ) : null}
          </SettingsRow>
        )
      })}
    </SettingsGroup>
  )
}
