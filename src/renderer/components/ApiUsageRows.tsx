import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { ApiUsage } from '../../shared/providerAuth'
import { apiAmount, countedUse, readVirtualLimit, shareLeft, shortDay, writeVirtualLimit } from '../lib/apiUsage'
import { formatResetShort, resetTooltip, usageLevel } from '../lib/subscriptionUsage'
import { useAppStore } from '../stores/appStore'
import { UsageBar } from './UsageBar'
import { UsageSettingsPopover } from './UsageProxyControls'

/** Whose use the provider's own total counts, on hover: never Mousse's alone. */
const ALL_APPS = { Key: 'This key, in every app', Team: 'Your whole Vercel team', Account: 'Your whole ElevenLabs workspace' } as const

/** One amount in a card, in a limit window's row; a bar only against a limit. */
function AmountRow({ label, title, remaining, children }: { label: string; title?: string; remaining?: number; children: ReactNode }) {
  return <div className="usage-window" data-testid="usage-amount">
    <span className="usage-window-label">{label}</span>
    {remaining !== undefined && <div className="usage-window-bar"><UsageBar remaining={remaining} label={label} size="summary" /></div>}
    <span className={`usage-window-meta${remaining === undefined ? ' is-wide' : ''}`} title={title}>{children}</span>
  </div>
}

/** "$31.00 left", or "$2.00 over" past a limit ("owed" on a balance), in its level's colour when there is one. */
function Left({ left, remaining, unit }: { left: number; remaining: number | undefined; unit: ApiUsage['unit'] }) {
  return <span className={`usage-window-used${remaining === undefined ? '' : ' usage-level-text'}`} data-usage-level={remaining === undefined ? undefined : usageLevel(remaining)}>
    {apiAmount(Math.abs(left), unit)} <span className="settings-muted">{left >= 0 ? 'left' : remaining === undefined ? 'owed' : 'over'}</span>
  </span>
}

/** An API key's card body: its real limits and balance, what every app and what Mousse used, and the person's own limit. */
export function ApiUsageRows({ usage, limit, now }: { usage: ApiUsage; limit: number | undefined; now: number }) {
  const { unit, readings, counter, tracking, mousse } = usage
  const counted = countedUse(usage)
  return <div className="usage-windows">
    {readings.map(({ label, left, used, limit: cap, resetsAt, note }, i) => {
      const remaining = shareLeft(left, cap)
      const reset = formatResetShort(resetsAt, now)
      const of = cap === undefined ? undefined : used === undefined ? `Limit ${apiAmount(cap, unit)}` : `${apiAmount(used, unit)} of ${apiAmount(cap, unit)} used`
      return <AmountRow key={i} label={label} remaining={remaining} title={[of, resetTooltip(resetsAt, now)].filter(Boolean).join(' · ') || undefined}>
        {left !== undefined
          ? <Left left={left} remaining={remaining} unit={unit} />
          : <span className="settings-muted">{note ?? (used === undefined ? 'Unknown' : `${apiAmount(used, unit)} used`)}</span>}
        {reset && <span className="usage-window-reset settings-muted">· {reset}</span>}
      </AmountRow>
    })}
    {tracking && <AmountRow label="Used by all apps" title={counter ? `${ALL_APPS[counter.scope]}${counter.reset ? '' : ` · ${apiAmount(counter.used, unit)} in all`}` : 'Up to the last reading'}>
      <span className="usage-window-used">{tracking.partial && <span className="settings-muted">at least </span>}{apiAmount(tracking.used, unit)} <span className="settings-muted">since {shortDay(tracking.start)}</span></span>
    </AmountRow>}
    {mousse && <AmountRow label="Used by Mousse" title={[mousse.estimate && 'Chats at list price', mousse.unpriced && 'Some use had no price'].filter(Boolean).join(' · ') || undefined}>
      <span className="usage-window-used">
        {mousse.unpriced ? <span className="settings-muted">at least </span> : mousse.estimate && <span className="settings-muted">about </span>}
        {apiAmount(mousse.since, unit)} <span className="settings-muted">since {shortDay(tracking?.start ?? mousse.start)}</span>
      </span>
    </AmountRow>}
    {limit !== undefined && <AmountRow label="Virtual limit" remaining={counted && shareLeft(limit - counted.used, limit)}
      title={`${counted ? `${apiAmount(counted.used, unit)} of ${apiAmount(limit, unit)} used ${counted.what}` : `Limit ${apiAmount(limit, unit)}`} · Only in Mousse, it stops nothing`}>
      {counted ? <Left left={limit - counted.used} remaining={shareLeft(limit - counted.used, limit)} unit={unit} /> : <span className="settings-muted">Unknown</span>}
    </AmountRow>}
  </div>
}

