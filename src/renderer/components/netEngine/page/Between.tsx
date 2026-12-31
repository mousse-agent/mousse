import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { DeviceWay } from '../../../../shared/netEngine/local'
import { AlertTriangle, ChevronRight, Copy, Gauge, Pencil, Plus, RefreshCw, WifiOff } from '../../../lib/icons'
import { withPort } from '../deviceAddress'
import { SshAddSteps } from '../SshAddSteps'
import type { DeviceView } from './deviceView'
import { problems, quicMiss, quicWords, wayWords } from './diagnostics'
import { WayIcon } from './marks'
import { canFix, usePage, type PageApi, type PageCall } from './pageApi'
import type { PairLine } from './pairState'
import type { Place } from './place'
import { turnedOff, usableWays, waysToAdd, type PairWay, type WayToAdd } from '../../../../shared/netEngine/pairWays'
import { deliberate, Dot, IconButton, Popup, TextButton } from './parts'
import { changesWays, wayCall } from './wayCalls'

/** Where This computer sets up what a way needs on this side. */
const HERE_ANCHOR: Partial<Record<DeviceWay, string>> = { relay: 'devices-own-relay' }

/** What a way that needs typing asks for. */
const FORM: Partial<Record<DeviceWay, { ask: string; placeholder: string }>> = {
  tailnet: { ask: 'Its Tailscale address', placeholder: '100.101.7.2:47100' },
  public: { ask: 'Its public address', placeholder: '203.0.113.7:47100' },
  tunnel: { ask: 'Its tunnel link', placeholder: 'https://…' }
}

/** What is open between the cards: one way, the list to add one from, or what is wrong. */
export type BetweenBox = DeviceWay | 'add' | 'issue'

/** The middle: how the two connect, as one shared list for both directions, or the one thing that stops them. */
export function Between({
  view,
  box,
  onBox,
  diagnostics,
  onDiagnostics
}: {
  view: DeviceView
  box?: BetweenBox
  onBox: (box: BetweenBox | undefined) => void
  diagnostics: boolean
  onDiagnostics: (open: boolean) => void
}) {
  const page = usePage()
  const { fix, ways } = view
  const report = (
    <IconButton label="Diagnostics" open={diagnostics} onClick={() => onDiagnostics(!diagnostics)}>
      <Gauge size={14} />
    </IconButton>
  )
  if (fix)
    return (
      <div className="dp-mid">
        <div className="dp-fix">
          <b>{fix.title}</b>
          <p>{fix.text}</p>
          {canFix(page, view) && (
            <button type="button" className="settings-btn ui-btn-primary" disabled={page.busy} onClick={() => runFix(page, view)}>
              {fix.button}
            </button>
          )}
        </div>
        <div className="dp-under">
          {report}
        </div>
      </div>
    )
  return (
    <div className="dp-mid">
      <Status
        view={view}
        open={box === 'issue'}
        taken={!!box}
        onOpen={(open) => onBox(open ? 'issue' : undefined)}
        onDiagnostics={() => {
          onBox(undefined)
          onDiagnostics(true)
        }}
      />
      <div className={`dp-lanes${view.online ? '' : ' dim'}`}>
        {ways.map((way) => (
          <Lane key={way.way} way={way} view={view} open={box === way.way} onOpen={(open) => onBox(open ? way.way : undefined)} />
        ))}
      </div>
      <div className="dp-under">
        {view.engine && changesWays(page) && <AddWay view={view} open={box === 'add'} onOpen={(open) => onBox(open ? 'add' : undefined)} />}
        {report}
      </div>
    </div>
  )
}

/** Has the computer of this page connect to the device again now. */
function tryAgain(page: PageApi, view: DeviceView): void {
  const call = wayCall(page, view, 'retry')
  if (call) void page.act(call.method, call.params)
}

/** Does the one thing a stopped link needs. */
export function runFix(page: PageApi, view: DeviceView): void {
  if (view.fix?.action === 'pair') page.pair?.()
  else if (view.fix?.action === 'connect') void page.act('bridge.connect', { node: view.node })
  else if (view.fix?.action === 'remove') page.remove(view.node)
  else tryAgain(page, view)
}

/** What the line above the ways says: nothing while all is well, an icon and when it was here while it's away. */
export function LineWords({ line, bare }: { line: PairLine; /** No ways under it say that they're connected. */ bare?: boolean }) {
  if (line.quiet && line.tone === 'ok' && !bare) return <span className="sr-only">{line.text}</span>
  if (line.quiet && line.tone === 'off')
    return (
      <span className="dp-status-text" title={line.detail}>
        <span className="dp-status-icon" role="img" aria-label="Offline" title="Offline">
          <WifiOff size={14} />
        </span>
        {line.seen && <span>{`${line.seen.charAt(0).toUpperCase()}${line.seen.slice(1)}`}</span>}
      </span>
    )
  return (
    <span className="dp-status-text" title={line.detail}>
      {!(line.tone === 'ok' && !line.quiet) && <Dot tone={line.tone} />}
      <span>{line.text}</span>
    </span>
  )
}

