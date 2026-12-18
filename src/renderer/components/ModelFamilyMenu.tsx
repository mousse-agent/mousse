import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject
} from 'react'
import { Check, ChevronRight, Star } from '../lib/icons'
import { SettingsSearch } from './settings/SettingsSearch'
import type { LlmProviderOption } from '../../shared/settings'
import {
  getCurrentEffort,
  getEffortsForModel,
  groupProviderModels,
  parseThinkingSuffixFromModelId,
  resolveModelVariant,
  type ModelFamily
} from '../../shared/modelVariants'
import { findListedModel, modelLabelParts } from '../../shared/modelChoice'
import { shortModelName } from '../../shared/modelNames'
import { resolveModelChoice } from '../lib/modelChoice'
import { ProviderIcon, providerIconKey, providerMakerId } from '../lib/providerIcons'
import { instanceBadges, useProviderSnapshotsStore } from '../lib/providerSnapshots'
import { refreshLocalModels } from '../lib/localModels'
import { listingKey, listingServes } from '../../shared/providerInstances'
import { useAppStore } from '../stores/appStore'
import { useCommandBindings, useCommandOverlay, useCommands } from '../commands/commandRegistry'
import { FloatingPortal, usePinnedPopover } from '../lib/floatingLayer'
import { favoriteKey, useModelFavorites, type ModelFavoriteKey, type ModelFavorites } from '../lib/modelFavorites'
import type { StatusDescription } from '../../shared/harness/status'
import { formatBinding, type CommandId } from '../../shared/commands'

/** A listed model, as the run settings beside the list see it. */
export interface ModelPickTarget {
  providerId: string
  instanceId?: string
  /** The id the menu picks for the model: the selection's own id for the selected model. */
  modelId: string
  /** The model's name ("Opus 5.5"). */
  label: string
  selected: boolean
}

/** The tallest the picker gets; the model list scrolls inside it. */
const PICKER_MAX_HEIGHT = 400

/** The commands behind Ctrl/Cmd+1-5, in list order. */
const MODEL_PICK_COMMANDS: readonly CommandId[] = ['model.pick1', 'model.pick2', 'model.pick3', 'model.pick4', 'model.pick5']

export interface UnavailableModelProvider {
  instanceId: string
  label: string
  reason: string
}

interface ModelFamilyMenuProps {
  /** `status` (from the instance snapshot) is shown on the rows of a provider that is not ready. */
  providers: Array<LlmProviderOption & { status?: StatusDescription }>
  unavailableProviders?: readonly UnavailableModelProvider[]
  selectedProviderId: string
  /** The selected instance, when the selection names one; listings of one provider are told apart by it. */
  selectedInstanceId?: string
  selectedModelId: string
  /** `instanceId` is the chosen listing's instance, for a selection that names it. */
  onSelect: (providerId: string, modelId: string, instanceId?: string) => void
  onMenuScroll?: (event: React.UIEvent<HTMLElement>) => void
  emptyState?: React.ReactNode
  /** Anchor for fixed/portal positioning (avoids overflow clipping). */
  anchorRef?: RefObject<HTMLElement | null>
  /** Optional ref to the floating shell (outside-click handling). */
  contentRef?: RefObject<HTMLDivElement | null>
  /** The picker is fading out after closing: it takes no input and gives up the keyboard. */
  closing?: boolean
  /**
   * Run settings for the selected model (the composer's). The picker is then one fixed box: nothing
   * inside it (search, rail, the footer's menus) changes its size. `render` draws the column beside the
   * list for the selected model (none when the list does not have it), or returns null when none of `all`
   * (every model the picker lists) has any; `footer` draws the bar under the whole picker, and stays
   * (empty for the selected model) while any of `all` has something to show in it; `pick` turns the id
   * the menu would select for a model into the one it selects. `rows` is how many rows the column keeps
   * room for (the most any of `all` needs); the column's own content never sizes it. Hovering or arrowing
   * to another model never changes what the column and footer show: a level or speed there is always the
   * selected model's. With run settings a model click leaves the picker open for its level; `picked` runs
   * after it (it closes the picker when the model has nothing left to choose).
   */
  runSettings?: {
    pick: (target: ModelPickTarget) => string
    picked?: (target: ModelPickTarget) => void
    render: (target: ModelPickTarget | undefined, all: ModelPickTarget[]) => ReactNode
    rows?: (all: ModelPickTarget[]) => number
    footer?: (target: ModelPickTarget | undefined, all: ModelPickTarget[]) => ReactNode
  }
  /**
   * The other computer whose offer `providers` is, as it lists it (a bot of that computer's models): its own hidden
   * models already left out there. This computer's entries, hidden models and favorites have nothing to do with it,
   * even an entry of the same id, so none of them filters or marks it, there are no stars, and nothing is saved here.
   */
  offeredBy?: string
}

/** An offer of another computer: nothing of this computer's hides or stars its models. */
const OFFERED_ELSEWHERE: ModelFavorites = { isFavorite: () => false, toggle: () => undefined, hiddenOf: () => undefined }

