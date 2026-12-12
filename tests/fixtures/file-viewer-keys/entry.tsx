import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { FullScreenButton, useFileViewRegion } from '../../../src/renderer/components/fileViewer/FileViewRegion'
import { ImageViewer } from '../../../src/renderer/components/fileViewer/ImageViewer'

/**
 * A place showing a picture, as the Files panel shows one: its bar with a text field and the full screen button, and
 * the picture's viewer. Beside it, a text field of the app outside any viewer.
 */
function picture(): string {
  const canvas = document.createElement('canvas')
  canvas.width = 1600
  canvas.height = 1000
  const context = canvas.getContext('2d')!
  context.fillStyle = '#f5f7fa'
  context.fillRect(0, 0, 1600, 1000)
  context.fillStyle = '#3355aa'
  for (let index = 0; index < 16; index++) context.fillRect(40 + index * 95, 900 - index * 50, 60, index * 50)
  return canvas.toDataURL('image/png')
}

function Place({ src }: { src: string }) {
  const region = useFileViewRegion(true)
  return <div ref={region.ref} tabIndex={-1} className={`file-view-region place${region.fullScreen ? ' is-file-full-screen' : ''}`} onKeyDown={region.onKeyDown}
>
    <div style={{ display: 'flex', gap: 6 }}>
      <input id="inside" aria-label="Name" />
      <FullScreenButton region={region} className="full" />
      {/* An HTML preview as the Files panel shows one: sandboxed, no scripts, its keys its own. */}
      <iframe id="frame" sandbox="" title="Preview" srcDoc="<input aria-label='Field in the preview'>" style={{ width: 60, height: 24 }} />
    </div>
    <region.Provider><ImageViewer src={src} alt="chart" /></region.Provider>
  </div>
}

// The place's size in the page, as a panel gives it; full screen's own rules take over from it.
const sizing = document.createElement('style')
sizing.textContent = '.place { display: flex; flex-direction: column; width: 420px; height: 320px; }'
document.head.append(sizing)

const errors: string[] = []
window.addEventListener('error', (event) => errors.push(event.message))
const root = createRoot(document.getElementById('root')!)
flushSync(() => root.render(<div style={{ display: 'flex', gap: 12 }}><textarea id="outside" aria-label="Notes" /><Place src={picture()} /></div>))

const place = () => document.querySelector<HTMLElement>('.place')!
;(window as unknown as { qa: unknown }).qa = {
  ready: () => (document.querySelector('.file-zoom-value')?.textContent ?? '–') !== '–',
  focus: (selector: string) => { document.querySelector<HTMLElement>(selector)!.focus(); return document.activeElement?.id || document.activeElement?.className },
  zoom: () => document.querySelector('.file-zoom-value')!.textContent,
  state: () => {
    const box = place().getBoundingClientRect()
    return {
      fullScreen: place().matches(':popover-open'),
      width: Math.round(box.width),
      height: Math.round(box.height),
      focusInside: place().contains(document.activeElement),
      focused: document.activeElement?.id || document.activeElement?.className || '',
      zoom: document.querySelector('.file-zoom-value')!.textContent,
      field: document.querySelector<HTMLInputElement>('#inside')!.value,
      window: { width: innerWidth, height: innerHeight },
      frameFocused: document.activeElement?.id === 'frame'
    }
  },
  /** The point of the picture in the middle of its view, as shares of its width and height. */
  middle: () => {
    const view = document.querySelector('.image-viewer-view')!.getBoundingClientRect()
    const box = document.querySelector('.image-viewer-view img')!.getBoundingClientRect()
    return { across: (view.left + view.width / 2 - box.left) / box.width, down: (view.top + view.height / 2 - box.top) / box.height }
  },
  pan: (left: number, top: number) => { const view = document.querySelector('.image-viewer-view')!; view.scrollLeft = left; view.scrollTop = top; view.dispatchEvent(new Event('scroll')) },
  centre: () => { const box = document.querySelector('.image-viewer-view')!.getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) } },
  errors: () => errors
}