/** The slot above the ways: what is wrong as one small chip that opens on hover, focus or a press. */
function Status({
  view,
  open,
  taken,
  onOpen,
  onDiagnostics
}: {
  view: DeviceView
  open: boolean
  /** Something is open: hovering doesn't take its place. */
  taken: boolean
  onOpen: (open: boolean) => void
  onDiagnostics: () => void
}) {
  const page = usePage()
  const found = problems(view)
  const again = !!wayCall(page, view, 'retry')
  const retry = () => tryAgain(page, view)
  // Opened by a press it stays; opened by hovering it goes with the pointer.
  const pinned = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const latest = useRef({ open, taken, onOpen })
  latest.current = { open, taken, onOpen }
  useEffect(() => () => clearTimeout(timer.current), [])
  if (!open) pinned.current = false
  const soon = (next: boolean) => {
    clearTimeout(timer.current)
    timer.current = setTimeout(
      () => {
        const now = latest.current
        if (next ? !now.taken : now.open && !pinned.current) now.onOpen(next)
      },
      next ? 80 : 180
    )
  }
  if (!found.length)
    return (
      <div className="dp-slot" role="status">
        <LineWords line={view.line} bare={!view.ways.length} />
        {view.line.again && view.engine && again && (
          <IconButton label="Try again" disabled={page.busy} onClick={retry}>
            <RefreshCw size={13} />
          </IconButton>
        )}
      </div>
    )
  return (
    <div className="dp-slot" role="status">
      <div
        className="dp-wrap"
        onPointerEnter={(event) => event.pointerType !== 'touch' && soon(true)}
        onPointerLeave={(event) => event.pointerType !== 'touch' && soon(false)}
        onBlur={(event) => !event.currentTarget.contains(event.relatedTarget) && soon(false)}
      >
        <button
          type="button"
          className="dp-chip"
          data-popup=""
          aria-expanded={open}
          onFocus={(event) => event.currentTarget.matches(':focus-visible') && soon(true)}
          onClick={() => {
            clearTimeout(timer.current)
            const close = open && pinned.current
            onOpen(!close)
            pinned.current = !close
          }}
        >
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{found[0]!.chip}</span>
          {found.length > 1 && <em>+{found.length - 1}</em>}
        </button>
        {open && (
          <Popup label="What’s wrong" form onClose={() => onOpen(false)}>
            {found.map((problem) => (
              <div key={problem.title} className="dp-problem">
                <b>{problem.title}</b>
                <p className="dp-muted">{problem.text}</p>
                {problem.again && again && (
                  <button type="button" className="settings-btn" disabled={page.busy} onClick={retry}>
                    Try again
                  </button>
                )}
              </div>
            ))}
            <TextButton onClick={onDiagnostics}>
              <Gauge size={13} aria-hidden="true" /> Diagnostics
            </TextButton>
          </Popup>
        )}
      </div>
    </div>
  )
}

/** What a way is, where its address doesn't say it. */
function aboutWay(way: PairWay, view: DeviceView, place: Place): string {
  const miss = quicMiss(view)
  if (way.way === 'relay') {
    if (way.straight) return 'The relay introduced the two. They talk directly over QUIC now, which is faster and saves relay data.'
    if (way.state === 'live' && miss) return `${quicWords(miss)}, so everything goes through the relay over TCP.`
    return way.ownRelay
      ? 'It runs on a server of your own or one you allowed, so it uses no Mousse relay data.'
      : 'The relay introduces the two, then they talk directly over QUIC where they can.'
  }
  if (way.always) return `${place.start} finds ${view.name} by itself when both are on the same network.`
  return ABOUT[way.way]
}

const ABOUT: Readonly<Record<Exclude<DeviceWay, 'relay'>, string>> = {
  lan: 'It works while both are on the same network.',
  tailnet: 'It runs through your Tailscale network.',
  public: 'It goes straight to a public address.',
  tunnel: 'It goes through a tunnel link.',
  ssh: 'It uses your SSH login on that computer.'
}