interface FlatModelEntry {
  providerId: string
  instanceId?: string
  /** The listing this entry belongs to (`listingKey`): its instance, else its provider. */
  listing: string
  /** The instance's name ("Claude Code 2"), with the model's maker for a multi-brand API. */
  providerLabel: string
  /** The source a routing provider sends this model to (`openai` in `openai/o3`), shown after its name. */
  upstream?: string
  /** The instance's name alone. */
  providerName: string
  /** The model's maker ("DeepSeek") where it is worth naming: a multi-brand API, and not the provider itself. */
  makerLabel?: string
  /** Initials telling apart instances that share a logo (`instanceBadges`). */
  badge?: string
  /** Position of the provider, then of the family in the saved model order. */
  providerRank: number
  familyRank: number
  /** Shown under the model while the provider needs a step (e.g. "Not signed in"). */
  providerStatus?: string
  family: ModelFamily
  brandId: string
  brandLabel: string
  /** The provider lists models from several makers (a multi-brand API). */
  multiBrand: boolean
  key: ModelFavoriteKey
  /** Every model of the family is an older one (`LlmModelOption.older`), folded behind "Show more". */
  older: boolean
  /** The model a single request sends in its place (`TitleModelListing.runsAs`), for the row's tooltip. */
  runsAs?: string
}

function getInitialVariantOptions(
  family: ModelFamily,
  selectedModelId: string,
  preferredEffort?: string
): { context?: string; effort?: string; speed?: string } {
  const { baseId, effort: effortFromId } = parseThinkingSuffixFromModelId(selectedModelId)
  const selected =
    family.variants.find((variant) => variant.id === selectedModelId) ??
    family.variants.find((variant) => variant.id === baseId)

  // With no level chosen the model runs at its own default, so none is saved for it.
  const effortCandidate = effortFromId ?? preferredEffort
  const effort =
    (effortCandidate && family.efforts.includes(effortCandidate) ? effortCandidate : undefined) ??
    selected?.effort

  // Another model starts at its standard speed; Fast is chosen, never picked by alphabetical order.
  const speed = family.speeds.includes('standard') ? 'standard' : family.speeds[0]
  if (!selected) {
    return {
      context: family.contexts[0],
      effort,
      speed
    }
  }

  return {
    context: selected.context ?? family.contexts[0],
    effort,
    speed: selected.speed ?? speed
  }
}

function VariantPanel({
  family,
  selectedModelId,
  preferredEffort,
  onSelect
}: {
  family: ModelFamily
  selectedModelId: string
  preferredEffort?: string
  onSelect: (modelId: string) => void
}) {
  const { context, effort, speed } = getInitialVariantOptions(
    family,
    selectedModelId,
    preferredEffort
  )

  const applyOption = (patch: { context?: string; effort?: string; speed?: string }) => {
    const resolved = resolveModelVariant(family, {
      context: patch.context ?? context,
      effort: patch.effort ?? effort,
      speed: patch.speed ?? speed
    })
    if (resolved) onSelect(resolved.id)
  }

  return (
    <div className="model-family-variant-panel" onMouseDown={(event) => event.stopPropagation()}>
      {family.contexts.length > 0 && (
        <div className="model-family-variant-section">
          <div className="model-family-variant-heading">Context</div>
          <div className="model-family-variant-options">
            {family.contexts.map((option) => (
              <button
                key={option}
                type="button"
                className={`model-family-variant-chip${context === option ? ' selected' : ''}`}
                onClick={() => applyOption({ context: option })}
              >
                {option}
              </button>
            ))}
          </div>
        </div>
      )}

    </div>
  )
}

function isFamilySelected(family: ModelFamily, selectedModelId: string): boolean {
  const { baseId } = parseThinkingSuffixFromModelId(selectedModelId)
  return (
    family.variants.some((variant) => variant.id === selectedModelId) ||
    family.variants.some((variant) => variant.id === baseId)
  )
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable
}

export function ModelFamilyMenu(props: ModelFamilyMenuProps) {
  const profileId = useAppStore((state) => state.profileId)
  return <ProfileModelFamilyMenu key={profileId} {...props} />
}

