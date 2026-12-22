import { useEffect, useRef, useState, type FormEvent } from 'react'
import { webAddress, type NativeBrowserHistoryAction, type NativeTabControl } from '../../shared/nativeBrowser'
import { ArrowLeft, ArrowRight, Bot, Crosshair, Globe, MousePointer2, Pause, RefreshCw, Smartphone } from '../lib/icons'
import { Turning } from '../lib/turning'
import { controlNativeTab, nudgeNativeTab, useNativeBrowser, useNativeBrowserStore } from '../stores/nativeBrowserStore'
import './nativeBrowserPanel.css'

/** Page layers that draw over a native browser surface: while one covers the viewport, the native page steps aside. */
const OVERLAYS = '.modal-overlay, .ui-modal-overlay, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'

function covers(viewport: HTMLElement): boolean {
  const area = viewport.getBoundingClientRect()
  for (const element of document.querySelectorAll(OVERLAYS)) {
    if (viewport.contains(element)) continue
    for (const rect of element.getClientRects()) {
      if (rect.width && rect.height && rect.left < area.right && rect.right > area.left && rect.top < area.bottom && rect.bottom > area.top) return true
    }
  }
  return false
}

/** Whether a menu, dialog or list popup of the page overlaps `viewport`. Follows the DOM as it changes; no polling. */
export function useCovered(viewport: HTMLElement | null, active: boolean): boolean {
  const [covered, setCovered] = useState(false)
  useEffect(() => {
    if (!viewport || !active) {
      setCovered(false)
      return
    }
    const check = () => setCovered(covers(viewport))
    check()
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [viewport, active])
  return covered
}

const HOLDER: Record<NativeTabControl['holder'], { icon: typeof Bot; status: string; title: string }> = {
  agent: { icon: Bot, status: 'The agent has this tab', title: 'The agent is using this tab. Click to take over; it waits until you hand it back.' },
  asked: { icon: MousePointer2, status: 'Waiting for you on this tab', title: 'The agent asked you to act in this tab. Click when done to hand it back.' },
  person: { icon: Smartphone, status: 'Another device has this tab', title: 'Someone is using this tab from another device. Click to take over here.' },
  paused: { icon: Pause, status: 'The agent is paused on this tab', title: 'The agent is paused on this tab until it is handed back. Click to take over.' },
  you: { icon: MousePointer2, status: 'You have this tab', title: 'You have this tab. Click to hand it back to the agent.' }
}

/**
 * Who controls the tab, as one toggle: pressed while this window holds it. A click takes it over while the agent or
 * another device holds it (this window's mouse and keys do not reach the page until then), or hands it back. A press
 * on the page meanwhile lights it up and spells it out.
 */
export function NativeTabControlButton({ threadId, tabId, control, className }: { threadId: string; tabId: string; control: NativeTabControl; className: string }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  useEffect(() => setFailed(null), [control.epoch, control.holder])
  const mine = control.holder === 'you'
  const nudged = useNativeBrowserStore((state) => (state.nudge?.tabId === tabId ? state.nudge.count : 0))
  const releases = mine || control.holder === 'asked'
  const { icon: Icon, status, title } = HOLDER[control.holder]
  const calls = nudged > 0 && !releases
  const act = () => {
    if (busy) return
    setBusy(true)
    setFailed(null)
    void controlNativeTab(threadId, tabId, releases ? 'release' : 'take', control.epoch)
      .catch((error: unknown) => setFailed(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (\w+Error: )?/, '') : 'The tab changed'))
      .finally(() => setBusy(false))
  }
  return (
    <>
      <button
        // Each press plays the ring again.
        key={calls ? nudged : 0}
        type="button"
        className={`${className}${calls ? ' is-calling' : ''}`}
        aria-label={calls ? 'Take control' : 'Control this tab'}
        aria-pressed={mine}
        aria-disabled={busy || undefined}
        title={failed ?? (control.holder === 'asked' && control.asks ? control.asks : title)}
        onClick={act}
      >
        <Icon size={14} aria-hidden="true" />
        {calls && <span>Take control</span>}
      </button>
      <span className="sr-only" role="status">{calls ? `${status}. Take control to use the page.` : status}</span>
    </>
  )
}

