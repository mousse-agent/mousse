// The Automations page, a mailbox: every automation once, at the run that matters now, and beside the list that run,
// what came of it and how. Opening a run reads it; what it asks stays until it is answered.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { InboxRun } from '../../../../shared/automationInbox'
import type { AutomationItem } from '../../../../shared/automations'
import { useCommand } from '../../../commands/commandRegistry'
import { History, Inbox, Paperclip, Plus, Repeat, Search, X, type IconComponent } from '../../../lib/icons'
import { useAppStore } from '../../../stores/appStore'
import { ChatWallpaper } from '../../ChatWallpaper'
import { DeleteConfirm } from '../AutomationDialogs'
import { ownedWhenText, viewerTimeZone } from '../automationTime'
import { whenColumn } from '../DraftCard'
import { useAutomationLibrary } from '../WhoDoPickers'
import { DraftPane } from './DraftPane'
import { EditDetailsPane } from './EditDetailsPane'
import { GROUPS, inOrder, mailRows, markOf, asks, runLine, runTime, unread, type GroupKey, type MailRow } from './inboxModel'
import { closeEdit, markSeen, openAutomation, refreshInbox, setInboxFilter, useInboxStore } from './inboxStore'
import { AutomationIcon, Mark } from './RunParts'
import { RunPane } from './RunPane'
import { startAutomation } from './runThread'
import './inbox.css'

/** How often the open page reads again, for what sends no change event (bots' runs, next runs). */
const POLL_MS = 15_000

const GROUP_ICONS: Record<GroupKey, IconComponent> = { running: Repeat, new: Inbox, earlier: History }

function typing(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || Boolean(target.closest('.xterm, .monaco-editor')))
}

/** Whether focus is on the Automations page, not elsewhere in the window. */
export function pageHasFocus(doc: Pick<Document, 'activeElement' | 'querySelector'> | undefined = typeof document === 'undefined' ? undefined : document): boolean {
  const page = doc?.querySelector('[data-automations-workspace]:not([hidden])')
  const focused = doc?.activeElement
  return Boolean(page && focused && page.contains(focused))
}

