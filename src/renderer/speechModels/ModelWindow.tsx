import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import type { PhoneSpeechKind } from '../../shared/speechRelay'
import { Modal } from '../components/ui/Modal'
import { errorText } from '../lib/errorText'
import { ArrowDown, ArrowUp, Check, Download, Laptop, Loader2, Monitor, Plus, RefreshCw, RotateCcw, Search, Trash2, X } from '../lib/icons'
import { ProviderIcon } from '../lib/providerIcons'
import { providersApi } from '../lib/providersComputer'
import { useSpeechConnections, type SpeechConnectionsRead } from '../speech/speechConnections'
import { connectable, ConnectProvider } from './ConnectProvider'
import { SPEECH_KINDS } from './speechKinds'
import { useOnlineVoiceModels } from './useOnlineVoiceModels'
import { cancelDownload, readComputerAgain } from './modelStates'
import { columnsOf, matches, sortRows, type ModelColumn, type ModelSort } from './modelColumns'
import { canDelete, deleteRow, pickRow, useSpeechCatalogue, type Catalogue, type ModelPlace, type ModelRow } from './speechCatalogue'
import { useLeaving } from './useLeaving'
import '../styles/speech.css'

const whatIsSent = (kind: PhoneSpeechKind): string => (kind === 'dictation' ? 'Your voice' : 'The text of replies')

/** Who gets the voice or the text, in one line. */
function sentTo(kind: PhoneSpeechKind, provider: string): string {
  const what = whatIsSent(kind)
  const gateway = ['OpenRouter', 'OpenRouter (chat)', 'Vercel AI Gateway'].includes(provider)
  return `${what} is sent to ${provider}${gateway ? ' and the model’s maker' : ''}.`
}

/**
 * "Browse all models" of this computer. It is also what a first recording or a first message to read opens, and goes on
 * with that once a model is chosen.
 */
export function ModelWindow({ kind, onClose }: { kind: PhoneSpeechKind; onClose: () => void }) {
  const online = useOnlineVoiceModels(true)
  const catalogue = useSpeechCatalogue(kind, online, true)
  const read = useSpeechConnections()
  return <ModelBrowser kind={kind} catalogue={catalogue} read={read} onPick={(row) => pickRow(kind, row)} onClose={onClose} />
}

interface ModelBrowserProps {
  kind: PhoneSpeechKind
  /** The other computer whose own models these are; without one they are what this computer can use. */
  computer?: { node: string; name: string }
  catalogue: Catalogue
  read: SpeechConnectionsRead
  /** Uses a model that is ready, which also closes the window, or downloads one that is not. */
  onPick(row: ModelRow): void
  onClose(): void
}

/** The model window, and Connect provider in its place while there is no online provider to browse. */
export function ModelBrowser(props: ModelBrowserProps) {
  const { kind, computer, read, onPick, onClose } = props
  const [connecting, setConnecting] = useState(false)
  const [at, setAt] = useState<string | undefined>()
  const { leaving, leave } = useLeaving()
  const { what } = SPEECH_KINDS[kind]
  if (connecting) {
    return (
      <ConnectProvider
        computer={computer}
        connections={read.connections}
        only={what}
        leaving={leaving}
        onClose={() => leave(() => setConnecting(false))}
        onConnected={(id) => leave(() => { setAt(`online:${id}`); setConnecting(false) })}
      />
    )
  }
  // An older or closed-off computer's providers are not known, and none can be connected there from here.
  const canConnect = (!computer || read.connections !== undefined) && connectable(read.connections, what).length > 0
  return (
    <Browse
      {...props}
      at={at}
      leaving={leaving}
      onPick={(row) => (row.ready ? leave(() => onPick(row)) : onPick(row))}
      onClose={() => leave(onClose)}
      onConnect={canConnect ? () => leave(() => setConnecting(true)) : undefined}
    />
  )
}