/** Calm single-row bar shown while the agent waits for a person to finish a step in the tab. */
export function NativeTabAskBar({
  threadId,
  tabId,
  control,
  compact = false
}: {
  threadId: string
  tabId: string
  control: NativeTabControl
  compact?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  useEffect(() => setFailed(null), [control.epoch, control.holder])
  if (control.holder !== 'asked') return null
  const text = control.asks?.trim() || 'Waiting for you in this tab'
  const handBack = () => {
    if (busy) return
    setBusy(true)
    setFailed(null)
    void controlNativeTab(threadId, tabId, 'release', control.epoch)
      .catch((error: unknown) => setFailed(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (\w+Error: )?/, '') : 'The tab changed'))
      .finally(() => setBusy(false))
  }
  return (
    <div className={`native-browser-ask${compact ? ' is-compact' : ''}`} role="status">
      <span className="native-browser-ask-dot" aria-hidden="true" />
      <span className="native-browser-ask-text" title={failed ?? text}>{failed ?? text}</span>
      <button type="button" className="native-browser-ask-btn" disabled={busy} onClick={handBack}>
        Hand back
      </button>
    </div>
  )
}

/**
 * The thread's selected native tab in the panel: its toolbar here, its page a native view main lays over the viewport.
 * `showing` is false while the panel is hidden, closing or covered by a page of the app; the page then leaves the
 * window, still live in main.
 */
