import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { LlmModelOption, LlmProviderOption } from '../../shared/settings'
import { shortModelName } from '../../shared/modelNames'
import { listingServes } from '../../shared/providerInstances'
import type { ModelPickTarget } from './ModelFamilyMenu'
import { modelIdWithEffort, pickedSelection } from '../../shared/modelSelection'
import { findModelFamily, getModelSpeedOptions, parseModelVariant, reasoningLevelLabel, resolveModelVariant, resolveReasoning, speedLabel } from '../../shared/modelVariants'
import { Check, Workflow, Zap } from '../lib/icons'
import { FloatingPortal, usePinnedPopover } from '../lib/floatingLayer'
import { describePermissionMode } from '../../shared/permissionMode'
import { permissionModeIcon } from '../lib/permissionModeIcon'
import { PermissionModeSection, permissionChoice, type PermissionControl } from './ComposerPermissionPicker'
import '../styles/composer-run-controls.css'

type Selection = { providerId: string; modelId: string; models: LlmModelOption[] }

/** The id that runs `modelId` at `level`, keeping its context and speed. */
export function withReasoningLevel({ providerId, modelId, models }: Selection, level: string): string {
  const family = findModelFamily(providerId, models, modelId)
  const { model } = pickedSelection(modelId, models)
  const current = models.find((entry) => entry.id === model)
  const variant = current ? parseModelVariant(current) : undefined
  const resolved = family && resolveModelVariant(family, { context: variant?.context, speed: variant?.speed, effort: level })
  return level === 'off' || !resolved ? modelIdWithEffort({ model: pickedSelection(resolved?.id ?? modelId, models).model, effort: level }) : resolved.id
}

/**
 * The id clicking a model in the picker selects: the model at its default level, else Medium when it
 * offers Medium. The level the previous model ran at never carries over. A model with neither runs
 * with no level saved, at whatever its agent defaults to.
 */
export function atStartingLevel(target: Selection): string {
  const { levels, defaultLevel } = resolveReasoning(target.providerId, target.modelId, target.models)
  const level = defaultLevel ?? (levels.includes('medium') ? 'medium' : undefined)
  if (level) return withReasoningLevel(target, level)
  const baseId = pickedSelection(target.modelId, target.models).model
  return target.models.some((model) => model.id === baseId) ? baseId : target.modelId
}

/** The selected model's reasoning levels, speeds and how to pick each. */
function useRunOptions({ providerId, modelId, models }: Selection, onSelect: (providerId: string, modelId: string) => void) {
  const reasoning = resolveReasoning(providerId, modelId, models)
  const speeds = getModelSpeedOptions(providerId, modelId, models)
  const effort = reasoning.current
  const pickEffort = (value: string) => onSelect(providerId, withReasoningLevel({ providerId, modelId, models }, value))
  const pickSpeed = (targetModelId: string) =>
    onSelect(providerId, effort === 'off' ? modelIdWithEffort({ model: pickedSelection(targetModelId, models).model, effort }) : targetModelId)
  return { reasoning, speeds, effort, pickEffort, pickSpeed }
}

/** A one-line row of choices (speeds): one stop for Up and Down, Left and Right inside. */
const ROW = '.composer-run-menu-segments'

/**
 * Arrow keys across the run settings: Up and Down move between rows (a one-line row is one stop,
 * entered on its chosen item), Left and Right between the items in the row, Home and End to the ends.
 * Left from a row's first item, and Up or Down past the ends, are left to the caller (the model
 * picker moves to the list or its footer).
 * Enter and Space pick the focused item (they are buttons).
 */
