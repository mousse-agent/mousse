import { useState, type FormEvent } from 'react'
import type { DeviceWay } from '../../../../shared/netEngine/local'
import { ChevronRight, Plus } from '../../../lib/icons'
import { withPort } from '../deviceAddress'
import { SshAddSteps } from '../SshAddSteps'
import type { DeviceView } from './deviceView'
import { WayIcon } from './marks'
import { usePage, type PageFailure } from './pageApi'
import { Dot, TextButton } from './parts'
import { usableWays, waysToAdd, type PairWay, type WayToAdd } from './pairWays'

/** Where This computer sets up what a way needs on this side. */
const HERE_ANCHOR: Partial<Record<DeviceWay, string>> = { relay: 'devices-own-relay' }

/** What a way that needs typing asks for. */
const FORM: Partial<Record<DeviceWay, { ask: string; placeholder: string }>> = {
  tailnet: { ask: 'Its Tailscale address', placeholder: '100.101.7.2:47100' },
  public: { ask: 'Its public address', placeholder: '203.0.113.7:47100' },
  tunnel: { ask: 'Its tunnel link', placeholder: 'https://…' }
}

/** The middle: how the two connect, as one shared list for both directions, or the one thing that stops them. */
export function Between({ view }: { view: DeviceView }) {
  const page = usePage()
  const [opened, setOpened] = useState<DeviceWay>()
  const [more, setMore] = useState(false)
  const { fix, line, ways } = view
  if (fix)
    return (
      <div className="dp-between">
        <div className="dp-fix">
          <b>{fix.title}</b>
          <p>{fix.text}</p>
          <button type="button" className="settings-btn ui-btn-primary" disabled={page.busy} onClick={() => runFix(page, view)}>
            {fix.button}
          </button>
        </div>
      </div>
    )
  const offline = !view.online
  const vital = ways.filter((way) => way.state === 'live' || way.state === 'failed' || way.state === 'checking' || way.way === opened)
  const shown = more || !vital.length ? ways : vital
  const hidden = ways.length - shown.length
  const again = line.again && view.engine
  return (
    <div className="dp-between">
      <div className="dp-status" role="status">
        <span title={line.detail}>
          <Dot tone={line.tone} />
          {line.text}
        </span>
        {line.tone === 'warn' && line.detail && <small>{line.detail}</small>}
        {again && (
          <TextButton disabled={page.busy} onClick={() => void page.act('netEngine.retry', { node: view.node })}>
            Try again
          </TextButton>
        )}
      </div>
      <div className={`dp-ways${offline ? ' dim' : ''}`}>
        {shown.map((way) => (
          <Way key={way.way} way={way} view={view} open={opened === way.way} onToggle={() => setOpened(opened === way.way ? undefined : way.way)} />
        ))}
      </div>
      {hidden > 0 ? (
        <TextButton className="dp-more" onClick={() => setMore(true)}>
          {hidden} more way{hidden > 1 ? 's' : ''}
        </TextButton>
      ) : (
        view.engine && <AddWay key={`${view.node} ${view.state?.kind === 'no_way'}`} view={view} />
      )}
    </div>
  )
}

/** Does the one thing a stopped link needs. */
export function runFix(page: ReturnType<typeof usePage>, view: DeviceView): void {
  if (view.fix?.action === 'pair') page.pair()
  else if (view.fix?.action === 'connect') void page.act('bridge.connect', { node: view.node })
  else if (view.fix?.action === 'remove') page.remove(view.node)
  else void page.act('netEngine.retry', { node: view.node })
}

