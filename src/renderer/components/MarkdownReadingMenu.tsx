import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Minus, Plus, TextFont } from '../lib/icons'
import { FloatingPortal, useFloatingPosition } from '../lib/floatingLayer'
import { useOutsideDismiss } from '../hooks/useOutsideDismiss'
import { onRadioGroupKeyDown, radioTabIndex } from '../lib/radioGroupKeys'
import {
  READING_MARGINS,
  READING_ZOOM_MAX,
  READING_ZOOM_MIN,
  stepReadingZoom,
  type ReadingMargin
} from './editors/markdownReading'

export interface MarkdownReadingMenuProps {
  zoom: number
  margin: ReadingMargin
  onZoomChange: (zoom: number) => void
  onMarginChange: (margin: ReadingMargin) => void
}

/** The file bar's reading options for a rendered Markdown file: text size and margins, in a small popover. */
export function MarkdownReadingMenu({ zoom, margin, onZoomChange, onMarginChange }: MarkdownReadingMenuProps) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const sizeLabelId = useId()
  const marginLabelId = useId()
  const style = useFloatingPosition({ open, anchorRef, contentRef: popoverRef, placement: 'below-end', gap: 4 })
  const close = useCallback(() => setOpen(false), [])
  const dismissRefs = useMemo(() => [anchorRef, popoverRef], [])
  useOutsideDismiss(open, dismissRefs, close)
  // While open, Escape closes only the popover, wherever focus is (its button, the popover, the preview): taken
  // first, on the way down, so the file bar never sees it and closes the file instead.
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      const focusInside = popoverRef.current?.contains(document.activeElement)
      close()
      if (focusInside) anchorRef.current?.focus()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, close])
  const percent = `${Math.round(zoom * 100)}%`

  return <>
    <button ref={anchorRef} type="button" className="files-icon-btn" aria-label="Reading options" title="Reading options"
      aria-haspopup="dialog" aria-expanded={open} aria-pressed={open} onClick={() => setOpen(!open)}>
      <TextFont size={14} strokeWidth={2} />
    </button>
    {open && <FloatingPortal>
      <div ref={popoverRef} className="files-reading-menu" role="dialog" aria-label="Reading options" style={style}>
        <div className="files-reading-row">
          <span id={sizeLabelId} className="files-reading-label">Text size</span>
          <div className="files-reading-stepper" role="group" aria-labelledby={sizeLabelId}>
            <button type="button" className="files-reading-btn" aria-label="Smaller text" title="Smaller text"
              disabled={zoom <= READING_ZOOM_MIN} onClick={() => onZoomChange(stepReadingZoom(zoom, -1))}>
              <Minus size={14} strokeWidth={2} />
            </button>
            <button type="button" className="files-reading-btn files-reading-value" aria-label={`${percent}, reset to 100%`}
              title="Reset to 100%" onClick={() => onZoomChange(1)}>
              {percent}
            </button>
            <button type="button" className="files-reading-btn" aria-label="Larger text" title="Larger text"
              disabled={zoom >= READING_ZOOM_MAX} onClick={() => onZoomChange(stepReadingZoom(zoom, 1))}>
              <Plus size={14} strokeWidth={2} />
            </button>
          </div>
        </div>
        <div className="files-reading-row">
          <span id={marginLabelId} className="files-reading-label">Margins</span>
          <div className="files-reading-seg" role="radiogroup" aria-labelledby={marginLabelId} onKeyDown={onRadioGroupKeyDown}>
            {READING_MARGINS.map((option, index) => {
              const on = option.value === margin
              return <button key={option.value} type="button" role="radio" aria-checked={on}
                tabIndex={radioTabIndex(on, index, true)} className={`files-reading-btn${on ? ' on' : ''}`}
                onClick={() => onMarginChange(option.value)}>
                {option.label}
              </button>
            })}
          </div>
        </div>
      </div>
    </FloatingPortal>}
  </>
}