export function moveFocus(event: ReactKeyboardEvent<HTMLElement>) {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
  if (!items.length) return
  const active = document.activeElement as HTMLElement | null
  const index = active ? items.indexOf(active) : -1
  const row = active?.closest(ROW)
  const focus = (item: HTMLElement | undefined) => { if (item) { event.preventDefault(); item.focus() } }
  // A stop in a one-line row lands on its chosen item.
  const stop = (item: HTMLElement | undefined) => {
    const target = item?.closest(ROW)
    return target ? target.querySelector<HTMLElement>('[aria-checked="true"]') ?? item : item
  }
  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowRight': {
      if (!row) return
      const inRow = [...row.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
      const at = inRow.indexOf(active!)
      if (event.key === 'ArrowLeft' && at === 0) return
      if (event.key === 'ArrowRight' && at === inRow.length - 1) { event.preventDefault(); return }
      focus(inRow[at + (event.key === 'ArrowRight' ? 1 : -1)])
      return
    }
    case 'ArrowDown':
    case 'ArrowUp': {
      const step = event.key === 'ArrowDown' ? 1 : -1
      let next = index
      do next += step
      while (row && next >= 0 && next < items.length && items[next]!.closest(ROW) === row)
      if (next < 0 || next >= items.length) return
      focus(stop(items[next]))
      return
    }
    case 'Home': focus(stop(items[0])); return
    case 'End': focus(stop(items[items.length - 1])); return
  }
}

/** Puts focus on the chosen item of the run settings in `container` (the first item without one). */
export function focusRunSettings(container: HTMLElement | null | undefined, focusVisible?: boolean): boolean {
  const item = container?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]') ?? container?.querySelector<HTMLElement>('[role="menuitemradio"]')
  // `focusVisible` (Chromium) keeps the focus fill off when a pointer opened the menu.
  item?.focus({ preventScroll: true, ...(focusVisible === undefined ? {} : { focusVisible }) } as FocusOptions)
  return Boolean(item)
}

/** Says a level the model does not offer runs at its default instead. */
function levelNote(unsupported: string, model: LlmModelOption | undefined, reasoning: { defaultLevel?: string }, effort: string | undefined): string {
  return `${reasoningLevelLabel(unsupported)} isn't offered for ${model ? parseModelVariant(model).familyLabel : 'this model'}; using ${reasoning.defaultLevel === effort ? 'its default' : reasoningLevelLabel(effort ?? '')}.`
}

/** The level as the composer shows it after the model name ("High"). */
export function runLevelText(selection: Selection): string {
  const reasoning = resolveReasoning(selection.providerId, selection.modelId, selection.models)
  const speeds = getModelSpeedOptions(selection.providerId, selection.modelId, selection.models)
  const effort = reasoning.levels.length > 0 || speeds ? reasoning.current : undefined
  return effort ? reasoningLevelLabel(effort) : ''
}

/** The chosen speed when it is faster than standard ("Fast", "Ultrafast"); the composer shows it as a lightning icon. */
export function runFasterSpeed(selection: Selection): string {
  const speeds = getModelSpeedOptions(selection.providerId, selection.modelId, selection.models)
  return speeds && speeds.current !== 'standard' && speeds.current !== 'slow' ? speedLabel(speeds.current) : ''
}

/** The selected model, whose run settings the picker shows. */
export interface RunSettingsTarget extends Selection {
  instanceId?: string
  /** The model is the thread's: its settings show as they are. */
  selected: boolean
}

const ULTRACODE_LEVEL = 'ultracode'

/** Reasoning levels shown in the column (Ultracode lives in the footer as its own toggle). */
function columnLevels(levels: readonly string[]): string[] {
  return levels.filter((level) => level !== ULTRACODE_LEVEL)
}

function supportsUltracode(target: Selection): boolean {
  return resolveReasoning(target.providerId, target.modelId, target.models).levels.includes(ULTRACODE_LEVEL)
}

/** Whether a target's model has reasoning levels for the column. */
export function hasReasoningLevels(target: RunSettingsTarget): boolean {
  return columnLevels(resolveReasoning(target.providerId, target.modelId, target.models).levels).length > 0
}

/** The reasoning column's header. The model it is for is the checked row, so it is not named again. */
function ReasoningHead() {
  return <div className="model-picker-run-head">
    <span className="model-picker-run-title">Reasoning</span>
  </div>
}

/**
 * The model picker's reasoning column: a header naming the model, then its levels, the chosen one
 * checked and the default labelled. Picking a level picks that model too. With no model highlighted
 * (a search with no results) only the header shows. The column scrolls on its own inside the picker.
 */
export function ReasoningColumn({ target, label, onSelect, onClose }: {
  target?: RunSettingsTarget
  /** The model's name as the column header shows it. */
  label?: string
  onSelect: (providerId: string, modelId: string, instanceId?: string) => void
  onClose: () => void
}) {
  if (!target) return <div className="model-picker-run-settings" role="group" aria-label="Reasoning"><ReasoningHead /></div>
  return <ReasoningLevels target={target} label={label ?? ''} onSelect={onSelect} onClose={onClose} />
}

