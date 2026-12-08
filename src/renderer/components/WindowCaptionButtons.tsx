import { useEffect, useState } from 'react'
import { WindowCloseButton } from './WindowCloseButton'
import { useAppStore } from '../stores/appStore'

function CaptionIcon({ children }: { children: React.ReactNode }) {
  return (
    <svg className="titlebar-caption-icon" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      {children}
    </svg>
  )
}

/**
 * Whether the caption buttons should drop their hover look: from the moment the window is hidden (minimized) until the
 * pointer really moves or presses again. Minimize takes the window away from under the pointer, so Chromium never sees
 * the pointer leave the button; when the window comes back it still holds the pointer's old spot and draws Minimize
 * hovered. A move of the same pointer to that same spot is that replay, not the person, so it does not count. Losing
 * focus alone is not enough: focus moving into a webview blurs the page while the pointer is really on a button.
 */
export function useStaleCaptionHover(): boolean {
  const [stale, setStale] = useState(false)
  useEffect(() => {
    let last: { x: number; y: number; pointerType: string } | null = null
    // Where the pointer was when the window was hidden; undefined while the hover look is real.
    let staleAt: { x: number; y: number; pointerType: string } | null | undefined
    const clear = () => {
      if (staleAt === undefined) return
      staleAt = undefined
      setStale(false)
    }
    const visibility = () => {
      if (document.visibilityState !== 'hidden') return
      staleAt = last
      setStale(true)
    }
    const move = (event: PointerEvent) => {
      last = { x: event.clientX, y: event.clientY, pointerType: event.pointerType }
      if (staleAt && staleAt.x === event.clientX && staleAt.y === event.clientY && staleAt.pointerType === event.pointerType) return
      clear()
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerdown', clear, true)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerdown', clear, true)
    }
  }, [])
  return stale
}

/** Minimize, maximize and close for the frameless window. macOS draws native
 * traffic lights instead, so this renders nothing there. Full-window pages
 * that cover the title bar (Settings) render their own copy. */
export function WindowCaptionButtons() {
  const [isMaximized, setIsMaximized] = useState(false)
  const appInfo = useAppStore((s) => s.appInfo)
  const isMac = appInfo?.platform === 'darwin' || window.mousse.platform === 'darwin'
  const staleHover = useStaleCaptionHover()
  const buttonClass = `icon-btn icon-btn-titlebar${staleHover ? ' titlebar-caption-stale' : ''}`

  useEffect(() => {
    if (isMac) return
    // On failure the button keeps showing Maximize until the next maximize event.
    void window.mousse.window.isMaximized().then(setIsMaximized, () => {})
    return window.mousse.window.onMaximizedChange(setIsMaximized)
  }, [isMac])

  if (isMac) return null

  return (
    <>
      <button type="button" className={buttonClass} title="Minimize" aria-label="Minimize" onClick={() => { void window.mousse.window.minimize() }}>
        <CaptionIcon><path d="M2 6h8" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" /></CaptionIcon>
      </button>
      <button type="button" className={buttonClass} title={isMaximized ? 'Restore' : 'Maximize'} aria-label={isMaximized ? 'Restore' : 'Maximize'} onClick={() => { void window.mousse.window.maximize() }}>
        <CaptionIcon>
          {isMaximized
            ? <path d="M4 2.25h5.75V8M2.25 4.25h5.75V10" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
            : <rect x="2.15" y="2.15" width="7.7" height="7.7" stroke="currentColor" strokeWidth="1.25" />}
        </CaptionIcon>
      </button>
      <WindowCloseButton staleHover={staleHover} onClose={() => { void window.mousse.window.close() }}>
        <CaptionIcon><path d="M3.1 3.1l5.8 5.8M8.9 3.1L3.1 8.9" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" /></CaptionIcon>
      </WindowCloseButton>
    </>
  )
}
