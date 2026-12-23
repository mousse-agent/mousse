import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, Gauge, Laptop, Pencil, Settings, User, X } from '../../lib/icons'
import { modalBackdrop } from '../../lib/modalBackdrop'
import { coverMotion } from '../../lib/offscreenMotion'
import { PlusAvatar } from '../profiles/PlusAvatar'
import { useDialogFocus } from '../ui/Modal'
import { followMoves, movesMs } from './page/moves'
import { Fade, IconButton } from './page/parts'
import { closestUse, planLine, plusDevices, plusUse, percentUsed, USAGE_WARN_SHARE, type plusStateWord } from './plusRows'
import { AccountPage, DevicesPage, ProfilePage, UsagePage, type PlusApi, type PlusTab } from './PlusTabs'
import { plusAccountName } from './usePlusAccount'

const TAB_NAME: Readonly<Record<PlusTab, string>> = { usage: 'Usage', devices: 'Devices', profile: 'Profile', account: 'Account' }

type Props = PlusApi & { state: NonNullable<ReturnType<typeof plusStateWord>> }

/**
 * The signed-in Mousse ID: a bar with who it is, how much of the plan is used and how many computers it has. Anything
 * pressed on it opens it as a window, which grows out of the bar and goes back into it: the picture, the name and the
 * ring are the same ones all along.
 */
export function PlusAccount(props: Props) {
  const bar = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState<{ tab: PlusTab; closing?: boolean }>()
  const last = useRef<PlusTab>('usage')
  const show = (tab: PlusTab) => {
    last.current = tab
    setShown({ tab })
  }
  return (
    <>
      <div ref={bar} className={`plus-slot${shown ? ' away' : ''}`} data-settings-anchor="account-mousse-plus" data-still="">
        <Card {...props} onTab={(tab) => show(tab ?? last.current)} />
      </div>
      {shown &&
        createPortal(
          <PlusWindow
            {...props}
            bar={() => bar.current!.getBoundingClientRect()}
            tab={shown.tab}
            closing={!!shown.closing}
            onTab={(tab) => show(tab ?? last.current)}
            onClose={() => setShown({ ...shown, closing: true })}
            onGone={() => setShown(undefined)}
          />,
          document.body
        )}
    </>
  )
}

/** The window over the page. It starts as the bar, in the bar's place, so that opening it only changes what is there. */
function PlusWindow({
  bar,
  tab,
  closing,
  onClose,
  onGone,
  ...props
}: Props & { bar: () => DOMRect; tab: PlusTab; closing: boolean; onTab: (tab?: PlusTab) => void; onClose: () => void; onGone: () => void }) {
  const layer = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [grown, setGrown] = useState(false)
  const [place, setPlace] = useState(bar)
  const open = grown && !closing
  useLayoutEffect(() => {
    const stop = followMoves(layer.current!)
    setGrown(true)
    return stop
  }, [])
  const measure = useRef(bar)
  measure.current = bar
  const gone = useRef(onGone)
  gone.current = onGone
  useLayoutEffect(() => {
    if (!closing) return
    setPlace(measure.current())
    const timer = setTimeout(() => gone.current(), movesMs())
    return () => clearTimeout(timer)
  }, [closing])
  useDialogFocus(panel, open, onClose)
  const at = { '--plus-left': `${place.left}px`, '--plus-top': `${place.top}px`, '--plus-width': `${place.width}px` } as CSSProperties
  return (
    <div ref={coverMotion} className={`plus-layer settings-scope${open ? ' open' : ''}`} {...modalBackdrop}>
      <div ref={layer} className="plus-stage" style={at}>
        <div
          ref={panel}
          className="plus-slot plus-window"
          tabIndex={-1}
          {...(open ? { role: 'dialog', 'aria-modal': true, 'aria-label': 'Mousse ID' } : { inert: true })}
        >
          <Card {...props} tab={open ? tab : undefined} onClose={onClose} />
        </div>
      </div>
    </div>
  )
}

