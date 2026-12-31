import { formatBytes, type SpareWorktrees } from '../../../shared/storage'
import { Trash2 } from '../../lib/icons'
import { SPARE_COPY } from '../../lib/storageCopy'
import { SettingsRow } from '../settings/SettingsRow'
import { Checkbox } from '../ui/Tick'

/**
 * Settings → Storage → Spare worktrees: on or off, and each project's spare with its size. Removing one asks nothing:
 * it holds only files Git has, and the next one is made after the project's next new thread.
 */
export function SpareWorktreesGroup({ value, busy, onTurn, onRemove }: {
  value: SpareWorktrees
  busy: boolean
  onTurn: (on: boolean) => void
  onRemove: (id: string) => void
}) {
  return <>
    <SettingsRow
      data-testid="storage-spares"
      title={SPARE_COPY.switch}
      anchor="storage-spares"
      htmlFor="storage-spares-switch"
      description={<span title={SPARE_COPY.tooltip}>{SPARE_COPY.line}</span>}
      control={<Checkbox id="storage-spares-switch" checked={value.on} disabled={busy} onChange={(event) => onTurn(event.currentTarget.checked)} />}
    />
    {value.spares.length > 0 && <details className="storage-spare-list">
      <summary>Spare worktrees · {value.spares.length}</summary>
      {value.spares.map(({ id, label, bytes, tooLarge }) => <SettingsRow
        key={id}
        data-testid="storage-spare-row"
        title={label}
        description={tooLarge ? `${SPARE_COPY.tooLarge} · ${formatBytes(bytes)}` : formatBytes(bytes)}
        control={!tooLarge && <button type="button" className="settings-icon-btn" title="Remove" aria-label={`Remove the spare worktree of ${label}`} disabled={busy} onClick={() => onRemove(id)}>
          <Trash2 size={14} />
        </button>}
      />)}
    </details>}
  </>
}
