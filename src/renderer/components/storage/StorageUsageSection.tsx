import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatBytes, type UsageGroup, type UsageGroupBy, type UsageMachine } from '../../../shared/storage'
import { ArrowDown, ArrowUp, RefreshCw, Server } from '../../lib/icons'
import { refreshComputers, useComputers } from '../../lib/computers'
import {
  SELF_MACHINE,
  formatShare,
  groupMachineUsage,
  machineUsageParts,
  measuredSnapshot,
  oldestMeasuredAt,
  offlineUsage,
  openTarget,
  otherMachines,
  readMachineUsage,
  relativeMeasuredAt,
  sortRows,
  usageNotes,
  type MachineChoice,
  type MachineUsage,
  type Sort,
  type SortKey
} from '../../lib/storageUsage'
import { isThreadShownOrOpening, openThread } from '../../lib/openThread'
import { useAppStore } from '../../stores/appStore'
import { announceHandedFileRead } from '../handedFiles/handedFileReads'
import { SettingsGroup } from '../settings/SettingsRow'
import { ARCHIVED_FILES_COPY } from '../../lib/storageCopy'
import { ipcErrorLine } from '../../lib/errorText'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { showToast } from '../ui/Toast'
import { StorageTreemap, sliceColor } from './StorageTreemap'

const GROUP_OPTIONS: ReadonlyArray<{ value: UsageGroupBy; label: string }> = [
  { value: 'project', label: 'By project' },
  { value: 'kind', label: 'By kind' },
  { value: 'thread', label: 'Top 10 threads' }
]
const NAME_HEADER: Record<UsageGroupBy, string> = { project: 'Project', kind: 'Kind', thread: 'Thread' }
const MEASURED_TOOLTIP = 'From the last measurement. Opening this page does not scan the disk.'

export interface StorageUsageViewProps {
  machines: readonly MachineChoice[]
  /** `self`, a node id, or `all`. */
  machine: string
  by: UsageGroupBy
  /** Undefined until the first answer arrives. */
  results: readonly MachineUsage[] | undefined
  loading: boolean
  sort: Sort
  now: number
  canOpen: (group: UsageGroup) => boolean
  onMachine: (machine: string) => void
  onBy: (by: UsageGroupBy) => void
  onRefresh: () => void
  onSort: (key: SortKey) => void
  onOpen: (group: UsageGroup) => void
  /** Empties this computer's browser cache; offered on the browser cache's row only when given. */
  onClearBrowserCache?: () => void
  /** The cache is being cleared. */
  clearing?: boolean
  /** What removing the files of this computer's archived threads frees; offered on the threads' files' row when given. */
  archivedFileBytes?: number
  onRemoveArchivedFiles?: () => void
}

/**
 * The Disk usage group: a donut beside the total and a compact toolbar (grouping, and the computer
 * when there is a choice), then one sortable table whose row swatches match the donut's slices. By kind,
 * Threads, Browser data and Other list their parts under them; the browser's cache can be cleared there, and the files
 * of archived threads removed.
 */
