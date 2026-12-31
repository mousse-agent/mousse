import { useCallback, useEffect, useRef, useState } from 'react'
import { formatBytes, type StorageWorktreeAction, type StorageWorktreeList, type StorageWorktreeRow } from '../../../shared/storage'
import { parseWorktreeList } from '../../../shared/storageReply'
import { ipcErrorLine } from '../../lib/errorText'
import { ArchiveRestore, ChevronRight, Scissors } from '../../lib/icons'
import { CLEANUP_COPY } from '../../lib/storageCopy'
import { groupWorktreeRows, lastCheckLine, rowDetail } from '../../lib/storageWorktrees'
import { RowMenu, type RowMenuItem } from '../integrations/RowMenu'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { SettingsSearch } from '../settings/SettingsSearch'
import { Select } from '../ui/Select'
import { Modal } from '../ui/Modal'

/** The service's reason, as a sentence after the page's own ("Couldn't trim X. Thread is in use."). */
const reasonOf = (cause: unknown): string => { const line = ipcErrorLine(cause); return line && !/[.!?]$/.test(line) ? `${line}.` : line }

const VERB: Record<StorageWorktreeAction, string> = { restore: 'restore', trim: 'trim', keepReady: 'change', forget: 'forget', remove: 'remove' }

/** Space the folders on disk hold: what is left of saved and lost worktrees is in Git, not in a folder. */
function totalLine(list: StorageWorktreeList): string {
  const onDisk = list.rows.filter((row) => row.group !== 'saved' && row.group !== 'lost')
  const unmeasured = onDisk.some((row) => row.bytes === undefined)
  return `${unmeasured ? 'At least ' : ''}${formatBytes(list.totalBytes)} in ${onDisk.length} ${onDisk.length === 1 ? 'folder' : 'folders'}.`
}

function WorktreeRow({ row, now, busy, disabled, onAction, onConfirm }: {
  row: StorageWorktreeRow
  now: number
  busy: boolean
  disabled: boolean
  onAction: (row: StorageWorktreeRow, action: StorageWorktreeAction, keepReady?: boolean) => void
  onConfirm: (row: StorageWorktreeRow, action: 'forget' | 'remove') => void
}) {
  const can = (action: StorageWorktreeAction) => row.actions.includes(action)
  const primary = can('restore') ? 'restore' : can('trim') ? 'trim' : undefined
  const items: RowMenuItem[] = [
    ...(primary === 'restore' && can('trim') ? [{ label: 'Trim', action: 'trim', onSelect: () => onAction(row, 'trim') }] : []),
    ...(can('keepReady') ? [{ label: row.keepReady ? 'Stop keeping ready' : 'Keep ready', action: 'keepReady', onSelect: () => onAction(row, 'keepReady', !row.keepReady) }] : []),
    ...(can('forget') ? [{ label: 'Forget…', action: 'forget', danger: true, onSelect: () => onConfirm(row, 'forget') }] : []),
    ...(can('remove') ? [{ label: 'Remove…', action: 'remove', danger: true, onSelect: () => onConfirm(row, 'remove') }] : [])
  ]
  const detail = rowDetail(row, now)
  return <SettingsRow
    data-testid="storage-worktree-row"
    data-row-id={row.id}
    data-group={row.group}
    title={row.label}
    description={<span title={detail}>{detail}</span>}
    control={(primary || items.length > 0) && <span className="storage-row-actions">
      {primary === 'restore' && <button type="button" className="settings-icon-btn" title="Restore" aria-label={`Restore ${row.label}`} data-action="restore" disabled={disabled} aria-busy={busy || undefined} onClick={() => onAction(row, 'restore')}>
        <ArchiveRestore size={14} />
      </button>}
      {primary === 'trim' && <button type="button" className="settings-icon-btn" title="Trim dependency folders" aria-label={`Trim ${row.label}`} data-action="trim" disabled={disabled} aria-busy={busy || undefined} onClick={() => onAction(row, 'trim')}>
        <Scissors size={14} />
      </button>}
      {items.length > 0 && <RowMenu label={`More for ${row.label}`} items={items} disabled={disabled} />}
    </span>}
  />
}

interface CleanupProps {
  hasRule: boolean
  onDone: () => void
}

export function StorageCleanupSection(props: CleanupProps) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="storage-link" data-testid="storage-manage" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      Manage folders <ChevronRight size={14} />
    </button>
    {open && <CleanupDialog {...props} onClose={() => setOpen(false)} />}
  </>
}