/** The bar, or with a `tab` the window: one card in two sizes. */
function Card({ tab, onTab, onClose, state, ...api }: Props & { tab?: PlusTab; onTab: (tab?: PlusTab) => void; onClose?: () => void }) {
  const { plus, status, call } = api
  const id = useId()
  const use = closestUse(plusUse(plus))
  const computers = 1 + plusDevices(status).filter((device) => !device.phone).length
  const profile = !!plus.profile
  const picture = <PlusAvatar plus={plus} large />
  return (
    <section className={`plus-card${tab ? ' open' : ''}`} aria-label="Mousse ID" data-plus-state={plus.state}>
      <i className="plus-fill" data-move="plus-fill" data-move-as="size" />
      <div className="plus-clip" data-move="plus-clip" data-move-as="clip">
        {!tab && <button type="button" className="plus-whole" aria-haspopup="dialog" aria-label="Manage Mousse ID" title="Manage Mousse ID" onClick={() => onTab()} />}
        <div className="plus-id">
          {profile && !tab ? (
            <button type="button" className="plus-picture" data-move="plus-picture" aria-label="Your profile" title="Your profile" onClick={() => onTab('profile')}>
              {picture}
            </button>
          ) : (
            <span className="plus-picture" data-move="plus-picture">
              {picture}
            </span>
          )}
          <span className="plus-name">
            <span>
              <b data-move="plus-name">
                <Fade text={plusAccountName(plus)} />
              </b>
              {profile && !tab && (
                <IconButton label="Edit profile" onClick={() => onTab('profile')}>
                  <Pencil size={13} />
                </IconButton>
              )}
            </span>
            <small className={state.ok ? undefined : 'dp-warn'} title={state.detail} data-move="plus-plan">
              <Fade text={state.ok ? planLine(plus) : state.text} />
            </small>
          </span>
          {tab ? (
            <IconButton label="Close" onClick={() => onClose?.()}>
              <X size={16} />
            </IconButton>
          ) : (
            <span className="plus-figures">
              {use && (
                <Figure title="Usage" value={percentUsed(use.share)} text="of relay data used" onClick={() => onTab('usage')}>
                  <Ring share={use.share} size={28} />
                </Figure>
              )}
              <Figure title="Devices" value={String(computers)} text={computers === 1 ? 'computer' : 'computers'} onClick={() => onTab('devices')}>
                <TabIcon tab="devices" size={18} />
              </Figure>
              <ChevronRight size={14} aria-hidden="true" />
            </span>
          )}
        </div>
        {tab && (
          <>
            <Tabs id={id} tab={tab} tabs={(['usage', 'devices', 'profile', 'account'] as const).filter((item) => item !== 'profile' || profile)} share={use?.share} onTab={onTab} />
            <div className="plus-scroll">
              <div key={tab} id={`${id}-page`} className="plus-page" role="tabpanel" aria-labelledby={`${id}-${tab}`} data-move="plus-page" data-move-as="swap">
                {tab === 'usage' ? (
                  <UsagePage {...api} />
                ) : tab === 'devices' ? (
                  <DevicesPage {...api} />
                ) : tab === 'profile' ? (
                  <ProfilePage {...api} />
                ) : (
                  <AccountPage
                    {...api}
                    onSignOut={() => {
                      onClose?.()
                      void call('netEngine.plus.signOut')
                    }}
                  />
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  )
}

const Figure = ({ title, value, text, onClick, children }: { title: string; value: string; text: string; onClick: () => void; children: ReactNode }) => (
  <button type="button" className="plus-figure" title={title} onClick={onClick}>
    {children}
    <span>
      <b>{value}</b>
      <small>{text}</small>
    </span>
  </button>
)

/** How much of the allowance that runs out first is used. Nothing used draws no ring. */
const Ring = ({ share, size }: { share: number; size: number }) => {
  const round = 2 * Math.PI * 11
  return (
    <span className={`plus-ring${share >= USAGE_WARN_SHARE ? ' warn' : ''}`} data-move="plus-ring" data-move-as="scale" style={{ width: size, height: size }} aria-hidden="true">
      {share > 0 ? (
        <svg viewBox="0 0 28 28">
          <circle cx="14" cy="14" r="11" />
          <circle cx="14" cy="14" r="11" transform="rotate(-90 14 14)" style={{ strokeDasharray: `${Math.max(1, round * share)}px ${round}px` }} />
        </svg>
      ) : (
        <Gauge size={size === 28 ? 18 : 15} />
      )}
    </span>
  )
}

const TabIcon = ({ tab, size = 15, share = 0 }: { tab: PlusTab; size?: number; share?: number }) =>
  tab === 'usage' ? (
    <Ring share={share} size={17} />
  ) : (
    <span className="plus-tab-icon" data-move={`plus-icon-${tab}`} data-move-as="scale" style={{ width: size, height: size }} aria-hidden="true">
      {tab === 'devices' ? <Laptop size={size} /> : tab === 'profile' ? <User size={size} /> : <Settings size={size} />}
    </span>
  )

function Tabs({ id, tab, tabs, share, onTab }: { id: string; tab: PlusTab; tabs: readonly PlusTab[]; share?: number; onTab: (tab: PlusTab) => void }) {
  const list = useRef<HTMLDivElement>(null)
  const moved = useRef(false)
  // The arrow keys take the focus along to the page they open.
  useEffect(() => {
    if (moved.current) list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
    moved.current = false
  }, [tab])
  const keyDown = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key]
    if (!step) return
    event.preventDefault()
    moved.current = true
    onTab(tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length]!)
  }
  return (
    <div ref={list} className="plus-tabs" role="tablist" aria-label="Mousse ID" onKeyDown={keyDown}>
      {tabs.map((item) => (
        <button
          key={item}
          type="button"
          role="tab"
          id={`${id}-${item}`}
          className="plus-tab"
          aria-selected={item === tab}
          aria-controls={`${id}-page`}
          tabIndex={item === tab ? 0 : -1}
          onClick={() => onTab(item)}
        >
          {item === tab && <i className="dp-sel" data-move="plus-tab" data-move-as="size" />}
          <TabIcon tab={item} share={share} />
          <span>{TAB_NAME[item]}</span>
        </button>
      ))}
    </div>
  )
}