/** A provider's virtual limit in this profile, and how to change it (false when it could not be saved). */
export function useVirtualLimit(providerId: string): [number | undefined, (limit: number | undefined) => boolean] {
  const profileId = useAppStore((state) => state.profileId)
  const [limit, setLimit] = useState(() => readVirtualLimit(profileId, providerId))
  useEffect(() => setLimit(readVirtualLimit(profileId, providerId)), [profileId, providerId])
  const save = useCallback((next: number | undefined) => {
    const saved = writeVirtualLimit(profileId, providerId, next)
    if (saved) setLimit(next)
    return saved
  }, [profileId, providerId])
  return [limit, save]
}

function VirtualLimitForm({ limit, unit, onSave, onDone, onCancel }: { limit: number | undefined; unit: ApiUsage['unit']; onSave: (limit: number) => boolean; onDone: () => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(limit?.toString() ?? '')
  const [failed, setFailed] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const errorId = useId()
  useEffect(() => inputRef.current?.focus(), [])
  const value = Number(draft)
  const valid = draft.trim() !== '' && Number.isFinite(value) && value > 0
  const save = () => {
    if (!valid) return
    if (onSave(value)) onDone()
    else setFailed(true)
  }
  const name = unit === 'USD' ? 'Limit in dollars' : 'Limit in credits'
  return <div className="usage-proxy-form usage-limit-form" data-testid="usage-virtual-limit-form">
    <input
      ref={inputRef}
      className="settings-input"
      type="number"
      min="0"
      step="any"
      placeholder={name}
      aria-label={name}
      aria-invalid={failed || undefined}
      aria-describedby={failed ? errorId : undefined}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') { event.preventDefault(); save() }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel() }
      }}
    />
    <button type="button" className="settings-btn" disabled={!valid} onClick={save}>Save</button>
    <button type="button" className="settings-btn" onClick={onCancel}>Cancel</button>
    {failed && <span id={errorId} className="usage-proxy-error settings-status-bad" role="alert">Couldn’t save the limit</span>}
  </div>
}

/** The gear beside an API key's title: its virtual limit can be set, changed or removed there. */
export function VirtualLimitButton({ label, unit, limit, onSave }: { label: string; unit: ApiUsage['unit']; limit: number | undefined; onSave: (limit: number | undefined) => boolean }) {
  const [editing, setEditing] = useState(false)
  return <UsageSettingsPopover label={`${label} usage settings`} title="Usage settings" editing={editing} onEditing={setEditing}>{(close) => <>
    <div className="usage-settings-row">
      <span>Virtual limit</span>
      {!editing && <span className="usage-settings-value">
        {limit !== undefined && <span className="settings-muted">{apiAmount(limit, unit)}</span>}
        <button type="button" className="usage-text-btn" onClick={() => setEditing(true)}>{limit === undefined ? 'Set' : 'Change'}</button>
        {limit !== undefined && <button type="button" className="usage-text-btn" onClick={() => onSave(undefined)}>Remove</button>}
      </span>}
    </div>
    {editing && <VirtualLimitForm limit={limit} unit={unit} onSave={onSave} onDone={close} onCancel={() => setEditing(false)} />}
    <p className="usage-settings-hint settings-muted">Only in Mousse. It stops nothing at the provider.</p>
  </>}</UsageSettingsPopover>
}