export function StorageUsageView(props: StorageUsageViewProps) {
  const { machines, machine, by, results, loading, sort, now } = props
  const groups = results ? groupMachineUsage(results, by) : []
  const total = groups.reduce((sum, group) => sum + group.bytes, 0)
  const unavailable = (results ?? []).flatMap((result) => result.status === 'unavailable' ? [result] : [])
  const unmeasured = (results ?? []).filter((result) => result.status === 'ready' && !measuredSnapshot(result))
  const measured = (results ?? []).some((result) => measuredSnapshot(result))
  const notes = results ? usageNotes(results, now) : []
  const oldest = results ? oldestMeasuredAt(results) : undefined
  const showMachine = (results?.length ?? 0) > 1
  const rows = sortRows(groups, sort)
  // Colours follow the chart's order, not the table's sort, so a row keeps its slice's colour.
  const colors = new Map(groups.map((group, index) => [group.key, sliceColor(group, index)]))
  // This computer, each other computer, and all of them: shown only when another computer exists.
  const machineOptions = [
    { value: 'self', label: SELF_MACHINE.name },
    ...machines.map((choice) => ({ value: choice.node as string, label: choice.online ? choice.name : `${choice.name} · Offline` })),
    { value: 'all', label: 'All computers' }
  ]
  const partialTotal = notes.some((note) => note.kind === 'partial')
  const sortHeader = (key: SortKey, label: string) => {
    const active = sort.key === key
    return <th scope="col" aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'} className={key === 'size' || key === 'share' ? 'storage-num' : undefined}>
      <button type="button" className="storage-sort" onClick={() => props.onSort(key)} data-testid={`storage-sort-${key}`}>
        {label}{active && (sort.direction === 'asc' ? <ArrowUp size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />)}
      </button>
    </th>
  }
  return <SettingsGroup
    anchor="storage-usage"
    title="Disk usage"
    icon={Server}
    id="storage-usage"
    action={<span className="storage-usage-actions">
      {oldest && <span className="settings-muted" data-testid="storage-measured-at" title={MEASURED_TOOLTIP}>{relativeMeasuredAt(oldest, now)}</span>}
      <button
        type="button"
        className="settings-icon-btn"
        data-testid="storage-usage-refresh"
        title={loading ? 'Measuring…' : 'Measure again'}
        aria-label={loading ? 'Measuring disk usage' : 'Measure disk usage again'}
        disabled={loading}
        aria-busy={loading || undefined}
        onClick={props.onRefresh}
      >
        <RefreshCw size={14} aria-hidden="true" className={loading ? 'icon-spin' : undefined} />
      </button>
    </span>}
  >
    <div className="storage-usage-toolbar">
      <div className="storage-usage-head">
        <div className="storage-usage-summary">
          {!results && <DelayedLoader size="small" label="Measuring disk usage" data-testid="storage-usage-loading" />}
          {results && !measured && <span className="settings-muted" data-testid="storage-usage-none">{unmeasured.length ? 'Not measured yet' : 'No usage to show.'}</span>}
          {measured && <p className="storage-usage-total" data-testid="storage-usage-total">
            {partialTotal ? 'At least ' : ''}<strong>{formatBytes(total)}</strong><span className="settings-muted"> in total</span>
          </p>}
        </div>
        <div className="storage-usage-filters">
          {machines.length > 0 && <Select variant="quiet" ariaLabel="Computer" size="small" data-testid="storage-machine-select" value={machine} onChange={props.onMachine} options={machineOptions} />}
          <Select variant="quiet" ariaLabel="Group by" size="small" data-testid="storage-groupby-select" value={by} onChange={(value) => props.onBy(value as UsageGroupBy)} options={GROUP_OPTIONS.map((option) => ({ value: option.value, label: option.label }))} />
        </div>
      </div>
    </div>
    {measured && <StorageTreemap groups={groups} />}
    {measured && <div className="storage-table-scroll"><table className="storage-table" data-testid="storage-usage-table">
      <caption className="sr-only">Disk usage by {NAME_HEADER[by].toLowerCase()}</caption>
      <thead>
        <tr>
          {sortHeader('name', NAME_HEADER[by])}
          {showMachine && by !== 'kind' && sortHeader('machine', 'Computer')}
          {sortHeader('size', 'Size')}
          {sortHeader('share', 'Share')}
        </tr>
      </thead>
      <tbody>
        {rows.map((group) => <Fragment key={group.key}><tr data-testid="storage-usage-row" data-key={group.key} data-bytes={group.bytes}>
          <th scope="row">
            <span className="storage-row-name">
              <span className="storage-swatch" data-testid="storage-usage-swatch" style={{ background: colors.get(group.key) }} aria-hidden="true" />
              {props.canOpen(group)
                ? <button type="button" className="storage-row-link" onClick={() => props.onOpen(group)}>{group.label}</button>
                : <span>{group.label}</span>}
            </span>
          </th>
          {showMachine && by !== 'kind' && <td>{group.machine?.name ?? ''}</td>}
          <td className="storage-num">{formatBytes(group.bytes)}</td>
          <td className="storage-num">{formatShare(group.share)}</td>
        </tr>
        {by === 'kind' && group.kind && results && machineUsageParts(results, group.kind).map((part) => <tr key={part.key} className="storage-part-row" data-testid="storage-usage-part" data-key={part.key} data-bytes={part.bytes}>
          <th scope="row">
            <span className="storage-part-name">
              <span>{part.label}</span>
              {part.part === 'cache' && props.onClearBrowserCache && <button
                type="button"
                className="storage-row-link"
                data-testid="storage-clear-browser-cache"
                title="Clear the browser cache. Sign-ins and site data stay."
                aria-label="Clear browser cache"
                disabled={props.clearing}
                aria-busy={props.clearing || undefined}
                onClick={props.onClearBrowserCache}
              >{props.clearing ? 'Clearing…' : 'Clear'}</button>}
              {part.part === 'thread-files' && props.archivedFileBytes ? <>
                <button type="button" className="storage-row-link" data-testid="storage-remove-archived-files" onClick={props.onRemoveArchivedFiles}>{ARCHIVED_FILES_COPY.action}</button>
                <span className="settings-muted">{formatBytes(props.archivedFileBytes)}</span>
              </> : null}
            </span>
          </th>
          <td className="storage-num">{formatBytes(part.bytes)}</td>
          <td className="storage-num">{formatShare(part.share)}</td>
        </tr>)}
        </Fragment>)}
      </tbody>
    </table></div>}
    {notes.length > 0 && <ul className="storage-notes" data-testid="storage-usage-notes">
      {notes.map((note) => <li key={note.kind} className="settings-muted" data-note={note.kind}>{note.text}</li>)}
    </ul>}
    {measured && unmeasured.length > 0 && <ul className="storage-unavailable" data-testid="storage-usage-unmeasured">
      {unmeasured.map((result) => <li key={result.machine.node} className="settings-muted">
        <strong>{result.machine.name}</strong>: Not measured yet
      </li>)}
    </ul>}
    {unavailable.length > 0 && <ul className="storage-unavailable" data-testid="storage-usage-unavailable">
      {unavailable.map((result) => <li key={result.machine.node} className="settings-muted">
        <strong>{result.machine.name}</strong>: Unavailable · {result.reason}
      </li>)}
    </ul>}
  </SettingsGroup>
}