/** One way as a line from one card to the other. Clicking it opens its address and what can be done with it. */
function Lane({ way, view, open, onOpen }: { way: DeviceView['ways'][number]; view: DeviceView; open: boolean; onOpen: (open: boolean) => void }) {
  const live = way.state === 'live'
  const tcp = way.way === 'relay' && live && !way.straight
  const slow = tcp && !!quicMiss(view)
  const words = wayWords(way, view.online)
  return (
    <div className="dp-wrap" data-way={way.way}>
      <button
        type="button"
        className={`dp-lane ${way.state}${slow ? ' slow' : ''}`}
        data-popup=""
        aria-expanded={open}
        title={`${way.name}: ${WAY_STATE[way.state]}`}
        onClick={() => onOpen(!open)}
      >
        <i className="dp-lane-line" />
        <span className="dp-lane-label">
          <span className="dp-lane-icon" aria-hidden="true">
            <WayIcon way={way.way} ownRelay={way.ownRelay} size={17} />
          </span>
          <span className="dp-lane-text">
            <span>
              <span>{way.name}</span>
              {(way.straight || tcp) && <em className={tcp ? 'tcp' : undefined}>{tcp ? 'TCP' : 'QUIC'}</em>}
            </span>
            {words && <small className={way.state === 'failed' || slow ? 'dp-warn' : undefined}>{words}</small>}
          </span>
        </span>
        <i className="dp-lane-line end" />
      </button>
      {open && <WayPopup key={view.node} way={way} view={view} onClose={() => onOpen(false)} />}
    </div>
  )
}

/** One way opened: what it is, its address, and what can be done with it. */
function WayPopup({ way, view, onClose }: { way: DeviceView['ways'][number]; view: DeviceView; onClose: () => void }) {
  const page = usePage()
  const [sure, setSure] = useState(false)
  const [changing, setChanging] = useState(false)
  const last = usableWays(view.ways).length === 1 && way.state !== 'failed'
  const asked = sure && last
  const off = wayCall(page, view, 'off', way)
  const turnOff = ({ method, params }: PageCall, force: boolean) => {
    onClose()
    void page.change(`${way.name} is off, both ways`, { method, params: { ...params, ...(force ? { force: true } : {}) } }, wayCall(page, view, 'on', way))
  }
  if (changing && way.own)
    return (
      <Popup label={way.name} form onClose={onClose}>
        <AddressForm way={way.way} view={view} now={{ text: way.address!, route: way.own }} onDone={onClose} onBack={() => setChanging(false)} />
      </Popup>
    )
  const use = way.state !== 'live' && way.state !== 'failed' && view.online ? wayCall(page, view, 'use', way) : undefined
  const back = way.chosen ? wayCall(page, view, 'automatic') : undefined
  const again = way.state === 'failed' ? wayCall(page, view, 'retry') : undefined
  const act = ({ method, params }: PageCall) => void page.act(method, params)
  return (
    <Popup label={way.name} onClose={onClose}>
      <p className={asked ? undefined : 'dp-muted'}>
        {asked ? `It’s the only way left. ${view.name} can’t connect until you turn one on.` : aboutWay(way, view, page.place)}
      </p>
      {way.address && (
        <span className="dp-address">
          <code title={way.address}>{way.address}</code>
          <IconButton label="Copy address" onClick={() => void navigator.clipboard.writeText(way.address!)}>
            <Copy size={13} />
          </IconButton>
          {way.own && (
            <IconButton label="Change address" disabled={page.busy} onClick={() => setChanging(true)}>
              <Pencil size={13} />
            </IconButton>
          )}
        </span>
      )}
      {(use || back || again || off) && (
        <div className="dp-actions">
          {use && (
            <button type="button" className="settings-btn" disabled={page.busy} onClick={() => act(use)}>
              Use this one
            </button>
          )}
          {back && (
            <button type="button" className="settings-btn" disabled={page.busy} title="Mousse picks the best way by itself" onClick={() => act(back)}>
              Pick for me
            </button>
          )}
          {again && (
            <button type="button" className="settings-btn" disabled={page.busy} onClick={() => act(again)}>
              Try again
            </button>
          )}
          {!off ? null : asked ? (
            <button type="button" className="settings-btn danger-fill" disabled={page.busy} onClick={deliberate(() => turnOff(off, true))}>
              Turn off anyway
            </button>
          ) : (
            <button type="button" className="settings-btn" disabled={page.busy} onClick={() => (last ? setSure(true) : turnOff(off, false))}>
              Turn off
            </button>
          )}
        </div>
      )}
    </Popup>
  )
}

const WAY_STATE: Readonly<Record<PairWay['state'], string>> = {
  live: 'in use',
  ready: 'ready',
  checking: 'being checked',
  idle: 'not in use',
  failed: 'not working'
}