function ReasoningLevels({ target, label, onSelect, onClose }: {
  target: RunSettingsTarget
  label: string
  onSelect: (providerId: string, modelId: string, instanceId?: string) => void
  onClose: () => void
}) {
  const pick = (providerId: string, modelId: string) => onSelect(providerId, modelId, target.instanceId)
  const { reasoning, effort, pickEffort } = useRunOptions(target, pick)
  const baseId = pickedSelection(target.modelId, target.models).model
  const model = target.models.find((entry) => entry.id === target.modelId || entry.id === baseId)
  // Picking the level the thread runs at by default saves it as chosen, so it carries to the next model.
  const chosen = pickedSelection(target.modelId, target.models).effort
  const unsupported = reasoning.unsupported
  const levels = columnLevels(reasoning.levels)
  return <div className="model-picker-run-settings" role="menu" aria-label={`Reasoning for ${label}`} onKeyDown={moveFocus}>
    <ReasoningHead />
    {levels.length === 0 ? <div className="model-picker-run-empty">None for this model</div> : null}
    {levels.map((value) => <button key={value} type="button" role="menuitemradio" aria-checked={effort === value} title={reasoning.descriptions[value]} className={`composer-mode-menu-item model-picker-level${effort === value ? ' selected' : ''}`} onClick={() => { onClose(); if (!target.selected || value !== chosen) pickEffort(value) }}>
      <span>{reasoningLevelLabel(value)}</span>
      {value === reasoning.defaultLevel ? <span className="composer-mode-menu-item-meta">Default</span> : null}
      <span className="model-picker-level-check" aria-hidden="true">{effort === value ? <Check size={14} /> : null}</span>
    </button>)}
    {unsupported && levels.length > 0 ? <div className="composer-run-menu-note" role="note" aria-live="polite">{levelNote(unsupported, model, reasoning, effort)}</div> : null}
  </div>
}

/**
 * The picker footer's speed toggle for the highlighted model: one small pill of segments (Standard,
 * Fast, and any faster tier the model lists). Arrow keys move between segments; Enter or a click picks.
 * Nothing when the model has one speed.
 */
export function SpeedToggle({ target, onSelect, onClose }: {
  target: RunSettingsTarget
  onSelect: (providerId: string, modelId: string, instanceId?: string) => void
  onClose: () => void
}) {
  const { speeds, pickSpeed } = useRunOptions(target, (providerId, modelId) => onSelect(providerId, modelId, target.instanceId))
  if (!speeds) return null
  const move = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')]
    const index = items.indexOf(document.activeElement as HTMLElement)
    const next = items[index + (event.key === 'ArrowRight' ? 1 : -1)]
    event.preventDefault()
    if (next) {
      next.focus()
      return
    }
    if (event.key === 'ArrowRight') {
      event.currentTarget.parentElement?.querySelector<HTMLElement>('.model-picker-ultracode')?.focus()
    }
  }
  return <div className="model-picker-speed" role="radiogroup" aria-label="Speed" onKeyDown={move}>
    {speeds.options.map((option) => {
      const on = option.speed === speeds.current
      const faster = option.speed !== 'standard' && option.speed !== 'slow'
      return <button key={option.speed} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} className={`model-picker-speed-option${on ? ' selected' : ''}`} onClick={() => {
        if (target.selected && on) return
        onClose()
        pickSpeed(option.modelId)
      }}>
        {faster ? <Zap size={13} aria-hidden="true" /> : null}
        <span>{speedLabel(option.speed)}</span>
      </button>
    })}
  </div>
}

/**
 * The picker footer's Ultracode toggle: runs the model with multi-agent workflows when on, and
 * returns to the model's default level (keeping speed) when turned off.
 */
