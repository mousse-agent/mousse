import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { FloatingPortal, FLOATING_LAYER_Z_INDEX } from '../lib/floatingLayer'
import { isQualifiedId } from '../../shared/threadRef'
import { useAppStore } from '../stores/appStore'
import { isAbsolutePath, joinFolder, normalizeFolderPath } from '../utils/filesBrowse'
import { ipcErrorLine } from '../lib/errorText'
import { showToast } from './ui/Toast'
import './integrations/rowMenu.css'

/** Where the menu opens. */
type MenuAt = { x: number; y: number }

/**
 * The full path a chat's file link names on this computer: as written when absolute, else read from the active
 * thread's folder, as a click opens it. Null for a thread of another computer, whose files are not here.
 */
export async function localLinkPath(path: string): Promise<string | null> {
  const threadId = useAppStore.getState().activeThreadId
  const thread = useAppStore.getState().threads.find((item) => item.id === threadId)
  if ((threadId && isQualifiedId(threadId)) || thread?.node) return null
  if (isAbsolutePath(path)) return normalizeFolderPath(path)
  const root = await window.mousse.app.getFilesRoot(threadId)
  return root ? joinFolder(root, path) : null
}

/**
 * The right-click menu of a file link in a chat: Show in folder (File Explorer, Finder or the Files app) and Copy
 * path. The menu key or Shift+F10 opens it from the keyboard. Spread `bind` on the link and render `menu` beside it.
 */
export function useFileLinkMenu(path: string | null): {
  bind: { onContextMenu?: (event: MouseEvent<HTMLElement>) => void; onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void }
  menu: ReactNode
} {
  const [at, setAt] = useState<MenuAt | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const close = useCallback((refocus: boolean) => {
    setAt(null)
    if (refocus && opener.current?.isConnected) opener.current.focus()
  }, [])
  if (!path) return { bind: {}, menu: null }
  const bind = {
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      event.preventDefault()
      event.stopPropagation()
      opener.current = event.currentTarget
      setAt({ x: event.clientX, y: event.clientY })
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
      event.preventDefault()
      opener.current = event.currentTarget
      const box = event.currentTarget.getBoundingClientRect()
      setAt({ x: box.left + 12, y: box.top + 12 })
    }
  }
  return { bind, menu: at ? <FileLinkMenu at={at} path={path} onClose={close} /> : null }
}

function FileLinkMenu({ at, path, onClose }: { at: MenuAt; path: string; onClose(refocus: boolean): void }) {
  const panel = useRef<HTMLDivElement>(null)
  // Undefined while the full path is read; null when the file is not on this computer.
  const [local, setLocal] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    void localLinkPath(path).then((found) => { if (live) setLocal(found) }, () => { if (live) setLocal(null) })
    return () => { live = false }
  }, [path])
  useEffect(() => {
    panel.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
    const away = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node)) onClose(false) }
    const keys = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); return }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      const items = [...(panel.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])]
      const index = items.indexOf(document.activeElement as HTMLButtonElement)
      items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
      event.preventDefault()
    }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', keys, true)
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', keys, true) }
  }, [onClose])
  // A little off the pointer, and kept 8px inside the window: the menu is about 180 by 80.
  const left = Math.max(8, Math.min(at.x + 4, window.innerWidth - 188 - 8))
  const top = Math.max(8, Math.min(at.y + 4, window.innerHeight - 88 - 8))
  const showInFolder = () => {
    onClose(true)
    if (!local) return
    void window.mousse.localFiles.showInFolder(local).catch((error: unknown) =>
      showToast({ key: 'file-link-folder', tone: 'error', message: ipcErrorLine(error) || 'Couldn’t show the file in its folder.' }))
  }
  const copyPath = () => {
    onClose(true)
    void navigator.clipboard.writeText(local ?? path).then(
      () => showToast({ key: 'file-link-copied', message: 'Path copied' }),
      () => showToast({ key: 'file-link-copied', tone: 'error', message: 'Couldn’t copy the path' })
    )
  }
  return <FloatingPortal>
    <div ref={panel} className="row-menu file-link-menu" role="menu" aria-label="File actions" style={{ position: 'fixed', left, top, zIndex: FLOATING_LAYER_Z_INDEX }}
      onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
      {local !== null && <button type="button" role="menuitem" className="row-menu-item" disabled={local === undefined} onClick={showInFolder}>Show in folder</button>}
      <button type="button" role="menuitem" className="row-menu-item" title={local ?? path} onClick={copyPath}>Copy path</button>
    </div>
  </FloatingPortal>
}
