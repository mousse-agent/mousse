import { useState, type ReactNode } from 'react'
import { STORAGE_POLICY_MAX_DAYS, type StoragePolicy } from '../../../shared/storage'
import { GitBranch, Sparkles } from '../../lib/icons'
import { STORAGE_RULE_COPY, WORKTREE_GROUP_DESCRIPTION, WORKTREE_GROUP_TOOLTIP, ruleTooltip, type StorageRuleId } from '../../lib/storageCopy'
import { SettingsAdvanced, SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Select } from '../ui/Select'
import { ExtraTrimFoldersRow } from './ExtraTrimFoldersRow'

const PRESET_DAYS = [7, 30, 90]
const CACHE_GB = [2, 10, 25]
const SUBAGENT_DAYS = [1, 3, 7]
const REMOVE_DAYS = [7, 14, 30]
const LOW_DISK_GB = [5, 10, 20]
const CUSTOM = 'custom'

/** The one short line under a rule's title; the details are its tooltip. */
export function RuleLine({ rule, text }: { rule: StorageRuleId; text?: string }) {
  return <span title={ruleTooltip(rule)}>{text ?? STORAGE_RULE_COPY[rule].line}</span>
}

/** Days from a typed value, or undefined when it is not a whole number the daemon accepts. */
export function parseCustomDays(text: string): number | undefined {
  const trimmed = text.trim()
  if (!/^\d{1,5}$/.test(trimmed)) return undefined
  const days = Number(trimmed)
  return days >= 1 && days <= STORAGE_POLICY_MAX_DAYS ? days : undefined
}

export const CUSTOM_DAYS_BOUND = `Enter a whole number of days from 1 to ${STORAGE_POLICY_MAX_DAYS}.`

/**
 * A days choice: off, the presets (7, 30, 90 unless given) or a number of the person's own. A custom number is checked
 * here and only a valid one is sent, so the daemon never sees 0 or 4000 from this page.
 */