export function NativeBrowserPanel({ threadId, showing }: { threadId: string; showing: boolean }) {
  const state = useNativeBrowser(threadId)
  const tab = state?.tabs.find((entry) => entry.id === state.selectedId)
  const control = tab ? state?.controls?.[tab.id] : undefined
  // Someone else holds the tab (and is not asking this person to act): main keeps input off the page, toolbar waits.
  const locked = control !== undefined && control.holder !== 'you' && control.holder !== 'asked'
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null)
  const covered = useCovered(viewport, showing)
  const placed = showing && !covered && Boolean(tab)

  // Main mounts whichever tab it selected for the thread (a sign-in child included); the panel only says where.
  useEffect(() => {
    const browser = window.mousse.nativeBrowser
    if (!placed || !viewport) {
      void browser.place({ clear: 'panel' }).catch(() => {})
      return
    }
    const place = () => {
      const { x, y, width, height } = viewport.getBoundingClientRect()
      if (width < 1 || height < 1) void browser.place({ clear: 'panel' }).catch(() => {})
      else void browser.place({ threadId, kind: 'panel', bounds: { x: Math.max(0, x), y: Math.max(0, y), width, height } }).catch(() => {})
    }
    place()
    // Size changes, window resizes, and the end of a slide or fade that moved the panel without resizing it.
    const observer = new ResizeObserver(place)
    observer.observe(viewport)
    observer.observe(document.documentElement)
    window.addEventListener('resize', place)
    document.addEventListener('transitionend', place, true)
    document.addEventListener('animationend', place, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      document.removeEventListener('transitionend', place, true)
      document.removeEventListener('animationend', place, true)
      void browser.place({ clear: 'panel' }).catch(() => {})
    }
  }, [placed, viewport, threadId])

  const [address, setAddress] = useState('')
  const [invalid, setInvalid] = useState(false)
  const editing = useRef(false)
  const input = useRef<HTMLInputElement | null>(null)
  const tabId = tab?.id
  const url = tab?.url ?? ''
  useEffect(() => {
    if (editing.current) return
    setAddress(url)
    setInvalid(false)
  }, [url, tabId])
  // A new blank tab asks for an address at once.
  useEffect(() => {
    if (tabId && !url && showing) input.current?.focus()
  }, [tabId, url, showing])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!tab || locked) return
    const target = webAddress(address)
    if (!target) {
      setInvalid(true)
      return
    }
    editing.current = false
    setInvalid(false)
    setAddress(target)
    input.current?.blur()
    void window.mousse.nativeBrowser.navigate(threadId, tab.id, target).catch(() => setInvalid(true))
  }
  const go = (action: NativeBrowserHistoryAction) => {
    if (tab) void window.mousse.nativeBrowser.history(threadId, tab.id, action).catch(() => {})
  }

  const [picking, setPicking] = useState(false)
  const pick = () => {
    if (!tab) return
    if (picking) {
      void window.mousse.nativeBrowser.pick(threadId, tab.id, false).catch(() => {})
      return
    }
    setPicking(true)
    void window.mousse.nativeBrowser.pick(threadId, tab.id, true).catch(() => {}).finally(() => setPicking(false))
  }
  // Another tab, or none, ends the pick: nothing on screen would say it goes on.
  useEffect(() => {
    if (!picking || !tabId) return
    return () => { void window.mousse.nativeBrowser.pick(threadId, tabId, false).catch(() => {}) }
  }, [picking, threadId, tabId])

  return (
    <div className="native-browser keep-mounted-pane">
      <form className={`native-browser-toolbar${locked ? ' is-locked' : ''}`} onSubmit={submit}
        // A press on what someone else's control turned off says how to get it back.
        onMouseDown={(event) => { if (tab && locked && !(event.target as Element).closest('.native-browser-control-btn')) nudgeNativeTab(tab.id) }}>
        <button type="button" className="native-browser-btn" title="Back" aria-label="Back" disabled={locked || !tab?.canGoBack} onClick={() => go('back')}>
          <ArrowLeft size={14} />
        </button>
        <button type="button" className="native-browser-btn" title="Forward" aria-label="Forward" disabled={locked || !tab?.canGoForward} onClick={() => go('forward')}>
          <ArrowRight size={14} />
        </button>
        <button type="button" className={`native-browser-btn${tab?.loading ? ' is-loading' : ''}`} title="Reload" aria-label="Reload" disabled={locked || !tab?.url} onClick={() => go('reload')}>
          {tab?.loading ? <Turning className="native-browser-spin"><RefreshCw size={14} /></Turning> : <RefreshCw size={14} />}
        </button>
        <label className={`native-browser-address${invalid ? ' is-invalid' : ''}`}>
          <Globe size={14} aria-hidden="true" className="native-browser-address-icon" />
          <input
            ref={input}
            value={address}
            disabled={!tab || locked}
            spellCheck={false}
            autoComplete="off"
            aria-label="Web address"
            aria-invalid={invalid || undefined}
            title={invalid ? 'Enter a web address (http or https)' : undefined}
            placeholder="Web address"
            onFocus={(event) => { editing.current = true; event.currentTarget.select() }}
            onBlur={() => { editing.current = false }}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              editing.current = false
              setAddress(url)
              setInvalid(false)
              event.currentTarget.blur()
            }}
            onChange={(event) => { setAddress(event.target.value); setInvalid(false) }}
          />
        </label>
        <button type="button" className={`native-browser-btn${picking ? ' is-picking' : ''}`} title={picking ? 'Stop picking (Esc)' : 'Pick an element for the chat'} aria-label="Pick an element for the chat" aria-pressed={picking} disabled={locked || !tab?.url} onClick={pick}>
          <Crosshair size={14} />
        </button>
        {tab && control && <NativeTabControlButton threadId={threadId} tabId={tab.id} control={control} className="native-browser-control-btn" />}
      </form>
      {tab && control && <NativeTabAskBar threadId={threadId} tabId={tab.id} control={control} />}
      <div ref={setViewport} className="native-browser-viewport" />
    </div>
  )
}