export function UltracodeToggle({ target, onSelect, onClose }: {
  target: RunSettingsTarget
  onSelect: (providerId: string, modelId: string, instanceId?: string) => void
  onClose: () => void
}) {
  const pick = (providerId: string, modelId: string) => onSelect(providerId, modelId, target.instanceId)
  const { reasoning, effort, pickEffort } = useRunOptions(target, pick)
  if (!reasoning.levels.includes(ULTRACODE_LEVEL)) return null
  const on = effort === ULTRACODE_LEVEL
  const toggle = () => {
    onClose()
    if (!on) {
      pickEffort(ULTRACODE_LEVEL)
      return
    }
    const others = columnLevels(reasoning.levels)
    const fallback = (reasoning.defaultLevel && reasoning.defaultLevel !== ULTRACODE_LEVEL ? reasoning.defaultLevel : undefined)
      ?? (others.includes('medium') ? 'medium' : others[0])
    if (fallback) {
      pickEffort(fallback)
      return
    }
    pick(target.providerId, pickedSelection(target.modelId, target.models).model)
  }
  return <button
    type="button"
    aria-pressed={on}
    title={reasoning.descriptions[ULTRACODE_LEVEL] ?? reasoningLevelLabel(ULTRACODE_LEVEL)}
    className={`model-picker-ultracode${on ? ' selected' : ''}`}
    onClick={toggle}
    onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft') return
      const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('.model-picker-speed [role="radio"]')
      const last = radios?.[radios.length - 1]
      if (!last) return
      event.preventDefault()
      last.focus()
    }}
  >
    <Workflow size={14} aria-hidden="true" />
    <span>{reasoningLevelLabel(ULTRACODE_LEVEL)}</span>
  </button>
}

/** Room for every mode; less only where the window has less above the chip. */
const PERMISSION_MENU_MAX_HEIGHT = 480

/**
 * The composer's permission chip: the thread's mode as an icon, left of the model button. One click
 * opens the modes just above the chip, one row each with its name and what it does. Only Full access
 * is tinted (amber). The menu keeps focus inside; Escape closes it back to the chip.
 */
export function PermissionChip({ control, disabled = false, pending, nextTurn }: { control: PermissionControl; disabled?: boolean; pending?: string; nextTurn: boolean }) {
  const [menuOpen, setOpen] = useState(false)
  const open = menuOpen && !disabled
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const openedByKeyboard = useRef(false)
  const choice = permissionChoice(control)
  const Icon = permissionModeIcon(choice.shown)
  const name = describePermissionMode(choice.shown)
  // Why the mode runs or is capped differently: the agent cannot enforce it, or a limit sits below.
  const limit = choice.reason ?? Object.values(choice.blocked)[0]
  // Pinned just above the chip, left edges lined up, as the model picker sits above its button.
  const style = usePinnedPopover({ open, anchorRef: buttonRef, contentRef: menuRef, maxHeight: PERMISSION_MENU_MAX_HEIGHT })
  const close = () => { setOpen(false); buttonRef.current?.focus() }
  // The layer stays hidden until it is placed, and a hidden row cannot take focus.
  const shown = open && style.visibility !== 'hidden'
  useEffect(() => {
    if (shown) focusRunSettings(menuRef.current, openedByKeyboard.current)
  }, [shown])
  useEffect(() => {
    if (!open) return
    const dismiss = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !buttonRef.current?.contains(event.target as Node)) setOpen(false)
    }
    // Escape closes wherever focus is (it can still be on the chip after a click).
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('mousedown', dismiss)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('mousedown', dismiss); document.removeEventListener('keydown', escape) }
  }, [open])
  const keys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key === 'Tab') {
      const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
      const at = items.indexOf(document.activeElement as HTMLElement)
      event.preventDefault()
      items[(at + (event.shiftKey ? -1 : 1) + items.length) % items.length]?.focus()
      return
    }
    moveFocus(event)
  }
  const label = limit ? `Permissions: ${name}. ${limit}` : `Permissions: ${name}`
  const hint = pending ?? (disabled ? 'Sending the first message.' : nextTurn ? 'Changes apply from the next turn.' : undefined)
  return <>
    <button
      ref={buttonRef}
      type="button"
      className={`composer-icon-btn composer-permission-chip${open ? ' open' : ''}`}
      aria-busy={pending ? true : undefined}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={label}
      aria-description={hint}
      title={hint ? `${label} · ${hint}` : label}
      disabled={disabled}
      onClick={(event) => {
        // A click from Enter or Space has no pointer detail.
        openedByKeyboard.current = event.detail === 0
        setOpen(!open)
      }}
    >
      <Icon size={15} aria-hidden="true" />
    </button>
    {open ? <FloatingPortal><div ref={menuRef} style={style} className="composer-mode-menu composer-mode-menu-floating composer-run-menu composer-permission-menu" role="menu" aria-label="Permissions" onKeyDown={keys}>
      <PermissionModeSection control={control} choice={choice} onPicked={close} />
    </div></FloatingPortal> : null}
  </>
}

