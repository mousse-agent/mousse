import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MessageSquare, Pencil, Trash2 } from '../../lib/icons'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import type { BotMemoryEntry } from '../../../shared/bots/personal/memory'
import { useBotsStore } from '../../stores/botsStore'
import { openExternalUrl } from '../PullRequestMarkdown'
import { safeWebUrl } from '../pullRequestPanelLogic'
import { Segmented } from '../settings/SettingsRow'
import { SettingsSearch } from '../settings/SettingsSearch'
import { Modal } from '../ui/Modal'
import { botSetupBlock } from './botSetup'

const NO_ENTRIES: BotMemoryEntry[] = []

type Side = 'wishes' | 'notes'

/** The owner's wishes (`owner`) and the bot's own notes (`note`, and run notes from its unattended runs). */
export function memorySplit(entries: readonly BotMemoryEntry[]): { wishes: BotMemoryEntry[]; notes: BotMemoryEntry[] } {
  return { wishes: entries.filter((entry) => entry.kind === 'owner'), notes: entries.filter((entry) => entry.kind !== 'owner') }
}

/** "3 wishes · 5 notes", leaving out an empty side; "Nothing yet" for none. */
export function memorySplitText(entries: readonly BotMemoryEntry[]): string {
  const { wishes, notes } = memorySplit(entries)
  const parts = [
    wishes.length ? `${wishes.length} ${wishes.length === 1 ? 'wish' : 'wishes'}` : '',
    notes.length ? `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}` : ''
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'Nothing yet'
}

/** "12 Nov", or "12 Nov 2025" in another year. */
function shortDate(at: string, now = new Date()): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString([], { day: 'numeric', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) })
}

/** A reply's "Saved to memory" names the words it saved, cut short: the entry they start. */
function matches(entry: BotMemoryEntry, focus: string): boolean {
  const head = focus.replace(/…$/, '').trim().toLowerCase()
  return Boolean(head) && (entry.text ?? '').replace(/\s+/g, ' ').toLowerCase().startsWith(head)
}

