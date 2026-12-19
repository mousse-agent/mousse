import { useEffect, useRef, useState, type FormEvent } from 'react'
import { webAddress, type NativeBrowserHistoryAction, type NativeTabControl } from '../../shared/nativeBrowser'
import { ArrowLeft, ArrowRight, Globe, RefreshCw } from '../lib/icons'
import { controlNativeTab, useNativeBrowser } from '../stores/nativeBrowserStore'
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

const HOLDER_LABEL: Record<Exclude<NativeTabControl['holder'], 'you'>, { status: string; title: string }> = {
  agent: { status: 'Agent working', title: 'The agent is using this tab. Take it over to use it yourself; the agent waits until you hand it back.' },
  person: { status: 'In use elsewhere', title: 'Someone is using this tab from another device. Take it over to use it here.' },
  paused: { status: 'Paused', title: 'The agent is paused on this tab until someone hands it back. Take it over to use it.' }
}

/**
 * Who controls the tab, and the one action this window has on it: take it over while the agent or another device holds
 * it (this window's mouse and keys do not reach the page until then), or hand it back once this window holds it.
 */
export function NativeTabControlButton({ threadId, tabId, control, className }: { threadId: string; tabId: string; control: NativeTabControl; className: string }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  useEffect(() => setFailed(null), [control.epoch, control.holder])
  const holder = control.holder
  const mine = holder === 'you'
  const label = holder === 'you' ? null : HOLDER_LABEL[holder]
  const act = () => {
    setBusy(true)
    setFailed(null)
    void controlNativeTab(threadId, tabId, mine ? 'release' : 'take', control.epoch)
      .catch((error: unknown) => setFailed(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (\w+Error: )?/, '') : 'The tab changed'))
      .finally(() => setBusy(false))
  }
  return (
    <div className="native-browser-control" role="status">
      {label && <span className="native-browser-control-status" title={label.title}>{label.status}</span>}
      <button
        type="button"
        className={className}
        disabled={busy}
        title={failed ?? (mine ? 'You have this tab. Hand it back so the agent can carry on.' : label!.title)}
        onClick={act}
      >
        {mine ? 'Hand back' : 'Take over'}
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
  // Someone else holds the tab: main keeps this window's input off the page, and the toolbar waits too.
  const locked = control !== undefined && control.holder !== 'you'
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

  return (
    <div className="native-browser keep-mounted-pane">
      <form className="native-browser-toolbar" onSubmit={submit}>
        <button type="button" className="native-browser-btn" title="Back" aria-label="Back" disabled={locked || !tab?.canGoBack} onClick={() => go('back')}>
          <ArrowLeft size={14} />
        </button>
        <button type="button" className="native-browser-btn" title="Forward" aria-label="Forward" disabled={locked || !tab?.canGoForward} onClick={() => go('forward')}>
          <ArrowRight size={14} />
        </button>
        <button type="button" className={`native-browser-btn${tab?.loading ? ' is-loading' : ''}`} title="Reload" aria-label="Reload" disabled={locked || !tab?.url} onClick={() => go('reload')}>
          <RefreshCw size={14} />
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
        {tab && control && <NativeTabControlButton threadId={threadId} tabId={tab.id} control={control} className="native-browser-control-btn" />}
      </form>
      <div ref={setViewport} className="native-browser-viewport" />
    </div>
  )
}