/** One way as a line from one card to the other. Clicking it opens its address and what can be done with it. */
function Way({ way, view, open, onToggle }: { way: PairWay; view: DeviceView; open: boolean; onToggle: () => void }) {
  const page = usePage()
  const [sure, setSure] = useState(false)
  const [changing, setChanging] = useState(false)
  const node = view.node
  const live = way.state === 'live'
  const last = usableWays(view.ways).length === 1 && way.state !== 'failed'
  const set = (on: boolean, force?: boolean) => ({
    method: 'netEngine.way.set' as const,
    params: { node, way: way.way, on, ...(force ? { force: true } : {}) }
  })
  const off = (force: boolean) => {
    onToggle()
    void page.change(`${way.name} is off, both ways`, set(false, force), set(true))
  }
  const choose = (key: string) => void page.act('netEngine.route.choose', { node, key })
  const about =
    sure && last
      ? `It’s the only way left. ${view.name} can’t connect until you turn one on.`
      : way.straight
        ? 'The relay set up a straight line between them.'
        : way.always
          ? `This computer finds ${view.name} by itself when both are on the same network.`
          : way.address
  return (
    <div className={`dp-way ${way.state}${way.way === 'relay' ? ' relay' : ''}`} data-way={way.way}>
      <button
        type="button"
        className="dp-way-line"
        aria-expanded={open}
        title={`${way.name}: ${WAY_STATE[way.state]}`}
        onClick={() => {
          setSure(false)
          setChanging(false)
          onToggle()
        }}
      >
        <span className="dp-way-label">
          <WayIcon way={way.way} ownRelay={way.ownRelay} />
          <span>
            {way.name}
            {way.why && <small>{way.why}</small>}
          </span>
        </span>
      </button>
      {open && changing && way.own && (
        <AddressForm
          way={way.way}
          view={view}
          now={{ text: way.address!, route: way.own }}
          onDone={() => {
            setChanging(false)
            onToggle()
          }}
          onBack={() => setChanging(false)}
        />
      )}
      {open && !(changing && way.own) && (
        <div className="dp-box">
          {about && <p className={sure && last ? undefined : 'dp-muted'}>{about}</p>}
          <div className="dp-actions">
            {way.key && !live && way.state !== 'failed' && view.online && (
              <button type="button" className="settings-btn" disabled={page.busy} onClick={() => choose(way.key!)}>
                Use this one
              </button>
            )}
            {way.chosen && (
              <button type="button" className="settings-btn" disabled={page.busy} title="Mousse picks the best way by itself" onClick={() => choose('automatic')}>
                Pick for me
              </button>
            )}
            {way.address && (
              <button type="button" className="settings-btn" onClick={() => void navigator.clipboard.writeText(way.address!)}>
                Copy
              </button>
            )}
            {way.own && (
              <button type="button" className="settings-btn" disabled={page.busy} onClick={() => setChanging(true)}>
                Change address
              </button>
            )}
            {way.state === 'failed' && (
              <button type="button" className="settings-btn" disabled={page.busy} onClick={() => void page.act('netEngine.retry', { node })}>
                Try again
              </button>
            )}
            {way.always ? null : sure && last ? (
              <button type="button" className="settings-btn danger-fill" disabled={page.busy} onClick={() => off(true)}>
                Turn off anyway
              </button>
            ) : (
              <button type="button" className="settings-btn" disabled={page.busy} onClick={() => (last ? setSure(true) : off(false))}>
                Turn off
              </button>
            )}
          </div>
        </div>
      )}
    </div>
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
  const [address, setAddress] = useState(now?.text ?? '')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState<PageFailure>()
  const form = FORM[way]!
  const text = address.trim()
  /** Mousse tries the address first; `offline` keeps one nothing answered at, for when the device is on again. */
  const save = async (offline?: true) => {
    if (!text) return
    setSaving(true)
    const params = { node: view.node, address: withPort(text, view.engine!), ...(now ? { replaces: now.route } : {}), ...(offline ? { offline } : {}) }
    const failure = await page.attempt({ method: 'netEngine.address.add', params })
    setSaving(false)
    if (failure) setFailed(failure)
    else onDone()
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void save()
  }
  return (
    <form className="dp-box" onSubmit={submit}>
      <label>
        <span className="dp-muted">{form.ask}</span>
        <input
          className="settings-input"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          value={address}
          placeholder={form.placeholder}
          disabled={saving}
          onChange={(event) => {
            setAddress(event.target.value)
            setFailed(undefined)
          }}
        />
      </label>
      {failed && (
        <p role="alert" className="dp-warn">
          {failed.text}
        </p>
      )}
      <div className="dp-actions">
        <button type="button" className="settings-btn" disabled={saving} onClick={onBack}>
          Back
        </button>
        {failed?.canSave && (
          <button type="button" className="settings-btn" disabled={saving} title="It’s used once it answers there" onClick={() => void save(true)}>
            Save anyway
          </button>
        )}
        <button type="submit" className="settings-btn ui-btn-primary" disabled={saving || !text || text === now?.text}>
          {saving ? 'Trying it…' : now ? 'Save' : 'Add'}
        </button>
      </div>
    </form>
  )
}

type Adding = { step: 'list' } | { step: 'form'; way: DeviceWay }

/** Add a way: what can be added now first, what each one needs, and why some can't. */
function AddWay({ view }: { view: DeviceView }) {
  const page = usePage()
  // Nothing connects with every way off: the list to turn one on is the whole point then.
  const [adding, setAdding] = useState<Adding | undefined>(view.state?.kind === 'no_way' ? { step: 'list' } : undefined)
  const items = waysToAdd(view.engine!, page.status)
  if (!items.length && !adding) return null
  if (!adding)
    return (
      <button type="button" className="dp-add" onClick={() => setAdding({ step: 'list' })}>
        <Plus size={14} aria-hidden="true" /> Add a way
      </button>
    )
  const close = () => setAdding(undefined)

  if (adding.step === 'list') {
    const pick = (item: WayToAdd) => {
      if (item.how === 'form') return setAdding({ step: 'form', way: item.way })
      if (item.how === 'here') return page.thisComputer(HERE_ANCHOR[item.way] ?? 'devices-engine-reach')
      close()
      if (item.how === 'on')
        return void page.change(
          `${item.name} is back on`,
          { method: 'netEngine.way.set', params: { node: view.node, way: item.way, on: true } },
          { method: 'netEngine.way.set', params: { node: view.node, way: item.way, on: false } }
        )
      void page.act('netEngine.address.use', { node: view.node })
    }
    return (
      <div className="dp-box list">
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
        <TextButton className="dp-center" onClick={close}>
          Close
        </TextButton>
      </div>
    )
  }

  if (adding.way === 'ssh')
    return (
      <div className="dp-box">
        <SshAddSteps
          onDone={() => {
            close()
            page.reload()
          }}
        />
        <TextButton className="dp-center" onClick={() => setAdding({ step: 'list' })}>
          Back
        </TextButton>
      </div>
    )

  return <AddressForm way={adding.way} view={view} onDone={close} onBack={() => setAdding({ step: 'list' })} />
}
