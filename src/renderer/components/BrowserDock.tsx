import { Suspense, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import type { BrowserTabRequests } from '../../shared/browser/tabRequests'
import type { BotBrowserScope } from '../lib/botNativeBrowser'
import { claimBrowserDock, releaseBrowserDock, useBrowserDock } from '../lib/browserDock'
import { BrowserPanel, useKeptPanel } from '../lib/lazySurfaces'
import { useAppStore } from '../stores/appStore'
import type { WatchedBrowserFullScreen } from './browser/WatchedBrowserPane'
import { KeepMounted } from './KeepMounted'

/**
 * Before the Browser panel first mounts, the window still tells the service it is on screen and asks for the tabs agents
 * wait for (a bot's run opens its tab here with no thread on screen): any request, or deleted bot data to erase, mounts
 * the panel, which then asks itself.
 */
function useBrowserWanted(mounted: boolean): boolean {
  const profileId = useAppStore((s) => s.profileId)
  const [wanted, setWanted] = useState(false)
  useEffect(() => {
    if (mounted || wanted || !window.mousse?.platformRequest) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const state = await window.mousse.platformRequest.request<BrowserTabRequests>('browser.tabRequests', { profileId, visible: document.visibilityState === 'visible' })
        if (!disposed && (state.tabRequests?.length || state.botPurges?.length)) { setWanted(true); return }
      } catch { /* Asked again on the next poll. */ }
      if (!disposed) timer = setTimeout(() => void poll(), 1_000)
    }
    void poll()
    return () => { disposed = true; clearTimeout(timer) }
  }, [mounted, wanted, profileId])
  return wanted
}

/**
 * A place the browser shows: while mounted it claims the dock, and the one Browser panel is laid over it. A bot's slot
 * shows that bot's own tabs (`botBrowser`); `fullScreen` gives the panel's toolbar its full screen button.
 */
export function BrowserDockSlot({ botBrowser = null, fullScreen, className }: {
  botBrowser?: BotBrowserScope | null
  fullScreen?: WatchedBrowserFullScreen
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const toggle = useRef(fullScreen?.toggle)
  toggle.current = fullScreen?.toggle
  const botId = botBrowser?.botId
  const homeThreadId = botBrowser?.homeThreadId
  const hasFullScreen = fullScreen !== undefined
  const fullScreenOn = Boolean(fullScreen?.on)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const token = claimBrowserDock({
      element,
      botBrowser: botId && homeThreadId ? { botId, homeThreadId } : null,
      ...(hasFullScreen ? { fullScreen: { on: fullScreenOn, toggle: () => toggle.current?.() } } : {})
    })
    return () => releaseBrowserDock(token)
  }, [botId, homeThreadId, hasFullScreen, fullScreenOn])
  return <div ref={ref} className={['browser-dock-slot', className].filter(Boolean).join(' ')} />
}

interface DockRect { left: number; top: number; width: number; height: number }

const sameRect = (a: DockRect | null, b: DockRect | null) =>
  a === b || (a !== null && b !== null && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height)

/** How long the panel follows its slot frame by frame after a transition or animation starts around it. */
const FOLLOW_MS = 600

/**
 * The one Browser panel, mounted once in the workspace and never moved, so every tab's page keeps running while no slot
 * shows it (agents still open, drive and picture tabs). While a slot is claimed and laid out, the panel sits over it;
 * otherwise it keeps its last size off screen, faded out and inert (`keep-mounted-layout-inactive`).
 */
export function BrowserPanelDock() {
  const claim = useBrowserDock((s) => s.claim)
  const browsers = useAppStore((s) => s.browserTabs)
  const [rect, setRect] = useState<DockRect | null>(null)
  const element = claim?.element ?? null

  useLayoutEffect(() => {
    const workspace = element?.closest<HTMLElement>('.app-workspace')
    if (!element || !workspace) { setRect(null); return }
    const sync = () => {
      const slot = element.getBoundingClientRect()
      const area = workspace.getBoundingClientRect()
      const next = element.isConnected && slot.width > 0 && slot.height > 0
        ? { left: slot.left - area.left, top: slot.top - area.top, width: slot.width, height: slot.height }
        : null
      setRect((current) => (sameRect(current, next) ? current : next))
    }
    // Slides and tab switches move the slot without resizing it: follow it frame by frame while they run.
    let frame = 0
    let until = 0
    const tick = () => {
      sync()
      frame = performance.now() < until ? requestAnimationFrame(tick) : 0
    }
    const follow = (event?: Event) => {
      if (event?.target instanceof Element && event.target.closest('.browser-dock-host')) return
      until = performance.now() + FOLLOW_MS
      if (!frame) frame = requestAnimationFrame(tick)
    }
    sync()
    follow()
    const observer = new ResizeObserver(() => sync())
    observer.observe(element)
    observer.observe(workspace)
    window.addEventListener('resize', sync)
    const events = ['transitionrun', 'transitionend', 'animationstart', 'animationend'] as const
    for (const name of events) workspace.addEventListener(name, follow)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', sync)
      for (const name of events) workspace.removeEventListener(name, follow)
      cancelAnimationFrame(frame)
    }
  }, [element])

  const docked = claim !== null && rect !== null
  const kept = useKeptPanel('browser', claim !== null || browsers.length > 0)
  const wanted = useBrowserWanted(kept)
  const mounted = useKeptPanel('browser', claim !== null || browsers.length > 0 || wanted)
  const style: CSSProperties | undefined = docked ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : undefined
  return (
    <KeepMounted active={docked} preserveLayout className="browser-dock-host" style={style}>
      {mounted && <Suspense fallback={null}>
        <BrowserPanel active={docked} botBrowser={claim?.botBrowser ?? null} {...(claim?.fullScreen ? { fullScreen: claim.fullScreen } : {})} />
      </Suspense>}
    </KeepMounted>
  )
}