/** Loads usage for the chosen machine or machines and opens a row's target. */
export function StorageUsageSection({ refreshKey = 0 }: { refreshKey?: number }) {
  const [machine, setMachine] = useState('self')
  const [by, setBy] = useState<UsageGroupBy>('project')
  const [results, setResults] = useState<MachineUsage[]>()
  const [loading, setLoading] = useState(false)
  const [sort, setSort] = useState<Sort>({ key: 'size', direction: 'desc' })
  const [clearing, setClearing] = useState(false)
  const [archivedFileBytes, setArchivedFileBytes] = useState(0)
  /** Removing the files of archived threads: asked about, then under way. */
  const [removing, setRemoving] = useState<'asked' | 'running'>()
  const [now, setNow] = useState(() => Date.now())
  const token = useRef(0)
  const mounted = useRef(true)
  // The other computers, and whether each is online, from the one store of computers the window keeps current.
  const { reachable } = useComputers()
  const machines = useMemo(() => otherMachines(reachable), [reachable])
  const machinesRef = useRef<MachineChoice[]>(machines)
  machinesRef.current = machines
  const threads = useAppStore((state) => state.threads)

  const load = useCallback(async (selection: string, refresh: boolean) => {
    const mine = ++token.current
    setLoading(true)
    const choices = machinesRef.current
    const targets: Array<MachineChoice | undefined> = selection === 'self' ? [undefined]
      : selection === 'all' ? [undefined, ...choices]
      : [choices.find((choice) => choice.node === selection)]
    const reads = targets.map((target): Promise<MachineUsage> => {
      if (!target) {
        if (selection !== 'self' && selection !== 'all') return Promise.resolve(offlineUsage({ node: selection, name: selection }))
        return readMachineUsage(SELF_MACHINE, () => window.mousse.storage.usage(refresh ? { refresh: true } : undefined))
      }
      const label: UsageMachine = { node: target.node, name: target.name }
      if (!target.online) return Promise.resolve(offlineUsage(label))
      return readMachineUsage(label, () => window.mousse.platformRequest.request('bridge.hub.storage', { target: target.node }))
    })
    const answers = await Promise.all(reads)
    if (!mounted.current || mine !== token.current) return
    setResults(answers)
    setNow(Date.now())
    setLoading(false)
  }, [])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => { void load(machine, false) }, [load, machine, refreshKey])

  const canOpen = useCallback((group: UsageGroup) => openTarget(group, by, threads) !== undefined, [by, threads])
  const open = (group: UsageGroup) => {
    const target = openTarget(group, by, useAppStore.getState().threads)
    if (!target) return
    if (target.type === 'policy') {
      document.getElementById(target.anchor)?.scrollIntoView({ block: 'start' })
    } else {
      void openThread(target.threadId).then(() => { if (isThreadShownOrOpening(target.threadId)) useAppStore.getState().setSettingsOpen(false) })
    }
  }
  // Only this computer's browser can be cleared from here; the numbers are measured again after it.
  const clearBrowserCache = () => {
    setClearing(true)
    void window.mousse.storage.clearBrowserCache().catch(() => undefined).then(() => {
      if (!mounted.current) return
      setClearing(false)
      return load(machine, true)
    })
  }
  // Looked at only for the view that offers it, with each new set of numbers.
  const offersArchived = machine === 'self' && by === 'kind'
  useEffect(() => {
    if (!offersArchived || !results) return
    let live = true
    window.mousse.storage.archivedFiles().then(({ bytes }) => { if (live) setArchivedFileBytes(bytes) }, () => { if (live) setArchivedFileBytes(0) })
    return () => { live = false }
  }, [offersArchived, results])
  const removeArchivedFiles = () => {
    setRemoving('running')
    void window.mousse.storage.removeArchivedFiles()
      .catch((error: unknown) => showToast({ key: 'storage-archived-files', tone: 'error', message: ipcErrorLine(error) }))
      .then(() => {
        announceHandedFileRead()
        if (!mounted.current) return
        setRemoving(undefined)
        return load(machine, true)
      })
  }
  const onSort = (key: SortKey) => setSort((current) => current.key === key ? { key, direction: current.direction === 'asc' ? 'desc' : 'asc' } : { key, direction: key === 'name' || key === 'machine' ? 'asc' : 'desc' })

  return <>
    <StorageUsageView
      machines={machines}
      machine={machine}
      by={by}
      results={results}
      loading={loading}
      sort={sort}
      now={now}
      canOpen={canOpen}
      onMachine={setMachine}
      onBy={setBy}
      onRefresh={() => void refreshComputers().then(() => load(machine, true))}
      onSort={onSort}
      onOpen={open}
      {...(machine === 'self' ? { onClearBrowserCache: clearBrowserCache, clearing } : {})}
      {...(offersArchived ? { archivedFileBytes, onRemoveArchivedFiles: () => setRemoving('asked') } : {})}
    />
    <Modal
      open={removing !== undefined}
      title={ARCHIVED_FILES_COPY.title}
      onClose={() => { if (removing !== 'running') setRemoving(undefined) }}
      closeDisabled={removing === 'running'}
      footer={<button type="button" className="settings-btn danger" data-testid="storage-remove-archived-confirm" disabled={removing === 'running'} onClick={removeArchivedFiles}>{removing === 'running' ? 'Removing…' : 'Remove'}</button>}
    >
      <div className="storage-confirm"><p className="settings-muted">{ARCHIVED_FILES_COPY.body(formatBytes(archivedFileBytes))}</p></div>
    </Modal>
  </>
}