const WEB_ADDRESS = /https?:\/\/[^\s<>"'`]+/gi
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

/** A web address found in text, less the punctuation that ends its sentence or a closing bracket it never opened. */
function trimAddress(found: string): string {
  let end = found.length
  while (end > 0) {
    const last = found[end - 1]!
    const opener = CLOSERS[last]
    const head = found.slice(0, end)
    if ('.,;:!?'.includes(last) || (opener && head.split(opener).length < head.split(last).length)) end -= 1
    else break
  }
  return found.slice(0, end)
}

/** An entry's words with each web address as a link, shown without its scheme, that opens in the person's own browser. */
function withLinks(text: string): ReactNode {
  const parts: ReactNode[] = []
  let from = 0
  for (const match of text.matchAll(WEB_ADDRESS)) {
    const address = trimAddress(match[0])
    const url = safeWebUrl(address)
    if (!url) continue
    if (match.index > from) parts.push(text.slice(from, match.index))
    parts.push(<a key={match.index} href={url} title={url} target="_blank" rel="noopener noreferrer"
      onClick={(event) => { event.preventDefault(); openExternalUrl(url) }}>{address.replace(/^https?:\/\//i, '').replace(/\/$/, '')}</a>)
    from = match.index + address.length
  }
  if (!parts.length) return text
  if (from < text.length) parts.push(text.slice(from))
  return parts
}

function MemoryEntry({ bot, entry, focused, canEdit }: { bot: BotSummary; entry: BotMemoryEntry; focused: boolean; canEdit: boolean }) {
  // A bot of another computer is read from here at Use; editing or forgetting an entry needs Full bot access there.
  const blocked = botSetupBlock(bot)
  const [mode, setMode] = useState<'view' | 'edit' | 'forget'>('view')
  const [words, setWords] = useState(entry.text ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const row = useRef<HTMLLIElement>(null)
  const store = useBotsStore.getState
  useEffect(() => { if (focused) row.current?.scrollIntoView({ block: 'center' }) }, [focused])
  useEffect(() => { if (mode !== 'edit') setWords(entry.text ?? '') }, [entry.text, mode])
  const save = async () => {
    const text = words.trim()
    if (!text || text === entry.text) { setMode('view'); return }
    setBusy(true)
    setError(null)
    const failed = await store().editMemory(bot.id, entry.ref, text)
    setBusy(false)
    if (failed) setError(failed)
    else setMode('view')
  }
  const forget = async () => {
    setBusy(true)
    setError(null)
    const failed = await store().forgetMemory(bot.id, entry.id)
    // Forgotten, the entry leaves the list; a refusal stays on it.
    if (failed) { setBusy(false); setError(failed) }
  }
  const date = shortDate(entry.learnedAt)
  const ask = `Ask ${bot.name} about this`
  return <li ref={row} className={`bot-memory-row${focused ? ' is-focused' : ''}${mode !== 'view' ? ' is-open' : ''}`} data-memory-id={entry.id}>
    {date
      ? <time className="bot-memory-date" dateTime={entry.learnedAt} title={new Date(entry.learnedAt).toLocaleString()}>{date}</time>
      : <span className="bot-memory-date" />}
    <div className="bot-memory-body">
      {mode === 'edit'
        ? <textarea className="bot-new-text bot-memory-edit" aria-label="Memory text" value={words} disabled={busy} autoFocus
          onChange={(event) => setWords(event.target.value)}
          onKeyDown={(event) => {
            // Escape leaves the edit, not the dialog; Enter saves, Shift+Enter is a new line.
            if (event.key === 'Escape') { event.stopPropagation(); setMode('view'); setError(null) }
            if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void save() }
          }} />
        : <p className="bot-memory-text">{withLinks(entry.text ?? '')}</p>}
      {mode === 'edit' && <div className="bot-memory-confirm">
        <button type="button" disabled={busy} onClick={() => { setMode('view'); setError(null) }}>Cancel</button>
        <button type="button" className="is-strong" disabled={busy || !words.trim()} onClick={() => void save()}>Save</button>
      </div>}
      {mode === 'forget' && <div className="bot-memory-confirm" role="group" aria-label="Forget this?">
        <span className="bot-memory-ask">Forget this?</span>
        <button type="button" disabled={busy} onClick={() => setMode('view')}>Cancel</button>
        <button type="button" className="is-danger" disabled={busy} onClick={() => void forget()}>Forget</button>
      </div>}
      {error && <p className="bot-memory-error" role="alert">{error}</p>}
    </div>
    {mode === 'view' && <div className="bot-memory-actions">
      {canEdit && <button type="button" className="bot-memory-icon" aria-label="Edit" title={blocked ?? 'Edit'} disabled={Boolean(blocked)}
        onClick={() => { setMode('edit'); setError(null) }}><Pencil size={14} /></button>}
      <button type="button" className="bot-memory-icon" aria-label={ask} title={ask} onClick={() => store().askAboutMemory(bot.id, entry.text ?? '')}><MessageSquare size={14} /></button>
      <button type="button" className="bot-memory-icon is-danger" aria-label="Forget" title={blocked ?? 'Forget'} disabled={Boolean(blocked)}
        onClick={() => { setMode('forget'); setError(null) }}><Trash2 size={14} /></button>
    </div>}
  </li>
}

/**
 * A bot's memory in full, one side at a time: what the owner asked it to keep, or its own notes, newest first, each
 * with its date. Search narrows both sides and each tab counts its matches. Each entry offers Edit, Ask, which quotes
 * it in the composer, and Forget (after a confirm). On a bot of another computer at Use, Edit and Forget are greyed
 * with the reason (`botSetupBlock`); reading and Ask work.
 */
export function BotMemoryDialog({ bot, focus }: { bot: BotSummary; focus?: string }) {
  const entries = useBotsStore((s) => s.memory[bot.id])
  const error = useBotsStore((s) => s.memoryError[bot.id])
  const canEdit = useBotsStore((s) => !s.memoryEditMissing)
  const [query, setQuery] = useState('')
  const all = useMemo(() => memorySplit([...(entries ?? NO_ENTRIES)].reverse()), [entries])
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase()
    if (!words) return all
    const hit = (entry: BotMemoryEntry) => (entry.text ?? '').toLowerCase().includes(words)
    return { wishes: all.wishes.filter(hit), notes: all.notes.filter(hit) }
  }, [all, query])
  // It opens on the side holding the entry a reply saved, else on the owner's wishes unless only notes exist. Once
  // the memory has loaded that side stays until the owner picks the other, so forgetting the last wish does not jump.
  const opening = useMemo<Side>(() => {
    const saved = focus ? [...all.wishes, ...all.notes].find((entry) => matches(entry, focus)) : undefined
    if (saved) return saved.kind === 'owner' ? 'wishes' : 'notes'
    return !all.wishes.length && all.notes.length ? 'notes' : 'wishes'
  }, [all, focus])
  const [picked, setPicked] = useState<Side | null>(null)
  useEffect(() => { if (entries && !picked) setPicked(opening) }, [entries, picked, opening])
  const side = picked ?? opening
  const list = side === 'wishes' ? shown.wishes : shown.notes
  const notesName = `${bot.name}'s notes`
  // The entry a reply saved is highlighted only until the owner searches.
  const target = query ? undefined : focus
  const count = (n: number): ReactNode => entries ? <> <span className="bot-memory-count">{n}</span></> : null
  return <Modal open title="Memory" className="chat-dialog bot-dialog bot-memory-dialog" onClose={() => useBotsStore.getState().closeMemory()}>
    <div className="bot-memory-tools">
      <Segmented value={side} onChange={setPicked} ariaLabel="Show" options={[
        { value: 'wishes', label: <>Your wishes{count(shown.wishes.length)}</> },
        { value: 'notes', label: <><span className="bot-memory-tab-name">{notesName}</span>{count(shown.notes.length)}</> }
      ]} />
      <SettingsSearch className="bot-memory-search" value={query} onChange={setQuery} ariaLabel="Search memory" />
    </div>
    <div className="bot-memory-list">
      {list.length
        ? <ul aria-label={side === 'wishes' ? 'Your wishes' : notesName}>
          {list.map((entry) => <MemoryEntry key={entry.id} bot={bot} entry={entry} canEdit={canEdit} focused={Boolean(target) && matches(entry, target!)} />)}
        </ul>
        : <p className="bot-memory-empty">
          {!entries ? (error ?? 'Loading…') : query.trim() ? 'Nothing matches.' : side === 'wishes' ? 'Nothing yet. Tell it what to remember.' : 'Nothing yet.'}
        </p>}
    </div>
  </Modal>
}
