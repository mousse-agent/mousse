import { useEffect, useRef, type ReactNode } from 'react'
import { registerNavigationGuard } from '../../services/navigationGuards'
import { ChevronRight } from '../../lib/icons'
import { COLLAPSE_DETAILS_CLASS } from '../ui/Collapse'

export function useIntegrationBoundary(...identity: unknown[]) {
  const state = useRef({ identity, epoch: 0, mounted: true })
  if (identity.length !== state.current.identity.length || identity.some((item, index) => item !== state.current.identity[index])) {
    state.current.identity = identity
    state.current.epoch += 1
  }
  useEffect(() => {
    state.current.mounted = true
    return () => { state.current.mounted = false; state.current.epoch += 1 }
  }, [])
  return {
    capture: () => state.current.epoch,
    current: (epoch: number) => state.current.mounted && state.current.epoch === epoch
  }
}

export function useIntegrationDirtyGuard(dirty: boolean, message: string): () => boolean {
  const latest = useRef({ dirty, message })
  latest.current = { dirty, message }
  useEffect(() => registerNavigationGuard(() => !latest.current.dirty || window.confirm(latest.current.message), 'integrations'), [])
  useEffect(() => {
    if (!dirty) return
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty])
  return () => !latest.current.dirty || window.confirm(latest.current.message)
}

export function IntegrationField({ label, children }: { label: string; children: ReactNode }) {
  return <label className="integration-field"><span>{label}</span>{children}</label>
}

/** The app's disclosure: a chevron and a quiet label, no native triangle. Pass `open`/`onOpenChange` to control it. */
export function IntegrationDisclosure({ label, open, onOpenChange, children }: { label: string; open?: boolean; onOpenChange?: (open: boolean) => void; children: ReactNode }) {
  return <details className={`integration-disclosure ${COLLAPSE_DETAILS_CLASS}`} open={open} onToggle={onOpenChange ? (event) => onOpenChange(event.currentTarget.open) : undefined}>
    <summary><ChevronRight size={14} aria-hidden="true" className="integration-disclosure-chevron" />{label}</summary>
    <div className="integration-disclosure-body">{children}</div>
  </details>
}
