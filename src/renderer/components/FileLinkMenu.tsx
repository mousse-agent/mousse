import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { FloatingPortal, FLOATING_LAYER_Z_INDEX } from '../lib/floatingLayer'
import { isQualifiedId } from '../../shared/threadRef'
import { linkFilesRoot } from '../hooks/useActiveProjectPath'
import { useAppStore } from '../stores/appStore'
import { isAbsolutePath, joinFolder, normalizeFolderPath } from '../utils/filesBrowse'
import { ipcErrorLine } from '../lib/errorText'
import { showToast } from './ui/Toast'
import './integrations/rowMenu.css'

/** Where the menu opens. */
export type MenuAt = { x: number; y: number }

/**
 * The full path a chat's file link names on this computer: as written when absolute, else read from the active
 * thread's folder, as a click opens it. Null for a thread of another computer, whose files are not here.
 */
export async function localLinkPath(path: string): Promise<string | null> {
  const threadId = useAppStore.getState().activeThreadId
  const thread = useAppStore.getState().threads.find((item) => item.id === threadId)
  if ((threadId && isQualifiedId(threadId)) || thread?.node) return null
  if (/^~[\\/]/.test(path) && typeof window.mousse.fs?.listDrives === 'function') {
    const home = await window.mousse.fs.listDrives().then((places) => places.home, () => null)
    if (home) return joinFolder(home, path.slice(2))
  }
  if (isAbsolutePath(path)) return normalizeFolderPath(path)
  const root = await linkFilesRoot(threadId)
  return root ? joinFolder(root, path) : null
}

/** What the focus goes back to when a menu closes: the control inside `element` that has it, else `element`. */
function focusedIn(element: HTMLElement): HTMLElement {
  const focused = document.activeElement
  return focused instanceof HTMLElement && focused !== element && element.contains(focused) ? focused : element
}

/** One row of a file's menu: its words, and what it does once the menu closed. */
export type FileMenuItem = { label: string; run(): void; disabled?: boolean; title?: string }

/**
 * Opens a menu on right-click and on the menu key or Shift+F10, from the element `bind` is spread on, and gives the
 * focus back to it when the menu closes from the keyboard. The event stops at that element: a menu around it (the
 * window's own) stays reachable from everything outside it. `render` draws the menu at `at`.
 */
export function useContextMenu(render: ((at: MenuAt, close: (refocus: boolean) => void) => ReactNode) | null): {
  bind: { onContextMenu?: (event: MouseEvent<HTMLElement>) => void; onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void }
  menu: ReactNode
  open: boolean
} {
  const [at, setAt] = useState<MenuAt | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const close = useCallback((refocus: boolean) => {
    setAt(null)
    if (refocus && opener.current?.isConnected) opener.current.focus()
  }, [])
  if (!render) return { bind: {}, menu: null, open: false }
  const bind = {
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      event.preventDefault()
      event.stopPropagation()
      opener.current = focusedIn(event.currentTarget)
      setAt({ x: event.clientX, y: event.clientY })
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
      event.preventDefault()
      event.stopPropagation()
      opener.current = focusedIn(event.currentTarget)
      const box = opener.current.getBoundingClientRect()
      setAt({ x: box.left + 12, y: box.top + 12 })
    }
  }
  return { bind, menu: at ? render(at, close) : null, open: at !== null }
}

/**
 * The app's row menu at a point (`at`): the first row focused, Up and Down move, Escape or a click outside closes it.
 * Kept 8px inside the window. The one menu of a file in a chat: a thread's file link, a bot's picture, preview or chip.
 */
export function FileMenu({ at, label, items, className, onClose }: { at: MenuAt; label: string; items: readonly FileMenuItem[]; className?: string; onClose(refocus: boolean): void }) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    panel.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
    const away = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node)) onClose(false) }
    const keys = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); return }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      const rows = [...(panel.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])]
      const index = rows.indexOf(document.activeElement as HTMLButtonElement)
      rows[(index + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length]?.focus()
      event.preventDefault()
    }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', keys, true)
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', keys, true) }
  }, [onClose])
  // A little off the pointer, and kept 8px inside the window: the menu is about 188 wide and 32 a row.
  const height = 8 + items.length * 32
  const left = Math.max(8, Math.min(at.x + 4, window.innerWidth - 188 - 8))
  const top = Math.max(8, Math.min(at.y + 4, window.innerHeight - height - 8))
  return <FloatingPortal>
    <div ref={panel} className={`row-menu${className ? ` ${className}` : ''}`} role="menu" aria-label={label} style={{ position: 'fixed', left, top, zIndex: FLOATING_LAYER_Z_INDEX }}
      onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()} onContextMenu={(event) => { event.preventDefault(); event.stopPropagation() }}>
      {items.map((item) => <button key={item.label} type="button" role="menuitem" className="row-menu-item" disabled={item.disabled} title={item.title}
        onClick={() => { onClose(true); item.run() }}>{item.label}</button>)}
    </div>
  </FloatingPortal>
}

/** Puts a path on the clipboard and says so. */
export function copyPathToClipboard(path: string): void {
  void navigator.clipboard.writeText(path).then(
    () => showToast({ key: 'file-link-copied', message: 'Path copied' }),
    () => showToast({ key: 'file-link-copied', tone: 'error', message: 'Couldn’t copy the path' })
  )
}

/**
 * The right-click menu of a file link in a chat: Show in folder (File Explorer, Finder or the Files app) and Copy
 * path. The menu key or Shift+F10 opens it from the keyboard. Spread `bind` on the link and render `menu` beside it.
 */
export function useFileLinkMenu(path: string | null): {
  bind: { onContextMenu?: (event: MouseEvent<HTMLElement>) => void; onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void }
  menu: ReactNode
} {
  const { bind, menu } = useContextMenu(path ? (at, close) => <FileLinkMenu at={at} path={path} onClose={close} /> : null)
  return { bind, menu }
}

function FileLinkMenu({ at, path, onClose }: { at: MenuAt; path: string; onClose(refocus: boolean): void }) {
  // Undefined while the full path is read; null when the file is not on this computer.
  const [local, setLocal] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    void localLinkPath(path).then((found) => { if (live) setLocal(found) }, () => { if (live) setLocal(null) })
    return () => { live = false }
  }, [path])
  const showInFolder = () => {
    if (!local) return
    void window.mousse.localFiles.showInFolder(local).catch((error: unknown) =>
      showToast({ key: 'file-link-folder', tone: 'error', message: ipcErrorLine(error) || 'Couldn’t show the file in its folder.' }))
  }
  const items: FileMenuItem[] = [
    ...(local !== null ? [{ label: 'Show in folder', disabled: local === undefined, run: showInFolder }] : []),
    { label: 'Copy path', title: local ?? path, run: () => copyPathToClipboard(local ?? path) }
  ]
  return <FileMenu at={at} label="File actions" items={items} className="file-link-menu" onClose={onClose} />
}