/** Asks for the address of a way and saves it, in place of `now` when it has one; says here why it can't. */
function AddressForm({
  way,
  view,
  now,
  onDone,
  onBack
}: {
  way: DeviceWay
  view: DeviceView
  now?: { text: string; route: string }
  onDone: () => void
  onBack: () => void
}) {
  const page = usePage()
  const device = useDevice(view)
  const [address, setAddress] = useState(now?.text ?? '')
  const [saving, setSaving] = useState(false)
  const [why, setWhy] = useState<string>()
  const form = FORM[way]!
  const text = address.trim()
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!text || !device) return
    setSaving(true)
    const params = { node: view.node, address: withPort(text, device), ...(now ? { replaces: now.route } : {}) }
    const failed = await page.attempt({ method: 'netEngine.address.add', params })
    setSaving(false)
    if (failed === undefined) onDone()
    else setWhy(failed)
  }
  return (
    <form className="dp-form" onSubmit={(event) => void submit(event)}>
      <label className="dp-field">
        <span className="dp-muted">{form.ask}</span>
        <input
          className="settings-input"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          value={address}
          placeholder={form.placeholder}
          disabled={saving}
          onChange={(event) => setAddress(event.target.value)}
        />
      </label>
      {why && (
        <p role="alert" className="dp-warn">
          {why}
        </p>
      )}
      <div className="dp-actions end">
        <button type="button" className="settings-btn" disabled={saving} onClick={onBack}>
          Back
        </button>
        <button type="submit" className="settings-btn ui-btn-primary" disabled={saving || !text || text === now?.text}>
          {saving ? 'Saving…' : now ? 'Save' : 'Add'}
        </button>
      </div>
    </form>
  )
}

/** The device with its addresses, as only this computer's own page has them. */
const useDevice = (view: DeviceView) => usePage().status?.devices.find((device) => device.node === view.node)

type Adding = { step: 'list' } | { step: 'form'; way: DeviceWay }

/** Add a way: what can be added now first, what each one needs, and why some can't. */
function AddWay({ view, open, onOpen }: { view: DeviceView; open: boolean; onOpen: (open: boolean) => void }) {
  const { status } = usePage()
  const device = useDevice(view)
  // On another computer's page only what was turned off can come back: anything else needs an address, or that computer.
  const items = device ? waysToAdd(device, status) : (view.engine?.waysOff ?? []).map(turnedOff)
  if (!items.length && !open) return null
  return (
    <div className="dp-wrap">
      <button type="button" className="dp-text" data-popup="" aria-expanded={open} onClick={() => onOpen(!open)}>
        <Plus size={13} aria-hidden="true" /> Add a way
      </button>
      {open && (
        <Popup label="Add a way" form onClose={() => onOpen(false)}>
          <AddSteps key={view.node} view={view} items={items} onClose={() => onOpen(false)} />
        </Popup>
      )}
    </div>
  )
}

function AddSteps({ view, items, onClose }: { view: DeviceView; items: readonly WayToAdd[]; onClose: () => void }) {
  const page = usePage()
  const [adding, setAdding] = useState<Adding>({ step: 'list' })
  const back = () => setAdding({ step: 'list' })
  if (adding.step === 'form')
    return adding.way === 'ssh' ? (
      <>
        <SshAddSteps
          onDone={() => {
            onClose()
            page.reload()
          }}
        />
        <TextButton className="dp-center" onClick={back}>
          Back
        </TextButton>
      </>
    ) : (
      <AddressForm way={adding.way} view={view} onDone={onClose} onBack={back} />
    )

  const pick = (item: WayToAdd) => {
    if (item.how === 'form') return setAdding({ step: 'form', way: item.way })
    if (item.how === 'here') return page.thisComputer?.(HERE_ANCHOR[item.way] ?? 'devices-engine-reach')
    onClose()
    if (item.how === 'on') return void page.change(`${item.name} is back on`, wayCall(page, view, 'on', item)!, wayCall(page, view, 'off', item))
    if (item.relay) return void page.act('netEngine.relay.allow', { node: view.node, destination: item.relay })
    void page.act('netEngine.address.use', { node: view.node })
  }
  return (
    <div className="dp-options">
      {items.map((item) => (
        <button
          key={`${item.way}${item.ownRelay ? '-own' : ''}`}
          type="button"
          className={`dp-option${item.how === 'none' || item.how === 'here' ? ' quiet' : ''}`}
          disabled={page.busy || item.how === 'none'}
          onClick={() => pick(item)}
        >
          <WayIcon way={item.way} ownRelay={item.ownRelay} />
          <span>
            {item.name}
            <small>{item.note}</small>
          </span>
          {(item.how === 'form' || item.how === 'here') && <ChevronRight size={13} aria-hidden="true" />}
        </button>
      ))}
    </div>
  )
}