function CleanupDialog({ hasRule, onDone, onClose }: CleanupProps & { onClose: () => void }) {
  const [filter, setFilter] = useState('')
  const [search, setSearch] = useState({ group: '', query: '' })
  const [list, setList] = useState<StorageWorktreeList>()
  const [loadError, setLoadError] = useState('')
  const [running, setRunning] = useState(false)
  const [busyId, setBusyId] = useState<string>()
  const [confirm, setConfirm] = useState<{ row: StorageWorktreeRow; action: 'forget' | 'remove' }>()
  const [error, setError] = useState('')
  /** A plain note from the last action that found nothing to do ("Nothing to trim."). */
  const [notice, setNotice] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const mounted = useRef(true)

  const show = useCallback((reply: unknown) => {
    const parsed = parseWorktreeList(reply)
    if (!mounted.current) return
    setList(parsed); setLoadError(''); setNow(Date.now())
  }, [])
  const load = useCallback(async () => {
    try { show(await window.mousse.storage.worktrees()) }
    catch (cause) { if (mounted.current) setLoadError(`Could not list the worktrees. ${reasonOf(cause)}`.trim()) }
  }, [show])
  useEffect(() => {
    mounted.current = true
    void load()
    return () => { mounted.current = false }
  }, [load])
  // A run started elsewhere (the schedule, or one that outlived its request): the list is read again until it ends.
  useEffect(() => {
    if (!list?.running || running) return
    const timer = setTimeout(() => void load(), 5000)
    return () => clearTimeout(timer)
  }, [list, running, load])

  const cleanUp = async () => {
    setError(''); setNotice(''); setRunning(true)
    try { show(await window.mousse.storage.cleanupRun()); onDone() }
    catch (cause) {
      if (!mounted.current) return
      setError(`Cleanup did not finish. ${reasonOf(cause)}`.trim())
      await load()
    } finally { if (mounted.current) setRunning(false) }
  }
  const act = async (row: StorageWorktreeRow, action: StorageWorktreeAction, keepReady?: boolean) => {
    setError(''); setNotice(''); setBusyId(row.id)
    // Forget and Remove send back what the list showed them acting on, so the daemon acts only if it is still that.
    const options = action === 'keepReady' ? { keepReady } : action === 'forget' || action === 'remove' ? { confirm: row.confirm } : undefined
    try {
      const reply = await window.mousse.storage.worktreeAction(action, row.id, options)
      show(reply)
      if (mounted.current && typeof reply.notice === 'string') setNotice(reply.notice)
      if (action !== 'keepReady') onDone()
    } catch (cause) {
      if (!mounted.current) return
      setError(`Couldn't ${VERB[action]} ${row.label}. ${reasonOf(cause)}`.trim())
      await load()
    } finally {
      if (mounted.current) { setBusyId(undefined); setConfirm(undefined) }
    }
  }

  const busy = running || busyId !== undefined
  const groups = list ? groupWorktreeRows(list.rows) : []
  const group = groups.find((entry) => entry.group === filter) ?? groups[0]
  const query = search.group === group?.group ? search.query : ''
  const needle = query.trim().toLowerCase()
  const rows = group?.rows.filter((row) => row.label.toLowerCase().includes(needle)) ?? []
  const cleaning = running || Boolean(list?.running)
  return <>
    <Modal open className="storage-manager" title="Worktree folders" onClose={onClose}>
      <SettingsGroup
        description={list && <span data-testid="storage-cleanup-summary">{totalLine(list)} {lastCheckLine(list.lastCheck)}</span>}
        action={<button type="button" className="settings-btn" data-testid="storage-cleanup-button" title={hasRule ? undefined : CLEANUP_COPY.noRule} disabled={!hasRule || busy || cleaning} aria-busy={cleaning || undefined} onClick={() => void cleanUp()}>
          {cleaning ? 'Cleaning up…' : 'Clean up now'}
        </button>}
      >
        {!list && !loadError && <DelayedLoader size="small" label="Loading worktrees" data-testid="storage-worktrees-loading" />}
        {loadError && <p className="storage-error" role="alert" data-testid="storage-worktrees-error">{loadError}</p>}
        {list && !list.rows.length && <p className="settings-muted storage-empty">{CLEANUP_COPY.empty}</p>}
        {list?.running && !running && <p className="settings-muted storage-notice" role="status" data-testid="storage-cleanup-notice">{CLEANUP_COPY.stillRunning}</p>}
        {notice && <p className="settings-muted storage-notice" role="status" data-testid="storage-action-notice">{notice}</p>}
        {error && <p className="storage-error" role="alert" data-testid="storage-cleanup-error">{error}</p>}
      </SettingsGroup>
      {group && <>
        <div className="storage-filters">
          <Select variant="quiet" ariaLabel="Folder status" data-testid="storage-status" value={group.group}
            options={groups.map(({ group, title, rows }) => ({ value: group, label: `${title} · ${rows.length}` }))}
            onChange={(value) => { setFilter(value); setSearch({ group: value, query: '' }) }} />
          <SettingsSearch ariaLabel="Search folders" placeholder="Search folders" value={query} onChange={(query) => setSearch({ group: group.group, query })} />
        </div>
        <div className="storage-results" key={group.group} tabIndex={0} role="region" aria-label={group.title}>
          {rows.map((row) => <WorktreeRow key={row.id} row={row} now={now} busy={busyId === row.id} disabled={busy} onAction={(target, action, keepReady) => void act(target, action, keepReady)} onConfirm={(target, action) => setConfirm({ row: target, action })} />)}
          {!rows.length && <p className="settings-muted">No matching folders</p>}
        </div>
      </>}
    </Modal>
    <Modal
      open={Boolean(confirm)}
      title={confirm?.action === 'forget' ? CLEANUP_COPY.forgetTitle : CLEANUP_COPY.removeTitle}
      onClose={() => { if (!busyId) setConfirm(undefined) }}
      closeDisabled={Boolean(busyId)}
      footer={confirm && <button type="button" className="settings-btn danger" data-testid="storage-confirm-action" disabled={Boolean(busyId)} onClick={() => void act(confirm.row, confirm.action)}>
        {busyId ? (confirm.action === 'forget' ? 'Forgetting…' : 'Removing…') : confirm.action === 'forget' ? 'Forget' : 'Remove'}
      </button>}
    >
      {confirm && <div className="storage-confirm" data-testid="storage-confirm">
        <p className="storage-confirm-name">{confirm.row.label}</p>
        <p className="settings-muted">{confirm.action === 'forget' ? CLEANUP_COPY.forget : confirm.row.removeLoses ?? ''}</p>
      </div>}
    </Modal>
  </>
}