function ProfileModelFamilyMenu({
  providers,
  unavailableProviders,
  selectedProviderId,
  selectedInstanceId,
  selectedModelId,
  onSelect,
  onMenuScroll,
  emptyState,
  anchorRef,
  contentRef,
  closing = false,
  runSettings,
  offeredBy
}: ModelFamilyMenuProps) {
  // The menu mounts when it opens: local servers' lists are read again then (each at most every few seconds).
  // Another computer's offer is read there: this computer's local servers have nothing to do with it.
  useEffect(() => { if (!offeredBy) refreshLocalModels(useProviderSnapshotsStore.getState().scopes.device?.snapshots) }, [offeredBy])
  const localFavorites = useModelFavorites()
  const favorites = offeredBy ? OFFERED_ELSEWHERE : localFavorites
  const { hiddenOf } = favorites
  const groupedProviders = useMemo(
    () => {
      // The daemon only returns configured providers, but keep this boundary
      // defensive: duplicate catalog rows must not become duplicate rail tabs.
      // An empty catalog is not an enabled provider for this picker.
      const uniqueProviders = new Map<string, ModelFamilyMenuProps['providers'][number]>()
      for (const listed of providers) {
        // Models hidden in Settings > Providers never reach a picker.
        const hidden = hiddenOf(listed.instanceId)
        const provider = hidden?.size ? { ...listed, models: listed.models.filter((model) => !hidden.has(model.id)) } : listed
        if (provider.models.length === 0) continue
        // Two accounts of one provider are two listings, told apart by their instance.
        const key = listingKey(provider)
        const existing = uniqueProviders.get(key)
        if (!existing) {
          uniqueProviders.set(key, provider)
          continue
        }
        const models = new Map(existing.models.map((model) => [model.id, model]))
        for (const model of provider.models) models.set(model.id, model)
        uniqueProviders.set(key, { ...existing, models: [...models.values()] })
      }
      const listed = [...uniqueProviders.values()]
      const badges = instanceBadges(listed.map((provider) => ({ key: listingKey(provider), iconKey: providerIconKey(provider.id), label: provider.label })))
      return listed.map((provider) => {
        const grouped = groupProviderModels(provider.id, provider.label, provider.models)
        // Families follow the saved model order (Settings > Providers), not a newest-first guess.
        const modelRank = new Map(provider.models.map((model, index) => [model.id, index]))
        const rankOf = (family: ModelFamily) =>
          Math.min(
            ...family.variants.map(
              (variant) => modelRank.get(variant.id) ?? modelRank.get(parseThinkingSuffixFromModelId(variant.id).baseId) ?? Number.MAX_SAFE_INTEGER
            )
          )
        return {
          ...grouped,
          familyRanks: new Map(grouped.families.map((family) => [family.familyId, rankOf(family)])),
          multiBrand: new Set(grouped.families.map((family) => family.brandId)).size > 1,
          instanceId: provider.instanceId,
          listing: listingKey(provider),
          badge: badges.get(listingKey(provider)),
          olderIds: new Set(provider.models.filter((model) => model.older).map((model) => model.id)),
          runsAs: new Map(provider.models.flatMap((model) => (model.title?.runsAs ? [[model.id, model.title.runsAs] as const] : []))),
          status: provider.status && provider.status.tone !== 'ready' ? provider.status.headline : undefined
        }
      })
    },
    [providers, hiddenOf]
  )

  const allEntries = useMemo((): FlatModelEntry[] => {
    const entries: FlatModelEntry[] = []
    groupedProviders.forEach((provider, providerRank) => {
      for (const family of provider.families) {
        const maker = provider.multiBrand ? makerLabelOf(provider.providerId, provider.label, family) : undefined
        entries.push({
          providerId: provider.providerId,
          instanceId: provider.instanceId,
          listing: provider.listing,
          providerLabel: maker ? `${provider.label} · ${maker}` : provider.label,
          providerName: provider.label,
          makerLabel: maker,
          badge: provider.badge,
          providerRank,
          familyRank: provider.familyRanks.get(family.familyId) ?? Number.MAX_SAFE_INTEGER,
          providerStatus: provider.status,
          ...(() => {
            const upstream = upstreamOf(family.variants.map((variant) => variant.id))
            return upstream ? { upstream } : {}
          })(),
          family,
          brandId: family.brandId,
          brandLabel: family.brandLabel,
          multiBrand: Boolean(provider.multiBrand),
          key: favoriteKey(provider.instanceId ?? provider.providerId, family.familyId),
          older: family.variants.every((variant) => provider.olderIds.has(variant.id) || provider.olderIds.has(parseThinkingSuffixFromModelId(variant.id).baseId)),
          ...(() => {
            const runsAs = family.variants.map((variant) => provider.runsAs.get(variant.id)).find(Boolean)
            return runsAs ? { runsAs } : {}
          })()
        })
      }
    })
    return entries
  }, [groupedProviders])

  const { isFavorite: isProviderFavorite } = favorites
  const isEntryFavorite = useCallback(
    (entry: FlatModelEntry) => isProviderFavorite({ id: entry.providerId, instanceId: entry.instanceId }, entry.family),
    [isProviderFavorite]
  )

  const railItems = useMemo(() => {
    // The rail is a provider filter, never a model-brand/family filter. The
    // catalog above has already removed empty and duplicate provider entries.
    return groupedProviders.map((provider) => ({ key: provider.listing, iconId: provider.providerId, label: provider.label, badge: provider.badge }))
  }, [groupedProviders])

  const [searchQuery, setSearchQuery] = useState('')
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  // The provider chosen on the rail; until one is, the selected model's provider (else the first).
  const [railChoice, setRailChoice] = useState<string | null>(null)
  // Counts switches of the rail, so a new list fades in (not on open, nor while typing).
  const [listSwitches, setListSwitches] = useState(0)
  const [highlightIndex, setHighlightIndex] = useState(0)
  const [activeFamily, setActiveFamily] = useState<{
    entry: FlatModelEntry
    family: ModelFamily
  } | null>(null)
  const [panelTop, setPanelTop] = useState(0)
  const [panelSide, setPanelSide] = useState<'right' | 'left'>('right')

  const localShellRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const scrollHighlightRef = useRef(true)
  // Mounted only while the picker is open, so it owns the keyboard for as long as it exists.
  useCommandOverlay('model-picker', !closing)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const variantPanelRef = useRef<HTMLElement>(null)
  const activeRowRef = useRef<HTMLElement | null>(null)
  const hideTimerRef = useRef<number | null>(null)
  const runRef = useRef<HTMLDivElement>(null)
  const idPrefix = useId()
  const listId = `${idPrefix}-models`
  const portaled = Boolean(anchorRef)

  const preferredEffort = parseThinkingSuffixFromModelId(selectedModelId).effort

  const setShellNode = useCallback(
    (node: HTMLDivElement | null) => {
      localShellRef.current = node
      if (contentRef) {
        ;(contentRef as React.MutableRefObject<HTMLDivElement | null>).current = node
      }
    },
    [contentRef]
  )

  // Providers whose older models are shown; folded until opened, or until the selected model is one.
  const [openOlder, setOpenOlder] = useState<ReadonlySet<string>>(() => new Set())

  // Pinned by its bottom edge just above the anchor (the model button): switching providers, Show more
  // and search change its height upward and never move it.
  const floatingStyle = usePinnedPopover({
    open: portaled,
    anchorRef: anchorRef ?? localShellRef,
    contentRef: localShellRef,
    maxHeight: PICKER_MAX_HEIGHT
  })

  const isEntrySelected = useCallback(
    (entry: FlatModelEntry) =>
      listingServes({ id: entry.providerId, instanceId: entry.instanceId }, { instanceId: selectedInstanceId, llmProvider: selectedProviderId }) &&
      isFamilySelected(entry.family, selectedModelId),
    [selectedInstanceId, selectedProviderId, selectedModelId]
  )

  // One provider's models at a time: the one picked on the rail, else the selected model's. Favorites
  // (on the rail) lists every provider's starred models instead; a search looks through all of them.
  const searching = searchQuery.trim() !== ''
  const selectedListing = allEntries.find((entry) => isEntrySelected(entry))?.listing
  const railListing =
    railItems.length <= 1
      ? null
      : (railItems.find((item) => item.key === railChoice) ?? railItems.find((item) => item.key === selectedListing) ?? railItems[0]!).key
  const railFilter = favoritesOnly || searching ? null : railListing
  // With no rail the star sits beside the search and narrows it.
  const favoritesShown = favoritesOnly && (!searching || railItems.length <= 1)
  const listView = searching ? 'search' : favoritesShown ? 'favorites' : railListing ?? 'all'
  const chooseRail = (next: { favorites: boolean; listing?: string }) => {
    setFavoritesOnly(next.favorites)
    if (next.listing) setRailChoice(next.listing)
    setSearchQuery('')
    setListSwitches((count) => count + 1)
  }

  // The selected model's section opens once its row is known, whenever that is (models that arrive
  // after the menu opened, another selection); closing it by hand again sticks until the next one.
  const selectedOlderListing = allEntries.find((entry) => entry.older && isEntrySelected(entry))?.listing
  useLayoutEffect(() => {
    setOpenOlder((current) => withOpenListing(current, selectedOlderListing))
  }, [selectedOlderListing])

  const sortedEntries = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()

    const list = allEntries.filter((entry) => {
      if (favoritesShown && !isEntryFavorite(entry)) return false
      if (railFilter) {
        if (entry.listing !== railFilter) return false
      }
      if (!query) return true
      const haystack = [
        entry.family.familyLabel,
        entry.brandLabel,
        entry.providerLabel,
        ...entry.family.variants.map((variant) => variant.id),
        ...entry.family.variants.map((variant) => variant.label)
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(query)
    })

    // As in Settings > Providers: favorites first, then providers in their order, then each
    // provider's models in the saved order.
    return sortPickerEntries(list, isEntryFavorite)
  }, [allEntries, isEntryFavorite, favoritesShown, railFilter, searchQuery])

  const listItems = useMemo(
    () => foldOlderEntries(sortedEntries, { searching: searchQuery.trim() !== '', open: openOlder, isFavorite: isEntryFavorite }),
    [sortedEntries, searchQuery, openOlder, isEntryFavorite]
  )
  // The rows shown, in order: keyboard moves and Ctrl/Cmd+1-5 count only these.
  const filteredEntries = useMemo(() => listItems.flatMap((item) => (item.kind === 'model' ? [item.entry] : [])), [listItems])
  const toggleOlder = (listing: string) =>
    setOpenOlder((current) => {
      const next = new Set(current)
      if (!next.delete(listing)) next.add(listing)
      return next
    })

  useLayoutEffect(() => {
    const selectedIndex = filteredEntries.findIndex((entry) => isEntrySelected(entry))
    scrollHighlightRef.current = true
    setHighlightIndex(Math.max(0, selectedIndex))
  }, [filteredEntries, isEntrySelected])

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [])

  const syncPanelPosition = useCallback(() => {
    const shell = localShellRef.current
    const row = activeRowRef.current
    const panel = variantPanelRef.current
    const menu = menuRef.current

    if (!shell || !row || !activeFamily) {
      setPanelTop(0)
      return
    }

    const shellRect = shell.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    const menuHeight = menu?.offsetHeight ?? shell.offsetHeight
    const panelHeight = panel?.offsetHeight ?? 0
    const panelWidth = panel?.offsetWidth ?? 220

    let top = rowRect.top - shellRect.top
    if (panelHeight > 0) {
      top = Math.max(0, Math.min(top, menuHeight - panelHeight))
    }

    const spaceRight = window.innerWidth - shellRect.right - 8
    setPanelSide(spaceRight >= panelWidth ? 'right' : 'left')
    setPanelTop(top)
  }, [activeFamily])

  useLayoutEffect(() => {
    syncPanelPosition()
    const frame = window.requestAnimationFrame(syncPanelPosition)
    return () => window.cancelAnimationFrame(frame)
  }, [activeFamily, syncPanelPosition])

  const clearHideTimer = () => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }

  const scheduleHide = () => {
    clearHideTimer()
    hideTimerRef.current = window.setTimeout(() => setActiveFamily(null), 180)
  }

  useEffect(() => () => clearHideTimer(), [])

  const targetOf = useCallback(
    (entry: FlatModelEntry): ModelPickTarget | undefined => {
      const selected = isEntrySelected(entry)
      const modelId = selected && runSettings
        ? selectedModelId
        : resolveModelVariant(entry.family, getInitialVariantOptions(entry.family, selectedModelId, preferredEffort))?.id
      return modelId ? { providerId: entry.providerId, instanceId: entry.instanceId, modelId, label: entry.family.familyLabel, selected } : undefined
    },
    [isEntrySelected, preferredEffort, runSettings, selectedModelId]
  )

  const selectEntry = useCallback(
    (entry: FlatModelEntry) => {
      const target = targetOf(entry)
      if (!target) return
      onSelect(entry.providerId, runSettings ? runSettings.pick(target) : target.modelId, entry.instanceId)
      runSettings?.picked?.(target)
    },
    [onSelect, runSettings, targetOf]
  )

  const allTargets = useMemo(
    () => (runSettings ? allEntries.map(targetOf).filter((target): target is ModelPickTarget => Boolean(target)) : []),
    [allEntries, runSettings, targetOf]
  )
  const highlightedEntry = filteredEntries[highlightIndex]
  const selectedEntry = runSettings ? allEntries.find((entry) => isEntrySelected(entry)) : undefined
  const selectedTarget = selectedEntry ? targetOf(selectedEntry) : undefined
  const runColumn = runSettings ? runSettings.render(selectedTarget, allTargets) : null
  const runRows = runSettings?.rows ? runSettings.rows(allTargets) : 0
  const runFooter = runSettings?.footer ? runSettings.footer(selectedTarget, allTargets) : null
  const footerRef = useRef<HTMLDivElement>(null)

  /** Moves focus from the list into the run settings, on their chosen item. */
  const enterRunSettings = (event: React.KeyboardEvent | KeyboardEvent) => {
    const column = runRef.current?.querySelector<HTMLElement>('[role="menu"]')
    const item = column?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]') ?? column?.querySelector<HTMLElement>('[role="menuitemradio"]')
    if (!item) return
    event.preventDefault()
    item.focus({ preventScroll: true })
  }

  const handleToggleFavorite = (entry: FlatModelEntry, event: React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    favorites.toggle({ id: entry.providerId, instanceId: entry.instanceId }, entry.family)
  }

  const bindings = useCommandBindings()
  const platform = useAppStore((state) => state.appInfo?.platform) ?? ''

  // Ctrl/Cmd+1-5 pick the nth listed model. The registry runs them while this picker is the topmost
  // overlay; a slot with no model is disabled, so the key goes on to the focused element.
  useCommands(
    MODEL_PICK_COMMANDS.map((id, index) => ({
      id,
      run: () => {
        const entry = filteredEntries[index]
        if (entry) selectEntry(entry)
      },
      enabled: () => Boolean(filteredEntries[index])
    }))
  )

  useEffect(() => {
    if (closing) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') return

      // Focused controls own their keyboard activation, including effort chips,
      // favorites, provider filters, and model rows.
      if (
        (event.target instanceof HTMLElement && event.target.closest('button')) ||
        (isEditableTarget(event.target) && event.target !== searchInputRef.current)
      ) {
        return
      }

      if (event.key === 'Tab' && !event.shiftKey && event.target === searchInputRef.current) {
        // The rows follow the search by Up and Down, so Tab goes on to the reasoning column.
        enterRunSettings(event)
        return
      }
      if (event.key === 'ArrowRight') {
        // From the end of the search text, Right moves into the selected model's run settings.
        const input = searchInputRef.current
        if (input && event.target === input && (input.selectionStart ?? 0) >= input.value.length) enterRunSettings(event)
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        scrollHighlightRef.current = true
        setHighlightIndex((index) =>
          filteredEntries.length === 0 ? 0 : Math.min(index + 1, filteredEntries.length - 1)
        )
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        scrollHighlightRef.current = true
        setHighlightIndex((index) => Math.max(index - 1, 0))
        return
      }
      if (event.key === 'Enter') {
        const entry = filteredEntries[highlightIndex]
        if (entry) {
          event.preventDefault()
          selectEntry(entry)
        }
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [closing, filteredEntries, highlightIndex, selectEntry])

  useLayoutEffect(() => {
    if (!scrollHighlightRef.current) return
    scrollHighlightRef.current = false
    const menu = menuRef.current
    const row = menu?.querySelector<HTMLElement>(`[data-model-index="${highlightIndex}"]`)
    if (!menu || !row) return
    const menuRect = menu.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    if (rowRect.top < menuRect.top || rowRect.bottom > menuRect.bottom) {
      menu.scrollTop += rowRect.top - menuRect.top - (menu.clientHeight - rowRect.height) / 2
    }
  }, [highlightIndex, filteredEntries])

  const handleMenuScroll = (event: React.UIEvent<HTMLElement>) => {
    onMenuScroll?.(event)
    syncPanelPosition()
  }

  const empty = providers.length === 0 && !unavailableProviders?.length
  if (empty && !runFooter) {
    return <>{emptyState}</>
  }
  // No models but a footer action (a settings picker's "First line only"): the footer alone, in the same anchored shell,
  // so it sits at the picker and an outside click closes it.
  if (empty) {
    const emptyShell = (
      <div
        className={`composer-model-picker-shell model-picker-shell${portaled ? ' composer-model-picker-shell-floating' : ''}${closing ? ' is-closing' : ''}`}
        aria-hidden={closing || undefined}
        ref={setShellNode}
        style={portaled ? floatingStyle : undefined}
      >
        <div className="model-picker-panel has-footer">
          {emptyState ? <div className="model-picker-empty">{emptyState}</div> : null}
          <div ref={footerRef} className="model-picker-footer">{runFooter}</div>
        </div>
      </div>
    )
    return portaled ? <FloatingPortal>{emptyShell}</FloatingPortal> : emptyShell
  }
  const unavailableQuery = searchQuery.trim().toLowerCase()
  const matchingUnavailable = (favoritesShown || railFilter !== null) && !searching
    ? []
    : (unavailableProviders ?? []).filter(({ label }) => label.toLowerCase().includes(unavailableQuery))

  // Rows filtered to one provider drop the provider line, which would only repeat the selected rail item.
  const oneProvider =
    (railFilter !== null || railItems.length <= 1) &&
    filteredEntries.length > 0 &&
    filteredEntries.every((entry) => entry.listing === filteredEntries[0]!.listing)

  const renderEntry = (entry: FlatModelEntry, index: number) => {
    const selected = isEntrySelected(entry)
    const isFavorite = isEntryFavorite(entry)
    const binding = index < MODEL_PICK_COMMANDS.length ? bindings[MODEL_PICK_COMMANDS[index]] : null
    const shortcut = binding ? formatBinding(binding, platform) : null
    const isHighlighted = index === highlightIndex
    const subtitle = modelRowSubtitle(entry, oneProvider)
    const isActive =
      activeFamily?.entry.listing === entry.listing &&
      activeFamily.family.familyId === entry.family.familyId

    const openVariantPanel = (element: HTMLElement) => {
      if (!(entry.family.contexts.length > 1)) {
        clearHideTimer()
        activeRowRef.current = null
        setActiveFamily(null)
        return
      }
      clearHideTimer()
      activeRowRef.current = element
      setActiveFamily({ entry, family: entry.family })
    }

    return (
      <div
        key={entry.key}
        data-model-index={index}
        className={`model-picker-row compact${isActive ? ' active' : ''}${
          isHighlighted ? ' highlighted' : ''
        }${selected ? ' selected' : ''}`}
        onMouseEnter={(event) => {
          setHighlightIndex(index)
          openVariantPanel(event.currentTarget)
        }}
        onMouseLeave={scheduleHide}
      >
        <button
          type="button"
          role="option"
          id={`${idPrefix}-model-${index}`}
          aria-selected={selected}
          className="model-picker-row-main"
          title={[entry.family.familyLabel, entry.providerLabel, entry.providerStatus, entry.runsAs ? `Runs as ${entry.runsAs}` : undefined].filter(Boolean).join(' · ')}
          onFocus={(event) => {
            setHighlightIndex(index)
            openVariantPanel(event.currentTarget.parentElement!)
          }}
          onClick={() => selectEntry(entry)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') enterRunSettings(event)
          }}
        >
          {/* Every row carries its provider's logo, at the size of the name's line so rows stay one line high. */}
          <span className="model-picker-row-icon">
            <ProviderIcon providerId={entry.providerId} size={14} />
            {entry.badge ? <span className="model-picker-instance-badge" aria-hidden="true">{entry.badge}</span> : null}
          </span>
          <span className="model-picker-row-text">
            {/* Beside its own maker's logo (Claude Code's), the brand is not repeated ("Opus 5.5"); elsewhere it is named in full. */}
            <span className="model-picker-row-title-line">
              <span className="model-picker-row-title">
                {providerMakerId(entry.providerId) === entry.brandId ? shortModelName(entry.family.familyLabel) : entry.family.familyLabel}
              </span>
              <span className="model-picker-row-check" aria-hidden="true">{selected ? <Check size={14} /> : null}</span>
            </span>
            {entry.upstream ? <span className="model-picker-row-upstream">{entry.upstream}</span> : null}
            {!subtitle && !entry.providerStatus ? null : (
              <span className="model-picker-row-subtitle">
                {subtitle ? <span className="model-picker-row-provider">{subtitle}</span> : null}
                {entry.providerStatus ? <span className="model-picker-row-status">{entry.providerStatus}</span> : null}
              </span>
            )}
          </span>
          {(entry.family.contexts.length > 1) ? (
            <ChevronRight size={12} className="model-picker-row-chevron" />
          ) : null}
        </button>
        {offeredBy ? null : <button
          type="button"
          className={`model-picker-star${isFavorite ? ' active' : ''}`}
          aria-label={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
          title={isFavorite ? 'Unfavorite' : 'Favorite'}
          onClick={(event) => handleToggleFavorite(entry, event)}
        >
          <Star size={14} strokeWidth={2} fill={isFavorite ? 'currentColor' : 'none'} />
        </button>}
        {shortcut ? (
          <span
            className="model-picker-shortcut"
            aria-hidden="true"
            onClick={() => selectEntry(entry)}
          >
            {shortcut}
          </span>
        ) : null}
      </div>
    )
  }

  /** Shows favorites only: at the top of the rail, or beside the search when there is no rail. */
  const favoritesToggle = (className: string) => (
    <button
      type="button"
      className={`${className}${favoritesShown ? ' selected active' : ''}`}
      aria-pressed={favoritesShown}
      aria-label={favoritesShown ? 'Show all models' : 'Show favorites only'}
      title={favoritesShown ? 'Show all models' : 'Favorites'}
      onClick={() => (railItems.length > 1 ? chooseRail({ favorites: !favoritesShown }) : setFavoritesOnly(!favoritesShown))}
    >
      <Star size={railItems.length > 1 ? 16 : 14} strokeWidth={2} fill={favoritesShown ? 'currentColor' : 'none'} />
    </button>
  )

  const shell = (
    <div
      className={`composer-model-picker-shell model-picker-shell${
        portaled ? ' composer-model-picker-shell-floating' : ''
      }${closing ? ' is-closing' : ''}`}
      aria-hidden={closing || undefined}
      ref={setShellNode}
      style={portaled ? floatingStyle : undefined}
    >
      <div className={`model-picker-panel${runSettings ? ' is-fixed' : ''}${railItems.length > 1 ? ' has-rail' : ''}${runColumn ? ' has-run-settings' : ''}${runFooter ? ' has-footer' : ''}`}>
        <div className="model-picker-main">
          {railItems.length > 1 ? (
            <div className="model-picker-rail" data-tooltip-placement="outside-left">
              {offeredBy ? null : <>
                {favoritesToggle('model-picker-rail-item')}
                <div className="model-picker-rail-sep" aria-hidden="true" />
              </>}
              <div className="model-picker-rail-tabs" role="tablist" aria-label="Filter by provider">
                {railItems.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    role="tab"
                    aria-selected={railFilter === item.key}
                    className={`model-picker-rail-item${railFilter === item.key ? ' selected' : ''}`}
                    title={item.label}
                    aria-label={item.label}
                    onClick={() => {
                      if (railFilter !== item.key) chooseRail({ favorites: false, listing: item.key })
                    }}
                  >
                    <ProviderIcon providerId={item.iconId} size={16} />
                    {item.badge ? <span className="model-picker-instance-badge" aria-hidden="true">{item.badge}</span> : null}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="model-picker-center">
            <div className="model-picker-search">
              {railItems.length > 1 || offeredBy ? null : favoritesToggle('model-picker-favorites-toggle')}
              <SettingsSearch
                className="model-picker-search-field"
                inputRef={searchInputRef}
                placeholder="Search models"
                ariaLabel="Search models"
                value={searchQuery}
                onChange={setSearchQuery}
                inputAria={{
                  role: 'combobox',
                  'aria-expanded': true,
                  'aria-controls': listId,
                  'aria-autocomplete': 'list',
                  'aria-activedescendant': highlightedEntry ? `${idPrefix}-model-${highlightIndex}` : undefined
                }}
              />
            </div>

            <div
              key={listView}
              ref={menuRef}
              id={listId}
              className={`composer-model-menu model-picker-list scrollbar-ultra-thin${listSwitches > 0 && !searching ? ' is-switched' : ''}`}
              role="listbox"
              aria-label="Select model"
              onScroll={handleMenuScroll}
            >
              {filteredEntries.length === 0 && matchingUnavailable.length === 0 ? (
                <div className="model-picker-empty">
                  {favoritesShown && !searching ? 'No favorites yet' : 'No matches'}
                </div>
              ) : (
                listItems.map((item) =>
                  item.kind === 'model' ? (
                    renderEntry(item.entry, filteredEntries.indexOf(item.entry))
                  ) : (
                    <button
                      key={`more:${item.listing}`}
                      type="button"
                      className="model-picker-more"
                      aria-expanded={item.open}
                      onClick={() => toggleOlder(item.listing)}
                    >
                      {item.open ? 'Show less' : 'Show more'}
                      {item.open ? null : <span className="model-picker-more-count">{item.count}</span>}
                    </button>
                  )
                )
              )}
              {matchingUnavailable.map(({ instanceId, label, reason }) => (
                <div key={instanceId} className="model-picker-row" role="option" aria-disabled="true" title={reason}>
                  <div className="model-picker-row-main">
                    <div className="model-picker-row-text">
                      <span className="model-picker-row-title">{label}</span>
                      <span className="model-picker-row-subtitle">{reason}</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {runColumn ? (
            <div
              ref={runRef}
              className="model-picker-run scrollbar-ultra-thin"
              style={{ '--model-picker-run-rows': runRows } as React.CSSProperties}
              onKeyDown={(event) => {
                if (event.defaultPrevented) return
                // Left goes back to the list; Down past the last level goes on to the footer.
                if (event.key === 'ArrowLeft') {
                  event.preventDefault()
                  searchInputRef.current?.focus()
                } else if (event.key === 'ArrowDown') {
                  const next = footerRef.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"], button')
                  if (next) {
                    event.preventDefault()
                    next.focus()
                  }
                }
              }}
            >
              {runColumn}
            </div>
          ) : null}
        </div>

        {runFooter ? (
          <div
            ref={footerRef}
            className="model-picker-footer"
            onKeyDown={(event) => {
              // Up from the footer goes back to the levels (inside the permission menu it moves between modes).
              if (event.key === 'ArrowUp' && !event.defaultPrevented && !(event.target as HTMLElement).closest('[role="menu"]')) enterRunSettings(event)
            }}
          >
            {runFooter}
          </div>
        ) : null}
      </div>

      {(activeFamily && activeFamily.family.contexts.length > 1) && (
        <aside
          ref={variantPanelRef}
          className={`composer-model-variant-panel composer-model-variant-panel-${panelSide}`}
          style={{ top: panelTop }}
          onMouseEnter={clearHideTimer}
          onMouseLeave={scheduleHide}
        >
          <VariantPanel
            family={activeFamily.family}
            selectedModelId={selectedModelId}
            preferredEffort={preferredEffort}
            onSelect={(modelId) => onSelect(activeFamily.entry.providerId, modelId, activeFamily.entry.instanceId)}
          />
        </aside>
      )}
    </div>
  )

  if (portaled) {
    return <FloatingPortal>{shell}</FloatingPortal>
  }

  return shell
}

/** Brand ids that are the provider's own, so naming them would only repeat the provider. */
function sameMaker(providerId: string, providerLabel: string, family: Pick<ModelFamily, 'brandId' | 'brandLabel'>): boolean {
  return (
    providerMakerId(family.brandId) === providerMakerId(providerId) ||
    family.brandLabel.trim().toLowerCase() === providerLabel.trim().toLowerCase()
  )
}

/**
 * The maker to name under a model of a multi-brand API: its display name ("DeepSeek"), never a raw
 * id ("vercel-ai-gateway", which is all the catalog knows for an unrecognised model), and not the
 * provider itself.
 */
export function makerLabelOf(
  providerId: string,
  providerLabel: string,
  family: Pick<ModelFamily, 'brandId' | 'brandLabel'>
): string | undefined {
  if (family.brandLabel === family.brandId || family.brandId === 'other') return undefined
  return sameMaker(providerId, providerLabel, family) ? undefined : family.brandLabel
}

/**
 * The line under a model's name. In a list of one provider the provider is already the selected rail
 * item, so only the maker is named; across providers the provider stays so the same model from two of
 * them can be told apart.
 */
export function modelRowSubtitle(entry: { providerName: string; makerLabel?: string }, oneProvider: boolean): string | undefined {
  if (oneProvider) return entry.makerLabel
  return [entry.providerName, entry.makerLabel].filter(Boolean).join(' · ')
}

/**
 * The upstream source a routing provider (OpenCode, Pi, an ACP agent, a gateway) sends a model to: the
 * `source/` prefix its ids carry (`openai/o3` → `openai`). None when the ids carry no prefix (Claude,
 * Codex) or their prefixes differ.
 */
export function upstreamOf(ids: readonly string[]): string | undefined {
  const prefixes = new Set(ids.map((id) => {
    const slash = id.indexOf('/')
    return slash > 0 ? id.slice(0, slash) : ''
  }))
  if (prefixes.size !== 1) return undefined
  const [prefix] = prefixes
  return prefix || undefined
}

/** `open` with `listing` added: the same set when there is none or it is open already. */
export function withOpenListing(open: ReadonlySet<string>, listing: string | undefined): ReadonlySet<string> {
  if (!listing || open.has(listing)) return open
  return new Set([...open, listing])
}

/** One row of the picker's list: a model, or the row that folds a provider's older models. */
export type PickerListItem<T> = { kind: 'model'; entry: T } | { kind: 'more'; listing: string; count: number; open: boolean }

/**
 * Folds each provider's older models behind one "Show more" row, placed after the provider's last
 * row. Starred older models stay out, and nothing folds while searching. A provider in `open` shows
 * them all, with the row (now "Show less") still after its last row.
 */
export function foldOlderEntries<T extends { listing: string; older: boolean }>(
  entries: readonly T[],
  options: { searching: boolean; open: ReadonlySet<string>; isFavorite: (entry: T) => boolean }
): PickerListItem<T>[] {
  const models = entries.map((entry): PickerListItem<T> => ({ kind: 'model', entry }))
  if (options.searching) return models
  const folded = new Map<string, number>()
  const last = new Map<string, number>()
  entries.forEach((entry, index) => {
    last.set(entry.listing, index)
    if (entry.older && !options.isFavorite(entry)) folded.set(entry.listing, (folded.get(entry.listing) ?? 0) + 1)
  })
  if (!folded.size) return models
  const items: PickerListItem<T>[] = []
  entries.forEach((entry, index) => {
    const open = options.open.has(entry.listing)
    if (open || !entry.older || options.isFavorite(entry)) items.push({ kind: 'model', entry })
    const count = folded.get(entry.listing)
    if (count && last.get(entry.listing) === index) items.push({ kind: 'more', listing: entry.listing, count, open })
  })
  return items
}

/** Favorites first, then by provider, then by the provider's saved model order. */
export function sortPickerEntries<T extends { providerRank: number; familyRank: number }>(entries: readonly T[], isFavorite: (entry: T) => boolean): T[] {
  return entries
    .map((entry, index) => ({ entry, index, favorite: isFavorite(entry) }))
    .sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.entry.providerRank - b.entry.providerRank || a.entry.familyRank - b.entry.familyRank || a.index - b.index)
    .map(({ entry }) => entry)
}

/**
 * The parts of a model button's label ("Opus 5.5", "1M", "High"), for a selection whether or not
 * the picker lists its model: the name comes from `resolveModelChoice`, never the stored string. The
 * level shown is the one the next turn runs at, when the listing says the model has levels.
 */
export function getGroupedModelButtonParts(
  providerId: string,
  modelId: string,
  providers: LlmProviderOption[],
  includeEffort = true,
  /** The selection's instance: picks the right listing when one provider has several. */
  instanceId?: string
): string[] {
  if (!modelId || (!providerId && !instanceId)) return ['Select model']
  const choice = resolveModelChoice({ instanceId, provider: providerId, model: modelId }, providers)
  const listing = providers.find((entry) => listingServes(entry, { instanceId, llmProvider: providerId }))
  const listed = listing ? findListedModel(listing.models, modelId) : undefined
  const effort = listing && listed && getEffortsForModel(providerId, modelId, listing.models).length > 0 ? getCurrentEffort(modelId, listing.models, providerId) : undefined
  return modelLabelParts({ ...choice, effort: includeEffort ? effort : undefined }, { short: true })
}