export function DaysSelect({ id, testId, value, offLabel, offValue, disabled, label, onChange, presets = PRESET_DAYS, allowCustom = true, initialCustom = false, initialDraft = '', unit = 'days', valueLabel }: {
  id: string
  testId: string
  /** Days, or null when the rule is off. */
  value: number | null | undefined
  offLabel: string
  offValue: string
  disabled?: boolean
  label: string
  onChange: (days: number | null) => void
  presets?: readonly number[]
  /** Offers "Custom…"; without it, only off and the presets (and a saved number that is neither). */
  allowCustom?: boolean
  initialCustom?: boolean
  initialDraft?: string
  /** What the number counts (`days` unless given), after the custom field and in the bound. */
  unit?: string
  /** How a number reads in the list; "After N days" unless given. */
  valueLabel?: (value: number) => string
}) {
  const [custom, setCustom] = useState(initialCustom)
  const [draft, setDraft] = useState(initialDraft)
  const [invalid, setInvalid] = useState(false)
  const selected = custom ? CUSTOM : value === undefined ? '' : value === null ? offValue : String(value)
  const extra = typeof value === 'number' && !presets.includes(value) ? value : undefined
  const dayLabel = valueLabel ?? ((days: number) => `After ${days} ${days === 1 ? 'day' : 'days'}`)
  const choose = (next: string) => {
    setInvalid(false)
    if (next === CUSTOM) { setCustom(true); setDraft(typeof value === 'number' ? String(value) : ''); return }
    setCustom(false)
    onChange(next === offValue ? null : Number(next))
  }
  // Back to the saved value: an empty field or Escape means nothing was chosen.
  const leave = () => { setInvalid(false); setCustom(false) }
  const commit = () => {
    const days = parseCustomDays(draft)
    if (days === undefined) { setInvalid(true); return }
    setInvalid(false)
    setCustom(false)
    if (days !== value) onChange(days)
  }
  return <>
    <Select variant="quiet"
      id={id}
      data-testid={testId}
      value={selected}
      disabled={disabled || value === undefined}
      placeholder="Loading…"
      onChange={choose}
      options={[
        { value: offValue, label: offLabel },
        ...presets.map((days) => ({ value: String(days), label: dayLabel(days) })),
        ...(extra !== undefined ? [{ value: String(extra), label: dayLabel(extra) }] : []),
        ...(allowCustom ? [{ value: CUSTOM, label: 'Custom…' }] : [])
      ]}
    />
    {custom && <span className="storage-custom-days">
      <input
        type="text"
        inputMode="numeric"
        className="settings-input narrow storage-days-input"
        data-testid={`${testId}-custom`}
        aria-label={`${label}: number of ${unit}`}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${id}-bound` : undefined}
        value={draft}
        disabled={disabled}
        autoFocus
        onChange={(event) => { setDraft(event.target.value); setInvalid(false) }}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commit() } else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); leave() } }}
        onBlur={() => { if (draft.trim() === '') leave(); else commit() }}
      />
      <span className="settings-muted">{unit}</span>
    </span>}
    {invalid && <span id={`${id}-bound`} className="storage-error" role="alert" data-testid={`${testId}-bound`}>{unit === 'days' ? CUSTOM_DAYS_BOUND : CUSTOM_DAYS_BOUND.replace('days', unit)}</span>}
  </>
}

export interface StoragePolicyRowsProps {
  policy: StoragePolicy | undefined
  busy: boolean
  onPolicy: (next: StoragePolicy) => void
  manage?: ReactNode
  /** The Worktree folder row, first in the Worktrees group. */
  worktreeFolder?: ReactNode
  /** The Spare worktrees group, right after the Worktrees group. */
  spares?: ReactNode
  /** The Branches group, last. */
  branches?: ReactNode
}

/** Common cleanup rules stay visible above worktree location and advanced options. */
export function StoragePolicyRows(props: StoragePolicyRowsProps) {
  const { policy, busy } = props
  const setWorktrees = (change: Partial<StoragePolicy['worktrees']>) => { if (policy) props.onPolicy({ ...policy, worktrees: { ...policy.worktrees, ...change } }) }
  return <>
    <SettingsGroup title="Automatic cleanup" icon={Sparkles} id="storage-cleanup" anchor="storage-cleanup" action={props.manage}>
      <SettingsRow
        data-testid="storage-trim"
        title={<span title={ruleTooltip('trim')}>Trim unused dependencies</span>}
        anchor="storage-trim"
        htmlFor="storage-trim-select"
        control={<DaysSelect
          id="storage-trim-select"
          testId="storage-trim-select"
          value={policy ? policy.worktrees.cacheGb : undefined}
          offLabel="Off"
          offValue="off"
          presets={CACHE_GB}
          unit="GB"
          valueLabel={(gb) => `Over ${gb} GB`}
          label={STORAGE_RULE_COPY.trim.title}
          disabled={busy}
          onChange={(gb) => setWorktrees({ cacheGb: gb })}
        />}
      />
      <SettingsRow
        data-testid="storage-remove"
        title={<span title={ruleTooltip('remove')}>Remove unused worktrees</span>}
        anchor="storage-remove"
        htmlFor="storage-remove-select"
        control={<DaysSelect
          id="storage-remove-select"
          testId="storage-remove-select"
          value={policy ? policy.worktrees.removeDays : undefined}
          offLabel="Off"
          offValue="off"
          presets={REMOVE_DAYS}
          label={STORAGE_RULE_COPY.remove.title}
          disabled={busy}
          onChange={(days) => setWorktrees({ removeDays: days })}
        />}
      />
      <SettingsRow
        data-testid="storage-low-disk"
        title={<span title={ruleTooltip('lowDisk')}>Trim when free space falls below</span>}
        anchor="storage-low-disk"
        htmlFor="storage-low-disk-select"
        control={<DaysSelect
          id="storage-low-disk-select"
          testId="storage-low-disk-select"
          value={policy ? policy.worktrees.lowDiskFreeGb : undefined}
          offLabel="Off"
          offValue="off"
          presets={LOW_DISK_GB}
          unit="GB"
          valueLabel={(gb) => `${gb} GB free`}
          label={STORAGE_RULE_COPY.lowDisk.title}
          disabled={busy}
          onChange={(gb) => setWorktrees({ lowDiskFreeGb: gb })}
        />}
      />
      <p className="settings-muted" title={WORKTREE_GROUP_TOOLTIP}>{WORKTREE_GROUP_DESCRIPTION}</p>
    </SettingsGroup>
    <SettingsGroup title="Worktrees" icon={GitBranch} id="storage-worktrees">
      {props.worktreeFolder}
      {props.spares}
    </SettingsGroup>
    <SettingsAdvanced>
      <SettingsRow
        data-testid="storage-subagents"
        title={STORAGE_RULE_COPY.subagents.title}
        anchor="storage-subagents"
        htmlFor="storage-subagents-select"
        description={<RuleLine rule="subagents" />}
        control={<DaysSelect
          id="storage-subagents-select"
          testId="storage-subagents-select"
          value={policy ? policy.worktrees.subagentDays : undefined}
          offLabel="Off"
          offValue="off"
          presets={SUBAGENT_DAYS}
          allowCustom={false}
          label={STORAGE_RULE_COPY.subagents.title}
          disabled={busy}
          onChange={(days) => setWorktrees({ subagentDays: days })}
        />}
      />
      <ExtraTrimFoldersRow disabled={busy} />
    </SettingsAdvanced>
    {props.branches}
  </>
}