export function AutomationsInbox({ active }: { active: boolean }) {
  const { index, inbox, loadError, actionError, filter, openId, runId, editing } = useInboxStore()
  const profileId = useAppStore((state) => state.profileId)
  const { library, reload: reloadLibrary } = useAutomationLibrary(profileId)
  const [deleting, setDeleting] = useState<AutomationItem | null>(null)
  /** Runs that were new since the page opened: their rows stay where they are once read. */
  const kept = useRef(new Set<string>())
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void refreshInbox()
    const offJobs = window.mousse.scheduled.onUpdated(() => { void refreshInbox() })
    const offBots = window.mousse.personalBots?.onChanged?.(() => { void refreshInbox() }) ?? (() => undefined)
    return () => { offJobs(); offBots() }
  }, [])
  useEffect(() => {
    if (!active) return kept.current.clear()
    void refreshInbox()
    reloadLibrary()
    const timer = setInterval(() => { void refreshInbox() }, POLL_MS)
    return () => clearInterval(timer)
  }, [active, reloadLibrary])

  const rows = useMemo(() => {
    const runs = inbox?.runs ?? []
    for (const run of runs) if (unread(run)) kept.current.add(run.id)
    return inOrder(mailRows(index?.items ?? [], runs, filter, kept.current))
  }, [index, inbox, filter])
  const row = rows.find((entry) => entry.id === openId)
  const run = row?.runs.find((entry) => entry.id === runId) ?? row?.run
  const loaded = Boolean(index && inbox)

  const open = (next: MailRow) => openAutomation(next.id, next.run?.id ?? null)
  // Something is always open: the first row, until the person picks one.
  useEffect(() => {
    if (active && loaded && !row && rows[0]) open(rows[0])
  }, [active, loaded, row, rows])
  useSeen(active && !editing ? run : undefined)

  useCommand('thread.new', () => { void startAutomation() }, () => active && pageHasFocus(), { keysOnly: true })

  const step = (delta: 1 | -1) => {
    const next = rows[Math.max(0, Math.min(rows.length - 1, rows.findIndex((entry) => entry.id === openId) + delta))]
    if (!next) return
    open(next)
    requestAnimationFrame(() => {
      const button = listRef.current?.querySelector<HTMLElement>('[aria-current="true"]')
      button?.focus({ preventScroll: true })
      button?.scrollIntoView?.({ block: 'nearest' })
    })
  }
  const onKeys = (event: KeyboardEvent) => {
    const key = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[event.key] as 1 | -1 | undefined
    if (!key || typing(event.target) || event.metaKey || event.ctrlKey || event.altKey) return
    event.preventDefault()
    step(key)
  }

  return (
    <div className="mail" data-testid="automations-inbox">
      <aside className="mail-list" aria-label="Automations" onKeyDown={onKeys}>
        <div className="mail-find">
          <label>
            <Search size={14} aria-hidden="true" />
            <input placeholder="Search" aria-label="Search automations" data-testid="mail-search" value={filter.text ?? ''}
              onChange={(event) => setInboxFilter({ ...filter, text: event.target.value })}
              onKeyDown={(event) => { if (event.key === 'Escape' && filter.text) { event.stopPropagation(); setInboxFilter({ ...filter, text: '' }) } }} />
          </label>
          <button type="button" className="mail-icon-btn" data-testid="mail-new" title="New automation" aria-label="New automation" onClick={() => void startAutomation()}><Plus size={17} aria-hidden="true" /></button>
        </div>
        {filter.project ? (
          <button type="button" className="mail-btn mail-only" data-testid="mail-project" title="Show every project" onClick={() => setInboxFilter({ ...filter, project: undefined })}><span>{filter.project.name}</span><X size={12} aria-hidden="true" /></button>
        ) : null}
        <div className="mail-scroll" ref={listRef} data-testid="mail-rows">
          {GROUPS.map(([key, label]) => {
            const own = rows.filter((entry) => entry.group === key)
            const Icon = GROUP_ICONS[key]
            return own.length ? (
              <section key={key} aria-label={label} data-group={key}>
                <h3 className="mail-heading"><Icon size={15} aria-hidden="true" />{label}</h3>
                {own.map((entry) => <Row key={entry.id} row={entry} open={entry.id === row?.id} onOpen={() => open(entry)} />)}
              </section>
            ) : null
          })}
          {loaded && !rows.length && (filter.text || filter.project) ? <p className="mail-note">Nothing found.</p> : null}
          {inbox?.unavailable?.map((computer) => (
            <p key={computer.node} className="mail-note" data-testid="mail-unavailable">
              {computer.reason === 'update' ? `Update Mousse on ${computer.name} to see its runs here.` : `${computer.name}’s runs can’t be read now.`}
            </p>
          ))}
        </div>
        {loadError ? <p className="mail-note" role="alert"><span title={loadError}>Automations did not load.</span> <button type="button" className="mail-link" onClick={() => void refreshInbox()}>Try again</button></p> : null}
        {actionError ? <p className="mail-note" role="alert">{actionError}</p> : null}
      </aside>

      <section className="inbox-pane" aria-label={row?.name ?? 'Automation'}>
        {active && <ChatWallpaper on="page" />}
        {!row ? loaded && !filter.text && !filter.project ? <Empty /> : null
          : editing && row.item ? <EditDetailsPane key={row.id} item={row.item} onDelete={setDeleting} />
            : row.item?.draft ? <DraftPane key={row.id} row={row} item={row.item} bots={library.bots} onBotMade={reloadLibrary} />
              : <RunPane key={row.id} row={row} run={run} />}
      </section>

      {deleting ? (
        <DeleteConfirm
          names={[deleting.name]}
          onCancel={() => setDeleting(null)}
          onDelete={async () => {
            await window.mousse.scheduled.delete(deleting.id)
            closeEdit()
            setDeleting(null)
            void refreshInbox()
          }}
        />
      ) : null}
    </div>
  )
}

/** Reads the run in front of the person once it has ended, while the window has focus: one that ends with nobody there stays new. */
function useSeen(run: InboxRun | undefined): void {
  const isNew = run && unread(run) ? run : undefined
  useEffect(() => {
    if (!isNew) return
    const read = () => { if (document.hasFocus()) void markSeen(isNew) }
    read()
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [isNew])
}

/** One automation: its name and when it ran, then what came of it. Bold until it is read, and as long as it asks. */
function Row({ row, open, onOpen }: { row: MailRow; open: boolean; onOpen: () => void }) {
  const { item, run } = row
  const now = new Date()
  const line = run ? asks(run) ? run.summary ?? runLine(run) : runLine(run)
    : item?.draft ? 'Draft' : item?.next ? `Next ${ownedWhenText(item.next.at, now, item.computer, viewerTimeZone())}` : item ? whenColumn(item, now) : ''
  return (
    <button type="button" className="mail-row" data-testid="mail-row" data-id={row.id} data-new={row.unread || item?.draft || (run && asks(run)) ? '' : undefined} aria-current={open || undefined} onClick={onOpen}>
      <span className="mail-row-icon"><AutomationIcon item={item} name={row.name} /></span>
      <span className="mail-row-name">{row.name}</span>
      <time>{item?.paused ? 'Paused' : run ? run.endedAt ? runTime(run.startedAt, now) : 'Now' : ''}</time>
      <span className="mail-row-line" data-mark={run ? markOf(run) : undefined}>
        {run ? <Mark mark={markOf(run)} /> : null}
        <span>{line}</span>
        {run?.files ? <Paperclip size={13} aria-label="Has files" /> : null}
      </span>
    </button>
  )
}

function Empty() {
  return (
    <div className="mail-empty" data-testid="mail-empty">
      <p>No automations yet</p>
      <button type="button" className="mail-btn" onClick={() => void startAutomation()}><Plus size={14} aria-hidden="true" />New automation</button>
    </div>
  )
}
