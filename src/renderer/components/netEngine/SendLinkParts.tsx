import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent
} from 'react'
import type {
  NetEngineDevice,
  NetEngineJoinPreview,
  NetEngineLinkJoin,
  NetEngineStatus
} from '../../../shared/netEngine/local'
import { ROUTE_WORDS, unreachableDetail } from './engineRows'
import { AlsoLet } from './pairingParts'
import { errorText, useDaemonCall } from '../devices/useDaemonCall'

/**
 * What the inviting window shows once the other computer joined: connected, or finishing the other direction until
 * the row's stuck bound (`rowStuckMs`), then why and Retry.
 */
export function JoinedLine({ device }: { device: NetEngineDevice }) {
  const { call, busy, error } = useDaemonCall()
  if (device.phoneBotsPending) return <PhoneBotSetup key={device.node} node={device.node} />
  // Let in one way: done once it is let in.
  if (device.direction === 'in')
    return (
      <p role="status" className="settings-muted">
        {device.name} can use this computer.
      </p>
    )
  if (device.state === 'connected')
    return (
      <p role="status" className="settings-muted">
        {device.name} is connected.
      </p>
    )
  if (!device.stuck)
    return (
      <p role="status" className="settings-muted">
        {device.name} can use this computer; finishing the other direction…
      </p>
    )
  return (
    <div className="engine-link-ended" role="group" aria-label="Pairing did not finish">
      <p role="alert" className="chat-error">
        {error || unreachableDetail(device, 'in')}
      </p>
      <button
        type="button"
        className="settings-btn"
        disabled={busy}
        onClick={() => void call('netEngine.retry', { node: device.node })}
      >
        Retry
      </button>
    </div>
  )
}

/**
 * A phone that just paired: whether it may use this computer's bots, asked once and answered with one click. Allow
 * puts it on every bot's Devices list, Don't allow on none; each bot's About → Devices changes it later. Both buttons
 * wait while the answer is saved, and a failed save keeps the question with the error under it.
 */
export function PhoneBotSetup({ node }: { node: string }) {
  const { call, busy, error } = useDaemonCall()
  const answer = (yes: boolean) => void call('netEngine.phoneBots.set', { node, yes })
  return (
    <div className="engine-allow" role="group" aria-label="Bot access" data-mousse-decision="">
      <p className="engine-allow-title">Let this phone use your bots?</p>
      <p className="settings-muted">You can change it later in each bot’s About, under Devices.</p>
      <div className="devices-dialog-actions">
        <button type="button" className="settings-btn" disabled={busy} onClick={() => answer(false)}>
          Don’t allow
        </button>
        <button type="button" className="settings-btn ui-btn-primary" disabled={busy} onClick={() => answer(true)}>
          Allow
        </button>
      </div>
      {error && <p role="alert" className="chat-error">{error}</p>}
    </div>
  )
}

/** What Enter link says of a link it cannot read. */
const DAMAGED = 'This link is damaged. Ask for a new one.'

const triesLeft = (left: number): string => (left === 1 ? '1 try left' : `${left} tries left`)

/**
 * Enter link (§5.3): the link, read here before anything is dialled (a decode error says the link is damaged);
 * the consent with the destinations it will contact and "Also let it use this computer", unticked (how it
 * reaches this computer, and other ways to, under it once ticked); then the code, typed in six boxes while the join waits for it.
 */
