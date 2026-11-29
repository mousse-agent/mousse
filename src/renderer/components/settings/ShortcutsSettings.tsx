import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { getCommand, type CommandId, type CommandScope, type ShortcutOverrides } from '../../../shared/commands'
import { PILL_SHORTCUT_ACTIONS, type PillShortcutCommand } from '../../../shared/pill'
import type { MousseSettings, MousseSettingsUpdate } from '../../../shared/settings'
import { setRecording } from '../../commands/commandRegistry'
import {
  applyPatch,
  interpretRecorderKey,
  proposeBinding,
  resetAllPatch,
  resetPatch,
  shortcutAnchor,
  shortcutGroups,
  shortcutRowTitle,
  shortRowTitle,
  type BindingProposal,
  type RecorderAction,
  type ShortcutRow
} from '../../commands/shortcutEditing'
import { Pencil, PictureInPicture, RotateCcw } from '../../lib/icons'
import { openSettingsSection } from '../../lib/settingsNavigation'
import { useAppStore } from '../../stores/appStore'
import { SettingsGroup, SettingsRow } from './SettingsRow'
import { SettingsSearch } from './SettingsSearch'
import { showToast } from '../ui/Toast'

const SCOPE_NOTES: Record<CommandScope, string | null> = {
  app: null,
  global: null,
  'surface-picker': 'Works while the Open menu is showing',
  'model-picker': 'Works while the model picker is open',
  'workflow-editor': 'Works in the workflow editor'
}

/** A command named in a conflict notice, which may sit in another section: a short name keeps its section. */
const title = (id: CommandId): string => {
  const command = getCommand(id)
  const short = shortRowTitle(id)
  if (!short) return command.title
  return command.scope === 'app' ? short : `${short} (${command.category})`
}

/** The scope every row of a section shares, said once under its heading; null when the rows are app-wide or mixed. */
export function sectionScope(rows: readonly ShortcutRow[]): CommandScope | null {
  const scope = rows[0]?.command.scope
  if (!scope || scope === 'app') return null
  return rows.every((row) => row.command.scope === scope) ? scope : null
}

/** What a row adds to its section: who owns a fixed key, a scope its section does not share, a shadowing command. */
export function rowNotes(row: ShortcutRow, scopeOfSection: CommandScope | null): string[] {
  const { command } = row
  const notes = [
    command.fixed
      ? command.id === 'composer.steer' ? 'Fixed shortcut' : 'Set by the editor'
      : command.scope === scopeOfSection ? null : SCOPE_NOTES[command.scope],
    row.shadowedBy ? `Not active while ${title(row.shadowedBy)} uses this shortcut` : null
  ]
  return notes.filter((note): note is string => Boolean(note))
}

/** Words that find the pointer to Settings › Pill: the desktop commands' names and what they are called. */
const DESKTOP_WORDS = [
  ...(Object.keys(PILL_SHORTCUT_ACTIONS) as PillShortcutCommand[]).map((id) => getCommand(id).title),
  'pill', 'desktop', 'global', 'other apps'
].join(' ').toLowerCase()

/** Whether the pointer to the desktop shortcuts shows under this filter: always without one. */
export function showsDesktopPointer(query: string): boolean {
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((word) => DESKTOP_WORDS.includes(word))
}

/** A row waiting for the user: a refused binding, or one that needs a choice before it is saved. */
export type Pending = { id: CommandId; refused: string } | { id: CommandId; proposal: Extract<BindingProposal, { kind: 'confirm' }> }

/**
 * Listens for one chord. While it is mounted the keyboard dispatcher and the menu run nothing, so
 * the chord reaches this button instead of the command that owns it.
 */
export function ShortcutRecorder({
  platform,
  onDone,
  onBlur
}: {
  platform: string
  onDone: (action: RecorderAction) => void
  onBlur: () => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    setRecording(true)
    ref.current?.focus()
    return () => setRecording(false)
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const action = interpretRecorderKey(
      {
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        isComposing: event.nativeEvent.isComposing
      },
      platform
    )
    if (action.type === 'ignore') return
    event.preventDefault()
    event.stopPropagation()
    onDone(action)
  }

  return (
    <button
      ref={ref}
      type="button"
      className="shortcut-recorder"
      aria-label="Press the new shortcut. Escape cancels, Backspace clears it."
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      Press keys…
    </button>
  )
}