/** Every listening or speaking model, by where it runs. One click downloads a model or uses it. */
function Browse({ kind, computer, catalogue, read, at, leaving, onPick, onClose, onConnect }: ModelBrowserProps & { at?: string; leaving: boolean; onConnect?: () => void }) {
  const { places, current } = catalogue
  // Opens where the choice runs; until its models are read that place may not be there yet.
  const [chosenPlace, setPlace] = useState<string | null>(at ?? null)
  const place = places.find((entry) => entry.id === (chosenPlace ?? current?.place)) ?? arriving(at, chosenPlace, read) ?? places[0]!
  const provider = place.kind === 'online' ? place.id.slice('online:'.length) : ''
  const [text, setText] = useState('')
  const [sort, setSort] = useState<ModelSort | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState<readonly string[]>([])
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const find = text.trim()
  const rankOf = useFrozenRanks(catalogue)

  const show = (id: string): void => {
    setPlace(id)
    setText('')
    setSort(null)
    setProblem(null)
  }

  const shown = (find ? places : [place]).flatMap((entry) => {
    const columns = columnsOf(kind, entry)
    const rows = sortRows(find ? entry.rows.filter((row) => matches(row, find)) : entry.rows, columns, find ? null : sort, rankOf)
    return rows.length > 0 ? [{ place: entry, columns, sections: sectionsOf(kind, entry, rows) }] : []
  })
  const rows = shown.flatMap(({ sections }) => sections.flatMap((section) => section.rows))
  // One tab stop in the list: the row last focused, else the first.
  const stop = rows.some((row) => row.key === focusedKey) ? focusedKey : rows[0]?.key
  const failed = (find ? places : [place]).flatMap((entry) => entry.rows).find((row) => row.state?.status === 'error')
  const online = [...places.filter((entry) => entry.kind === 'online'), ...(places.includes(place) ? [] : [place])]
  // What this computer asks another one for is its own choice; that computer goes on with the one it made itself.
  const note = place.note ?? (place.kind === 'computer' && !computer ? `${whatIsSent(kind)} is sent to ${place.name}. Its own choice stays as it is.` : undefined)
  const placeButton = (entry: ModelPlace) => <PlaceButton key={entry.id} place={entry} on={!find && entry.id === place.id} onClick={() => show(entry.id)} />
  const alert = problem ?? (failed?.state?.status === 'error' ? `${failed.name}: ${failed.state.message}` : null)

  const focusRow = (index: number): void => {
    const target = list.current?.querySelectorAll<HTMLElement>('.sp-pick')[index]
    target?.focus()
    target?.scrollIntoView({ block: 'nearest' })
  }
  const move = (event: KeyboardEvent, from: number): void => {
    const to = { ArrowDown: from + 1, ArrowUp: from - 1, Home: 0, End: rows.length - 1 }[event.key]
    if (to === undefined || (from < 0 && event.key !== 'ArrowDown')) return
    event.preventDefault()
    if (to < 0) search.current?.focus()
    else focusRow(Math.min(to, rows.length - 1))
  }

  const refresh = (id: string, name: string): void => {
    if (refreshing.includes(id)) return
    setProblem(null)
    setRefreshing((ids) => [...ids, id])
    providersApi(computer?.node).speech.refresh(id)
      .then(() => { if (computer) readComputerAgain(computer.node) })
      .catch((error: unknown) => setProblem(`Could not refresh the models of ${name}: ${errorText(error)}`))
      .finally(() => setRefreshing((ids) => ids.filter((entry) => entry !== id)))
  }

  const remove = (row: ModelRow): void => {
    setProblem(null)
    deleteRow(kind, row).catch((error: unknown) => setProblem(`Could not delete ${row.name}: ${errorText(error)}`))
    // The button that was pressed is gone with the files.
    focusRow(rows.indexOf(row))
  }

  return (
    <Modal open title={`${kind === 'dictation' ? 'Listening' : 'Speaking'} models for ${computer?.name ?? 'this device'}`} className={`settings-scope sp-browse sp-${kind === 'dictation' ? 'listen' : 'speak'}${leaving ? ' is-closing' : ''}`} onClose={onClose}>
      {/* Tooltips go beside the lists: over a row, one would keep the pointer from the row above. */}
      <nav className="sp-rail" aria-label="Where models run" data-tooltip-placement="outside-left">
        <div className="sp-rail-group" role="group" aria-label="Runs on">
          <p className="sp-rail-title" aria-hidden="true">Runs on</p>
          {places.filter((entry) => entry.kind !== 'online').map(placeButton)}
        </div>
        {(online.length > 0 || onConnect) && (
          <div className="sp-rail-group" role="group" aria-label="Online">
            <p className="sp-rail-title" aria-hidden="true">Online</p>
            {online.map(placeButton)}
            {online.length === 0 && (
              <button type="button" onClick={onConnect}>
                <Plus size={14} aria-hidden="true" />
                <span className="sp-rail-name">Connect provider</span>
              </button>
            )}
          </div>
        )}
      </nav>
      <div className="sp-main" data-tooltip-placement="outside">
        <label className="sp-search">
          <Search size={14} aria-hidden="true" />
          <input ref={search} value={text} placeholder="Search all models" aria-label="Search all models" onChange={(event) => setText(event.target.value)} onKeyDown={(event) => { if (event.key === 'ArrowDown') move(event, -1) }} />
        </label>
        {alert && <p className="sp-note sp-problem" role="alert">{alert}</p>}
        {!find && place.kind === 'online' && (
          <div className="sp-note sp-key-line">
            <span className="sp-sent">{sentTo(kind, place.name)}</span>
            {place.list && (
              <button type="button" className="settings-icon-btn" title="Refresh models" aria-label={`Refresh the models of ${place.name}`} aria-busy={refreshing.includes(provider) || undefined} onClick={() => refresh(provider, place.name)}>
                <RefreshCw size={14} aria-hidden="true" className={refreshing.includes(provider) ? 'icon-spin' : undefined} />
              </button>
            )}
          </div>
        )}
        {!find && note && <p className="sp-note">{note}</p>}
        <div className="sp-table" role="table" aria-label={find ? 'Models found' : `Models: ${place.name}`} aria-busy={(!find && place.loading) || undefined}>
          {!find && place.rows.length > 0 && <Head columns={columnsOf(kind, place)} sort={sort} onSort={setSort} />}
          <div className="sp-scroll" ref={list} role="rowgroup">
            {shown.map(({ place: entry, columns, sections }) => sections.map(({ title, rows: listed }) => (
              <div key={`${entry.id}|${title ?? ''}`} role="presentation">
                {find && title === sections[0]!.title && <p className="sp-g">{entry.name}</p>}
                {title && <p className="sp-g">{title}</p>}
                {listed.map((row) => (
                  <Row
                    key={row.key}
                    row={row}
                    columns={columns}
                    used={row === current?.row}
                    stop={row.key === stop}
                    onFocus={() => setFocusedKey(row.key)}
                    onKeyDown={(event) => move(event, rows.indexOf(row))}
                    onPick={() => { setProblem(null); onPick(row) }}
                    onCancel={() => { void cancelDownload(kind, row.node, row.model.modelId); focusRow(rows.indexOf(row)) }}
                    onDelete={() => remove(row)}
                  />
                ))}
              </div>
            )))}
            {find && rows.length === 0 && <p className="sp-empty">No models match.</p>}
            {!find && place.loading && rows.length === 0 && <p className="sp-empty sp-reading" role="status"><Loader2 size={13} className="icon-spin" aria-hidden="true" />Reading the models {place.kind === 'online' ? 'of' : 'on'} {place.name}</p>}
          </div>
        </div>
      </div>
    </Modal>
  )
}

