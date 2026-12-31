import { modelIdWithEffort, pickedSelection, type ModelPick } from '../../../shared/modelSelection'
import { useEffect, useRef, useState } from 'react'
import type { LlmProviderOption } from '../../../shared/settings'
import { ChevronDown, ChevronsUpDown } from '../../lib/icons'
import { ProviderIcon } from '../../lib/providerIcons'
import { providerInstanceBadges } from '../../lib/providerSnapshots'
import { listingKey, listingServes } from '../../../shared/providerInstances'
import { modelPickerRunSettings, runFasterSpeed, runLevelText } from '../ComposerEffortPicker'
import { getGroupedModelButtonParts, ModelFamilyMenu, type UnavailableModelProvider } from '../ModelFamilyMenu'
import '../../styles/settingsModelPicker.css'

/**
 * One settings control for a model choice: the composer's model menu, with the highlighted model's
 * reasoning levels beside the list and its speeds under it, so model, level and speed are one choice.
 * A choice lands as the provider, the model with its reasoning level apart, and the instance serving it
 * when the listing names one.
 */
export function SettingsModelPicker({
  providers,
  unavailableProviders,
  providerId,
  instanceId,
  modelId,
  effort,
  onSelect,
  placeholder = 'Select model',
  ariaLabel = 'Model',
  id,
  title,
  entry,
  disabled,
  clear,
  offeredBy,
  onOpenChange,
  emptyState,
  selectEffort = true,
  quiet = false
}: {
  providers: LlmProviderOption[]
  unavailableProviders?: readonly UnavailableModelProvider[]
  providerId: string
  /** The selection's instance; tells apart two accounts of one provider. */
  instanceId?: string
  /** The model as listed; its reasoning level is `effort` (absent = the model's default). */
  modelId: string
  effort?: string
  onSelect: (providerId: string, pick: ModelPick, instanceId?: string) => void
  /** Shown when nothing is selected, e.g. "Automatic". */
  placeholder?: string
  ariaLabel?: string
  id?: string
  /** The button's tooltip; absent, its label. */
  title?: string
  /**
   * The entry the choice runs on, shown muted after the model as the menu shows it under a model ("Opus 5.5 · Team
   * Claude"): for a caller with two entries of one provider. The whole label is cut with an ellipsis, never wrapped.
   */
  entry?: string
  disabled?: boolean
  /**
   * A choice of no model, at the right of the menu's footer ("None" for a bot's Images row, "First line only" for
   * thread titles): shown highlighted while it is the choice (`active`, default: while nothing is selected), and closes
   * the menu when picked. With no provider listing a model, the menu opens for it only while it is not the choice already.
   */
  clear?: { label: string; title?: string; active?: boolean; onClear(): void }
  /** The other computer whose offer `providers` is (`ModelFamilyMenu`'s `offeredBy`): nothing of this computer's filters it. */
  offeredBy?: string
  /** When false, picking a model closes the menu immediately with no reasoning column (e.g. Thread titles). */
  selectEffort?: boolean
  /** A picker that reads its choices on opening stays usable before the first read. */
  onOpenChange?: (open: boolean) => void
  emptyState?: React.ReactNode
  /**
   * A value at the right of its row instead of a box: the model, its level muted after it, and an up-down arrow. The entry
   * is left to the logo and the tooltip.
   */
  quiet?: boolean
}) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open || disabled) return
    onOpenChange?.(true)
    return () => onOpenChange?.(false)
  }, [open, disabled, onOpenChange])
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const selected = Boolean(instanceId && modelId)
  const clearActive = clear?.active ?? !selected
  // The menus offer each level of a model as an id of its own.
  const pickerId = selectEffort ? modelIdWithEffort({ model: modelId, effort }) : modelId
  const listing = providers.find((provider) => listingServes(provider, { instanceId, llmProvider: providerId }))
  const badge = listing ? providerInstanceBadges(providers).get(listingKey(listing)) : undefined
  const selection = { providerId, modelId: pickerId, models: listing?.models ?? [] }
  // The level and a faster speed follow the model's name ("Opus 5.5 · High · Fast"); the name drops its "(fast)".
  const faster = selected ? runFasterSpeed(selection) : ''
  const named = selected ? getGroupedModelButtonParts(providerId, { model: modelId, effort }, providers, false, instanceId) : [placeholder]
  const parts = faster ? [named[0]!.replace(/\s*\((?:ultra)?fast\)$/i, ''), ...named.slice(1)] : named
  const level = [selected && selectEffort ? runLevelText(selection) : '', faster].filter(Boolean).join(' · ')
  const label = [...parts, level].filter(Boolean).join(' · ')
  const where = selected && entry ? entry : ''

  useEffect(() => {
    if (!open) return
    const dismiss = (event: MouseEvent) => {
      const target = event.target as Node
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('mousedown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  const close = () => {
    setOpen(false)
    buttonRef.current?.focus()
  }
  const choose = (nextProviderId: string, nextModelId: string, nextInstanceId?: string) => {
    const listed = providers.find((entry) => entry.instanceId === nextInstanceId)
    onSelect(nextProviderId, pickedSelection(nextModelId, listed?.models ?? []), nextInstanceId)
    if (!selectEffort) close()
  }

  const footerEnd = clear ? (
    <button type="button" className={`model-picker-clear${clearActive ? ' selected' : ''}`} title={clear.title} aria-pressed={clearActive}
      onClick={() => { close(); clear.onClear() }}>{clear.label}</button>
  ) : undefined
  const runSettings = selectEffort
    ? modelPickerRunSettings({
        providers,
        onSelect: choose,
        onClose: close,
        ...(footerEnd ? { footerEnd } : {})
      })
    : {
        pick: (target: { modelId: string; instanceId?: string }) => pickedSelection(target.modelId, providers.find((entry) => entry.instanceId === target.instanceId)?.models ?? []).model,
        picked: () => close(),
        render: () => null,
        ...(footerEnd ? {
          footer: () => <>
            <div className="model-picker-footer-start" />
            {footerEnd}
          </>
        } : {})
      }

  return (
    <div className={`settings-model-picker${quiet ? ' quiet' : ''}`}>
      <button
        ref={buttonRef}
        id={id}
        type="button"
        className={`settings-model-btn${open ? ' open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${ariaLabel}: ${label}${where ? ` on ${where}` : ''}`}
        title={title ?? (where ? `${label} on ${where}` : label)}
        disabled={disabled || (!onOpenChange && providers.length === 0 && !unavailableProviders?.length && (!clear || clearActive))}
        onClick={() => setOpen((current) => !current)}
      >
        {selected && <ProviderIcon providerId={providerId || listing?.id || instanceId || ''} size={14} badge={badge} />}
        {/* With an entry, model and entry each shrink and cut with an ellipsis, so a narrow control still shows both. */}
        <span className={`settings-model-btn-label${where || quiet ? ' with-entry' : ''}${selected ? '' : ' empty'}`}>
          {quiet ? <><span className="settings-model-btn-model">{parts.join(' · ')}</span>{level ? <span className="settings-model-btn-level">{level}</span> : null}</>
            : where ? <><span className="settings-model-btn-model">{label}</span><span className="settings-model-btn-entry">· {where}</span></> : label}
        </span>
        {quiet ? <ChevronsUpDown size={13} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
      </button>
      {open && !disabled && (
        <ModelFamilyMenu
          providers={providers}
          emptyState={emptyState}
          unavailableProviders={unavailableProviders}
          selectedProviderId={providerId}
          selectedInstanceId={instanceId}
          selectedModelId={pickerId}
          anchorRef={buttonRef}
          contentRef={menuRef}
          {...(offeredBy ? { offeredBy } : {})}
          runSettings={runSettings}
          onSelect={choose}
        />
      )}
    </div>
  )
}