export function ConfirmNotice({ proposal, onChoose }: { proposal: Extract<BindingProposal, { kind: 'confirm' }>; onChoose: (choice: 'replace' | 'keep' | 'cancel') => void }) {
  const { others, winner, losers, reasons } = proposal
  return (
    <div className="shortcut-notice" role="alert">
      {others.length > 0 && (
        <p>
          Also used by {others.map(title).join(', ')}.
          {winner && losers.length > 0 && ` ${title(winner)} will run and ${losers.map(title).join(', ')} will not.`}
        </p>
      )}
      {reasons.map((reason) => (
        <p key={reason}>{reason}.</p>
      ))}
      <div className="shortcut-notice-actions">
        {others.length > 0 ? (
          <>
            <button type="button" className="settings-btn" onClick={() => onChoose('replace')}>Replace</button>
            <button type="button" className="settings-btn" onClick={() => onChoose('keep')}>Keep both</button>
          </>
        ) : (
          <button type="button" className="settings-btn" onClick={() => onChoose('keep')}>Use anyway</button>
        )}
        <button type="button" className="settings-btn" onClick={() => onChoose('cancel')}>Cancel</button>
      </div>
    </div>
  )
}

/** Settings → Shortcuts: every command with its shortcut; press keys to rebind, reset one or all. Saved per profile. */
export function ShortcutsSettings({
  settings,
  onUpdate,
  initialQuery = ''
}: {
  settings: MousseSettings
  onUpdate: (partial: MousseSettingsUpdate) => Promise<void>
  /** The filter to open with: a settings search result for a shortcut fills it in. */
  initialQuery?: string
}) {
  const appPlatform = useAppStore((state) => state.appInfo?.platform)
  const platform = appPlatform ?? window.mousse.platform ?? ''
  const overrides = useMemo(() => settings.shortcuts ?? {}, [settings.shortcuts])
  const [query, setQuery] = useState(initialQuery)
  const [recordingId, setRecordingId] = useState<CommandId | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const changeButtons = useRef(new Map<CommandId, HTMLButtonElement>())
  const focusAfterRecording = useRef<CommandId | null>(null)

  const groups = useMemo(() => shortcutGroups(query, overrides, platform), [query, overrides, platform])
  const resetAll = useMemo(() => resetAllPatch(overrides, platform), [overrides, platform])
  const anyCustom = Object.keys(resetAll).length > 0

  useEffect(() => {
    if (recordingId !== null || !focusAfterRecording.current) return
    changeButtons.current.get(focusAfterRecording.current)?.focus()
    focusAfterRecording.current = null
  }, [recordingId])

  /** Saves a patch and rebinds at once: the dispatcher reads the store, not the settings round trip. True once saved. */
  const save = async (patch: ShortcutOverrides): Promise<boolean> => {
    const { setShortcuts, shortcuts: before } = useAppStore.getState()
    setSaveError(null)
    setShortcuts(applyPatch(overrides, patch, platform))
    try {
      await onUpdate({ shortcuts: patch })
      return true
    } catch {
      setShortcuts(before)
      setSaveError('Could not save the shortcut. Try again.')
      return false
    }
  }

  /** Every custom shortcut back on its default at once; Undo puts the custom ones back. */
  const resetAllShortcuts = async () => {
    const undo: ShortcutOverrides = {}
    for (const id of Object.keys(resetAll) as CommandId[]) undo[id] = overrides[id]
    if (await save(resetAll)) showToast({ message: 'Shortcuts reset', key: 'shortcuts-reset', action: { label: 'Undo', run: () => void save(undo) } })
  }

  const finishRecording = (id: CommandId, action: RecorderAction) => {
    focusAfterRecording.current = id
    setRecordingId(null)
    if (action.type === 'ignore' || action.type === 'cancel') return
    const proposal = proposeBinding(id, action.type === 'unbind' ? null : action.binding, overrides, platform)
    if (proposal.kind === 'save') void save(proposal.patch)
    else if (proposal.kind === 'refuse') setPending({ id, refused: proposal.reason })
    else if (proposal.kind === 'confirm') setPending({ id, proposal })
  }

  const choose = (choice: 'replace' | 'keep' | 'cancel') => {
    const proposal = pending && 'proposal' in pending ? pending.proposal : null
    setPending(null)
    if (!proposal || choice === 'cancel') return
    void save(choice === 'replace' && proposal.replacePatch ? proposal.replacePatch : proposal.keepPatch)
  }

  const startRecording = (id: CommandId) => {
    setPending(null)
    setRecordingId(id)
  }

  const renderRow = (row: ShortcutRow, scopeOfSection: CommandScope | null) => {
    const { command } = row
    const id = command.id
    const name = shortcutRowTitle(id)
    const recording = recordingId === id
    const notice = pending?.id === id ? pending : null
    const notes = rowNotes(row, scopeOfSection)
    return (
      <SettingsRow
        key={id}
        anchor={shortcutAnchor(id)}
        title={name}
        titleAction={row.custom ? <span className="shortcut-badge">Custom</span> : undefined}
        description={notes.length ? notes.join('. ') : undefined}
        control={
          <>
            {recording ? (
              <ShortcutRecorder
                platform={platform}
                onDone={(action) => finishRecording(id, action)}
                onBlur={() => setRecordingId((current) => (current === id ? null : current))}
              />
            ) : row.label ? (
              <kbd className="shortcut-kbd">{row.label}</kbd>
            ) : (
              <span className="settings-muted">Not set</span>
            )}
            {!command.fixed && !recording && (
              <>
                {row.custom && (
                  <button
                    type="button"
                    className="settings-icon-btn"
                    title="Reset to default"
                    aria-label={`Reset ${name} to its default shortcut`}
                    onClick={() => void save(resetPatch(id, overrides, platform))}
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
                  onClick={() => startRecording(id)}
                >
                  <Pencil size={14} />
                </button>
              </>
            )}
          </>
        }
      >
        {notice && 'refused' in notice && (
          <div className="shortcut-notice" role="alert">
            <p>That shortcut cannot be used. {notice.refused}.</p>
            <div className="shortcut-notice-actions">
              <button type="button" className="settings-btn" onClick={() => setPending(null)}>OK</button>
            </div>
          </div>
        )}
        {notice && 'proposal' in notice && <ConfirmNotice proposal={notice.proposal} onChoose={choose} />}
      </SettingsRow>
    )
  }

  return (
    <section id="shortcuts" className="settings-section">
      <div className="shortcuts-toolbar">
        <SettingsSearch className="shortcuts-search" value={query} ariaLabel="Search shortcuts" placeholder="Search shortcuts" onChange={setQuery} />
        <button type="button" className="settings-btn" disabled={!anyCustom} onClick={() => void resetAllShortcuts()}>
          Reset all
        </button>
      </div>
      {saveError && <p className="settings-error" role="alert">{saveError}</p>}
      {groups.map((group) => {
        const scope = sectionScope(group.rows)
        return (
          <SettingsGroup key={group.category} title={group.category} description={scope ? SCOPE_NOTES[scope] : undefined} className="shortcuts-group">
            {group.rows.map((row) => renderRow(row, scope))}
          </SettingsGroup>
        )
      })}
      {groups.length === 0 && <p className="settings-muted">No matching shortcuts</p>}
      {showsDesktopPointer(query) && (
        <SettingsGroup title="Desktop shortcuts" icon={PictureInPicture} className="shortcuts-group">
          <SettingsRow
            description="The pill's shortcuts work in every app. They are set on the Pill page."
            control={<button type="button" className="settings-btn" onClick={() => openSettingsSection('pill', 'pill-shortcuts')}>Open Pill</button>}
          />
        </SettingsGroup>
      )}
    </section>
  )
}