/**
 * The model picker's run settings (`ModelFamilyMenu`'s `runSettings`), so one menu chooses the model, its
 * reasoning level and its speed: the selected model's levels beside the list and its speeds under it.
 * Clicking another model selects it at its starting level (`atStartingLevel`) and leaves the picker open for its
 * level; a level or speed always applies to the selected model and closes the picker, as does a click on a model
 * with neither. `footerEnd` sits at the right of the footer (the composer's permission mode).
 */
export function modelPickerRunSettings({ providers, onSelect, onClose, footerEnd }: {
  providers: readonly LlmProviderOption[]
  onSelect: (providerId: string, modelId: string, instanceId?: string) => void
  onClose: () => void
  footerEnd?: ReactNode
}) {
  const listingOf = (target: ModelPickTarget) => providers.find((entry) => listingServes(entry, { instanceId: target.instanceId, llmProvider: target.providerId }))
  const resolveTarget = (target: ModelPickTarget): RunSettingsTarget => {
    const pick = { providerId: target.providerId, modelId: target.modelId, models: listingOf(target)?.models ?? [] }
    return { ...pick, modelId: target.selected ? pick.modelId : atStartingLevel(pick), instanceId: target.instanceId, selected: target.selected }
  }
  return {
    pick: (target: ModelPickTarget) => resolveTarget(target).modelId,
    picked: (target: ModelPickTarget) => {
      const resolved = resolveTarget(target)
      if (!hasReasoningLevels(resolved) && !getModelSpeedOptions(resolved.providerId, resolved.modelId, resolved.models) && !supportsUltracode(resolved)) onClose()
    },
    // Beside the list: the selected model's reasoning levels, whenever any model the picker lists has
    // levels, so the column stays in place while you search or switch providers.
    render: (target: ModelPickTarget | undefined, all: ModelPickTarget[]) => {
      if (!all.some((entry) => hasReasoningLevels(resolveTarget(entry)))) return null
      return <ReasoningColumn key={target ? `${target.instanceId ?? target.providerId}:${target.label}` : 'none'} target={target && resolveTarget(target)} label={target && shortModelName(target.label)} onSelect={onSelect} onClose={onClose} />
    },
    // Room for the longest level list, so the picker keeps its size whichever model is selected.
    rows: (all: ModelPickTarget[]) => Math.max(1, ...all.map((entry) => {
      const resolved = resolveTarget(entry)
      return columnLevels(resolveReasoning(resolved.providerId, resolved.modelId, resolved.models).levels).length
    })),
    // Under the picker: the selected model's speed and Ultracode toggles on the left, `footerEnd` on
    // the right. With none of them (a model with no Fast mode, no Ultracode and no permission chip)
    // there is no bar, so it leaves no empty row.
    footer: (target: ModelPickTarget | undefined) => {
      const speedsOf = (entry: ModelPickTarget) => {
        const resolved = resolveTarget(entry)
        return getModelSpeedOptions(resolved.providerId, resolved.modelId, resolved.models)
      }
      const resolved = target ? resolveTarget(target) : undefined
      const speeds = target ? speedsOf(target) : undefined
      const ultracode = resolved ? supportsUltracode(resolved) : false
      if (!footerEnd && !speeds && !ultracode) return null
      return <>
        <div className="model-picker-footer-start">
          {resolved && speeds ? <SpeedToggle key={`${resolved.instanceId ?? resolved.providerId}:${resolved.modelId}`} target={resolved} onSelect={onSelect} onClose={onClose} /> : null}
          {resolved && ultracode ? <UltracodeToggle key={`ultracode:${resolved.instanceId ?? resolved.providerId}:${resolved.modelId}`} target={resolved} onSelect={onSelect} onClose={onClose} /> : null}
        </div>
        {footerEnd}
      </>
    }
  }
}