/** The place of the provider connected just now, until its models are read. */
function arriving(at: string | undefined, chosen: string | null, { connections }: SpeechConnectionsRead): ModelPlace | undefined {
  const connection = at !== undefined && at === chosen ? connections?.find(({ id }) => `online:${id}` === at) : undefined
  return connection && { id: at!, name: connection.label, kind: 'online', rows: [], loading: true }
}

/** The order rows had when they were first shown, so none jumps while it downloads or after a click. */
function useFrozenRanks({ places, current, menu }: Catalogue): (row: ModelRow) => number {
  const ranks = useRef(new Map<string, number>())
  return useMemo(() => {
    for (const place of places) {
      if (place.loading) continue
      for (const row of place.rows) {
        if (ranks.current.has(row.key)) continue
        ranks.current.set(row.key, row === current?.row ? 3 : menu.includes(row) ? 2 : row.state?.status === 'downloading' ? 1 : 0)
      }
    }
    return (row) => ranks.current.get(row.key) ?? 0
  }, [places, current, menu])
}

interface Section {
  title?: string
  rows: ModelRow[]
}

/** The rows of a place: its own first, then what another provider or an unclear server adds, under what that means. */
function sectionsOf(kind: PhoneSpeechKind, place: ModelPlace, rows: readonly ModelRow[]): Section[] {
  const titled = (row: ModelRow): string | undefined =>
    row.through ? `${row.through}, signed in on ${place.name}. ${sentTo(kind, row.through)}` : row.unsaid ? `${place.name} does not say if these can ${kind === 'dictation' ? 'listen' : 'speak'}` : undefined
  const sections: Section[] = []
  for (const row of rows) {
    const title = titled(row)
    const section = sections.find((entry) => entry.title === title)
    if (section) section.rows.push(row)
    else sections.push({ ...(title ? { title } : {}), rows: [row] })
  }
  return sections.sort((a, b) => Number(a.title !== undefined) - Number(b.title !== undefined))
}

function PlaceButton({ place, on, onClick }: { place: ModelPlace; on: boolean; onClick: () => void }) {
  const Icon = place.kind === 'here' ? Monitor : Laptop
  return (
    <button type="button" className={`${on ? 'on' : ''}${place.offline ? ' offline' : ''}`} aria-current={on || undefined} title={place.offline ? `${place.name} (offline)` : place.name} onClick={onClick}>
      {place.kind === 'online' ? <ProviderIcon providerId={place.id.slice('online:'.length)} size={14} /> : <Icon size={14} aria-hidden="true" />}
      <span className="sp-rail-name">{place.name}</span>
      {place.rows.length > 0 && <span className="sp-n">{place.rows.length}</span>}
    </button>
  )
}

