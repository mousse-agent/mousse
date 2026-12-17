import { lazy, Suspense, useEffect, useState } from 'react'
import type { LocalstagingPanelState } from '../../../shared/localstaging'
import { FlaskConical } from '../../lib/icons'
import { tally } from './localstagingModel'

// Loaded on the first open: the normal app never loads it.
const LocalstagingDialog = lazy(() => import('./LocalstagingPanel').then((module) => ({ default: module.LocalstagingDialog })))

/**
 * The rail item that opens the Localstaging checklist. Only Mousse localstaging, with the manifest of the build it
 * runs, has one: everywhere else main answers null and nothing is drawn.
 */
export function LocalstagingRailItem() {
  const [state, setState] = useState<LocalstagingPanelState | null>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let live = true
    window.mousse?.localstaging?.get()
      .then((next) => { if (live) setState(next) })
      .catch(() => undefined)
    return () => { live = false }
  }, [])
  if (!state) return null
  const { todo } = tally(state)
  return (
    <>
      <button type="button" className="navigation-rail-button" data-mousse="rail-item" data-mousse-item="localstaging"
        aria-label="Localstaging" aria-haspopup="dialog" title={todo ? `Localstaging · ${todo} not tried` : 'Localstaging'}
        onClick={() => setOpen(true)}>
        <FlaskConical size={18} strokeWidth={1.8} aria-hidden="true" />
      </button>
      {open && <Suspense fallback={null}><LocalstagingDialog state={state} onState={setState} onClose={() => setOpen(false)} /></Suspense>}
    </>
  )
}