export function EnterLinkPanel({
  status,
  initialLink,
  onJoined
}: {
  status: NetEngineStatus | undefined
  /** A `mousse://pair` link that opened Mousse. */
  initialLink?: string
  onJoined: () => void
}) {
  const { busy, error, setError, call } = useDaemonCall()
  const [text, setText] = useState(initialLink ?? '')
  const [preview, setPreview] = useState<NetEngineJoinPreview & { link: string }>()
  const [share, setShare] = useState<string[]>([])
  const [back, setBack] = useState(false)
  const [joining, setJoining] = useState(false)

  const read = async (link: string) => {
    setError('')
    try {
      const value = await window.mousse.platformRequest.request<NetEngineJoinPreview>(
        'netEngine.join.preview',
        { ticket: link }
      )
      setPreview({ ...value, link })
    } catch {
      setError(DAMAGED)
    }
  }
  // A link that opened Mousse is read at once.
  const readInitial = useRef(initialLink)
  useEffect(() => {
    if (readInitial.current) void read(readInitial.current)
    readInitial.current = undefined
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const connect = async () => {
    if (!preview) return
    setJoining(true)
    const answer = await call('netEngine.join', {
      ticket: preview.link,
      arrival: 'link',
      back,
      ...(back && share.length ? { share } : {})
    })
    setJoining(false)
    if (answer) onJoined()
    else setPreview(undefined)
  }

  const running =
    preview?.invitation !== undefined
      ? status?.joins?.find((join) => join.invitation === preview.invitation)
      : undefined

  if (joining && preview)
    return running?.needsCode ? (
      <CodeEntry join={running} />
    ) : (
      <p role="status" className="settings-muted">
        Connecting…
      </p>
    )

  if (preview) {
    const name = preview.name || 'the other computer'
    return (
      <div className="engine-confirm">
        <p>Use {preview.name || 'the computer in this link'} from here?</p>
        <AlsoLet
          name={name}
          checked={back}
          disabled={busy}
          onChange={(next) => {
            setBack(next)
            if (!next) setShare([])
          }}
        />
        <JoinRoutes
          preview={preview}
          name={name}
          back={back}
          share={share}
          onShare={(route, on) =>
            setShare((list) => (on ? [...list, route] : list.filter((item) => item !== route)))
          }
        />
        <div className="devices-dialog-actions">
          <button
            type="button"
            className="settings-btn ui-btn-primary"
            disabled={busy}
            onClick={() => void connect()}
          >
            Connect
          </button>
        </div>
        {error && (
          <p role="alert" className="chat-error">
            {error}
          </p>
        )}
      </div>
    )
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    void read(text.trim())
  }
  return (
    <div className="engine-scan">
      <form className="engine-paste" onSubmit={submit}>
        <input
          className="settings-input"
          value={text}
          autoFocus
          placeholder="Paste the link"
          aria-label="Link"
          onChange={(event) => {
            setText(event.target.value)
            setError('')
          }}
        />
        <button type="submit" className="settings-btn ui-btn-primary" disabled={busy || !text.trim()}>
          Continue
        </button>
      </form>
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
    </div>
  )
}

/** Six boxes for the code the other computer shows; a wrong one says the link may have been swapped (§5.3). */
export function CodeEntry({ join }: { join: NetEngineLinkJoin }) {
  const [digits, setDigits] = useState<string[]>(['', '', '', '', '', ''])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const boxes = useRef<Array<HTMLInputElement | null>>([])
  const code = digits.join('')

  // A wrong code clears the boxes for the next try.
  const tries = join.attemptsLeft
  useEffect(() => {
    if (join.wrong) {
      setDigits(['', '', '', '', '', ''])
      boxes.current[0]?.focus()
    }
  }, [join.wrong, tries])

  const put = (at: number, value: string) => {
    const typed = value.replace(/\D/g, '')
    const next = [...digits]
    if (typed.length > 1) {
      for (let i = 0; i < typed.length && at + i < 6; i++) next[at + i] = typed[i]!
      setDigits(next)
      boxes.current[Math.min(5, at + typed.length)]?.focus()
      return
    }
    next[at] = typed
    setDigits(next)
    if (typed && at < 5) boxes.current[at + 1]?.focus()
  }
  const back = (at: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Backspace' && !digits[at] && at > 0) boxes.current[at - 1]?.focus()
  }
  const paste = (at: number, event: ClipboardEvent<HTMLInputElement>) => {
    event.preventDefault()
    put(at, event.clipboardData.getData('text'))
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await window.mousse.platformRequest.request('netEngine.join.code', {
        invitation: join.invitation,
        code
      })
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="engine-code-entry" onSubmit={(event) => void submit(event)}>
      <p>Type the code shown on the other computer.</p>
      <div className="engine-code-boxes" role="group" aria-label="Code">
        {digits.map((digit, at) => (
          <input
            key={at}
            ref={(element) => {
              boxes.current[at] = element
            }}
            className="settings-input engine-code-box"
            value={digit}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            autoFocus={at === 0}
            aria-label={`Digit ${at + 1}`}
            onChange={(event) => put(at, event.target.value)}
            onKeyDown={(event) => back(at, event)}
            onPaste={(event) => paste(at, event)}
          />
        ))}
      </div>
      {join.wrong && (
        <p role="alert" className="chat-error">
          That code didn&apos;t work. If you typed it exactly, the link may have been swapped; get a
          new one another way.
        </p>
      )}
      {typeof join.attemptsLeft === 'number' && (
        <p className="settings-muted">{triesLeft(join.attemptsLeft)}</p>
      )}
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
      <div className="devices-dialog-actions">
        <button type="submit" className="settings-btn ui-btn-primary" disabled={busy || code.length !== 6}>
          Confirm
        </button>
      </div>
    </form>
  )
}

/**
 * The Connect dialog's routes (1b §1.3): every destination the ticket names, with its class (Connect approves
 * them). With "Also let" ticked (`back`), the line that says how the other computer reaches this one: the same way,
 * its routes of the link's kinds going with the pairback; this computer's routes of other kinds are unticked boxes
 * under "Other ways to reach this computer".
 */
export function JoinRoutes({
  preview,
  name,
  back,
  share,
  onShare
}: {
  preview: NetEngineJoinPreview
  /** The other computer's name, for the line on how it reaches this one. */
  name: string
  /** "Also let" is ticked: it may use this computer, so it needs a way to reach it. */
  back: boolean
  share: string[]
  onShare: (route: string, on: boolean) => void
}) {
  const sameWay = back ? (preview.sameWay ?? []) : []
  const others = back ? preview.shareable : []
  return (
    <>
      {!!preview.destinations?.length && (
        <p
          className="settings-muted engine-destinations"
          title={`Connect lets this computer dial these addresses: ${preview.destinations
            .map((item) => item.label)
            .join(', ')}.`}
        >
          {preview.destinations
            .map((item) =>
              // A relay hint comes with no address.
              item.cls === 'relay' ? 'Through a relay' : `${item.label} (${ROUTE_WORDS[item.cls]})`
            )
            .join(', ')}
        </p>
      )}
      {back && (
        <p
          className="settings-muted engine-same-way"
          title="On the same network it finds this computer by itself."
        >
          {sameWay.length
            ? `${name} reaches this computer the same way: ${sameWay
                .map((item) => `${ROUTE_WORDS[item.cls]} ${item.label}`)
                .join(', ')}`
            : `${name} reaches this computer on the same network.`}
        </p>
      )}
      {!!others.length && (
        <fieldset className="engine-share">
          <legend title={`${name} can reach this computer at the ticked addresses too.`}>
            Other ways to reach this computer
          </legend>
          {others.map((item) => (
            <label key={item.route} className="engine-share-item">
              <input
                type="checkbox"
                checked={share.includes(item.route)}
                onChange={(event) => onShare(item.route, event.target.checked)}
              />
              {ROUTE_WORDS[item.cls]} {item.label}
            </label>
          ))}
        </fieldset>
      )}
    </>
  )
}