const columnsStyle = (columns: readonly ModelColumn[]): CSSProperties => ({ gridTemplateColumns: columns.map(({ id }) => (id === 'name' ? 'minmax(0, 1fr)' : `var(--sp-${id})`)).join(' ') })

function Head({ columns, sort, onSort }: { columns: readonly ModelColumn[]; sort: ModelSort | null; onSort: (sort: ModelSort | null) => void }) {
  return (
    <div className="sp-tr sp-th" role="row" style={columnsStyle(columns)}>
      {columns.map(({ id, title, hint }) => {
        const now = sort?.column === id ? sort : null
        return (
          <span key={id} role="columnheader" data-column={id} aria-sort={now ? (now.down ? 'descending' : 'ascending') : 'none'}>
            {title && (
              <button type="button" title={hint} onClick={() => onSort(!now ? { column: id, down: false } : now.down ? null : { column: id, down: true })}>
                {title}
                {now && (now.down ? <ArrowDown size={12} aria-hidden="true" /> : <ArrowUp size={12} aria-hidden="true" />)}
              </button>
            )}
          </span>
        )
      })}
    </div>
  )
}

interface RowProps {
  row: ModelRow
  columns: readonly ModelColumn[]
  used: boolean
  stop: boolean
  onFocus: () => void
  onKeyDown: (event: KeyboardEvent) => void
  onPick: () => void
  onCancel: () => void
  onDelete: () => void
}

function Row({ row, columns, used, stop, onFocus, onKeyDown, onPick, onCancel, onDelete }: RowProps) {
  const { state } = row
  const tabIndex = stop ? 0 : -1
  const busy = state?.status === 'downloading'
  const deletable = canDelete(row)
  const does = row.ready ? 'use it' : busy ? '' : row.blocked ? '' : 'download it'
  return (
    <div className={`sp-tr${used ? ' on' : ''}${deletable ? ' deletable' : ''}`} role="row" style={columnsStyle(columns)} onFocus={onFocus} onKeyDown={onKeyDown}>
      {columns.slice(0, -1).map((column) =>
        column.id === 'name' ? (
          <span key="name" role="cell" className="sp-name">
            {/* The button covers the whole row; the one at its end lies above it. */}
            <button type="button" className="sp-pick" tabIndex={tabIndex} title={row.title} aria-current={used || undefined} aria-disabled={!does || undefined} onClick={onPick}>
              {row.name}
            </button>
            {row.recommended && <span className="sp-tag">Recommended</span>}
          </span>
        ) : (
          <span key={column.id} role="cell" data-column={column.id}>{column.text(row)}</span>
        )
      )}
      <span role="cell" className="sp-end">
        <End row={row} used={used} text={columns.at(-1)!.text(row)} />
        {busy && (
          <button type="button" className="sp-act" tabIndex={tabIndex} title="Cancel download" aria-label={`Cancel the download of ${row.name}`} onClick={onCancel}><X size={13} aria-hidden="true" /></button>
        )}
        {deletable && (
          <button type="button" className="sp-act" tabIndex={tabIndex} title={row.bytes ? 'Delete the download' : 'Delete'} aria-label={`Delete ${row.name}`} onClick={onDelete}><Trash2 size={13} aria-hidden="true" /></button>
        )}
      </span>
    </div>
  )
}

/** What a model is now, in the last column: in use, on its way, ready, or what it costs in space or money. */
function End({ row, used, text }: { row: ModelRow; used: boolean; text: string }) {
  const { state } = row
  if (state?.status === 'downloading') {
    const percent = state.totalBytes > 0 ? Math.min(100, Math.floor((state.receivedBytes / state.totalBytes) * 100)) : 0
    return (
      <span className="sp-get busy" role="progressbar" aria-label={`Downloading ${row.name}`} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <span className="sp-bar sp-mark"><i style={{ width: `${percent}%` }} /></span>
        {percent}%
      </span>
    )
  }
  if (used && row.ready) return <span className="sp-use"><i className="sp-mark" />In use</span>
  if (state?.status === 'error') return <span className="sp-get"><RotateCcw size={13} aria-hidden="true" />Try again</span>
  if (row.model.source === 'provider') return <span>{text}</span>
  if (row.ready) return <span className="sp-get"><Check size={13} className="sp-mark" aria-hidden="true" />Ready</span>
  return <span className="sp-get">{!row.blocked && <Download size={13} aria-label="Download" />}{text}</span>
}
