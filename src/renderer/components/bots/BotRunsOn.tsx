import type { BotModelPick, BotModelSlotKey } from '../../../shared/bots/personal/definition'
import type { BotComputerChoice, BotRunsOnChoices, BotShownRows } from '../../../shared/bots/personal/methods'
import { isPinned } from '../../../shared/bots/personal/modelSlots'
import { modelLabel } from '../../../shared/modelChoice'
import { shortModelName } from '../../../shared/modelNames'
import type { LlmProviderOption } from '../../../shared/settings'
import { resolveModelChoice } from '../../lib/modelChoice'
import { SettingsModelPicker } from '../settings/SettingsModelPicker'
import { Select, type SelectOption } from '../ui/Select'

/**
 * What a bot runs on, by hand (#673): the model and computer pickers About → Runs on and New bot share. A bot has one
 * model, Talk, and an optional one for its work. Each row is the app's model picker
 * (`SettingsModelPicker`): an entry's model and its reasoning level, as one choice. The computer is this one, with the
 * person's other computers listed but greyed. These pickers are the only bot screens that name models.
 */

/** A row with no pick yet. */
export const PICK_A_MODEL = 'Pick a model'

/**
 * The Computer picker's options for a bot: this computer, then the person's other computers, which a bot cannot be
 * picked onto (it runs on the computer that holds it) and are greyed with the reason; an offline one says it is offline.
 */
export function botComputerOptions(computers: readonly BotComputerChoice[]): SelectOption[] {
  return computers.map((computer) => ({
    value: computer.id,
    label: computer.offline ? `${computer.name} · offline` : computer.name,
    ...(computer.unavailable ? { disabled: true, description: computer.unavailable } : {})
  }))
}

/** The computer picker, shown once there are two or more computers; picking another opens the move confirmation. */
export function BotComputerSelect({
  ariaLabel,
  title,
  choices,
  onChange,
  disabled,
  quiet = false
}: {
  ariaLabel: string
  title: string
  choices: Pick<BotRunsOnChoices, 'computer' | 'computers'>
  onChange?: (computerId: string) => void
  disabled?: boolean
  /** The value alone at the right of its row (Agent settings). */
  quiet?: boolean
}) {
  return (
    <Select
      ariaLabel={ariaLabel}
      size="small"
      {...(quiet ? { variant: 'quiet' as const, align: 'end' as const } : {})}
      value={choices.computer}
      options={botComputerOptions(choices.computers)}
      title={title}
      disabled={disabled}
      onChange={(next) => {
        if (next && next !== choices.computer) onChange?.(next)
      }}
    />
  )
}

// -- Rows (#673) ------------------------------------------------------------------------------------------------------

/** The listing that offers a pick now, and the model on it; undefined when it is not offered now. */
export function offeredListing(providers: readonly LlmProviderOption[], pick: BotModelPick | null): LlmProviderOption | undefined {
  if (!isPinned(pick)) return undefined
  const listing = providers.find((provider) => provider.instanceId === pick.instanceId)
  return listing?.models.some((model) => model.id === pick.model) ? listing : undefined
}

/** Whether more than one entry offers models to this bot: then a closed row names its entry beside the model. */
export function severalEntries(providers: readonly LlmProviderOption[]): boolean {
  return new Set(providers.filter((provider) => provider.models.length > 0).map((provider) => provider.instanceId ?? provider.id)).size > 1
}

/** A row's tooltip: the model on its entry, why it can't be picked again, or who chooses until it is picked. */
export function botRowTitle(providers: readonly LlmProviderOption[], pick: BotModelPick | null, named?: string): string | undefined {
  const listing = offeredListing(providers, pick)
  if (listing && pick) return `${shortModelName(modelLabel(resolveModelChoice({ instanceId: pick.instanceId, provider: listing.id, model: pick.model }, providers), { effort: false }))} on ${listing.label}`
  if (isPinned(pick)) return 'Not available now. Pick another model.'
  if (named) return `Mousse runs ${shortModelName(named)} by name, on any entry, until you pick one.`
  return undefined
}

/** Work's row with no pick: it runs on Talk's model. */
export const SAME_AS_TALK = 'Same as Talk'
/** The same in New bot, where Talk's row is called Model. */
export const SAME_MODEL = 'Same model'

/** The Images row's control while no entry of the owner's can make pictures (its tooltip says what to add). */
export const NO_IMAGE_MODELS = 'None available'
/** The Images row with no pick: Mousse chooses an account that can make pictures. */
export const AUTOMATIC_IMAGES = 'Automatic'

/** The Images row's tooltip: the model on its entry, why it can't be used, or what Automatic does. */
export function imageRowTitle(providers: readonly LlmProviderOption[], pick: BotModelPick | null, missing?: string): string {
  const listing = offeredListing(providers, pick)
  if (listing && pick) return `${shortModelName(modelLabel(resolveModelChoice({ instanceId: pick.instanceId, provider: listing.id, model: pick.model }, providers), { effort: false }))} on ${listing.label}`
  if (isPinned(pick)) return 'Not available now, so Mousse uses another account that can make pictures.'
  if (missing) return missing
  return "Its own account when that can make pictures, else another of yours"
}

/** The Images row (#1088): absent from an older service, which has no image tool. */
export interface BotImageRow {
  /** Each ready entry's image models; empty when none of the owner's entries can make pictures. */
  providers: readonly LlmProviderOption[]
  pick: BotModelPick | null
  /** What to add while `providers` is empty (the tooltip). */
  missing?: string
  /** A model, or null for Automatic. */
  onPick: (pick: (BotModelPick & { instanceId: string }) | null) => void
}

type BotRow = { key: BotModelSlotKey; label: string; hint: string; /** The row's words with no pick. */ empty: string }

/** Each row, and what it is for (the label's tooltip). */
const ROWS: readonly BotRow[] = [
  { key: 'talk', label: 'Talk', hint: 'Every chat reply', empty: PICK_A_MODEL },
  { key: 'work', label: 'Work', hint: 'Everything it works on', empty: SAME_AS_TALK }
]
/** A Group's bot only answers: it has no work of its own to pick a model for. */
export const TALK_ROW: readonly BotRow[] = ROWS.slice(0, 1)
/** New bot's rows, apart: the bot's one model beside what it does, and another for its work under More options. */
export const NEW_BOT_MODEL_ROW: readonly BotRow[] = [{ key: 'talk', label: 'Model', hint: 'What the bot runs on', empty: PICK_A_MODEL }]
export const NEW_BOT_WORK_ROW: readonly BotRow[] = [{ key: 'work', label: 'Work', hint: 'Everything it works on', empty: SAME_MODEL }]

/**
 * A bot's model rows (#673), for About → Runs on, New bot and the header's model menu: Talk, and Work, which runs on
 * Talk's model until the owner picks another; each the app's model picker fed the bot's choices (each ready entry's
 * models that can hold a bot). Controlled: `onPick` gets the row and its pick, or null for Work on Talk's model.
 */
export function BotModelRows({ name, rows = ROWS, providers, unavailableProviders, slots, named, image, onPick, disabled, offeredBy, quiet = false }: {
  /** The bot's name for the controls' labels ("Pip's Talk model"); New bot passes "New bot". */
  name: string
  /** The rows shown: Talk and Work, or New bot's. */
  rows?: readonly BotRow[]
  providers: readonly LlmProviderOption[]
  unavailableProviders?: BotRunsOnChoices['unavailableProviders']
  slots: BotShownRows
  /** Rows of a bot from before picks that run a model by name. */
  named?: Partial<Record<BotModelSlotKey, string>>
  /** The Images row, under Work (#1088). */
  image?: BotImageRow
  onPick: (row: BotModelSlotKey, pick: (BotModelPick & { instanceId: string }) | null) => void
  disabled?: boolean
  /**
   * The other computer the bot lives (or will live) on, whose offer `providers` is: the pickers show it as that computer
   * lists it, untouched by this computer's entries, hidden models and favorites (`SettingsModelPicker`'s `offeredBy`).
   */
  offeredBy?: string
  /** Each row a label and its value alone, the whole row pressed (Agent settings), instead of boxed pickers. */
  quiet?: boolean
}) {
  // With two or more entries offering models, each row names its entry too, or two entries of one provider look alike.
  const entries = severalEntries(providers)
  return <div className="bot-model-picker" data-testid="bot-model-rows"><div className={`bot-model-rows${quiet ? ' is-values' : ''}`}>
    {rows.map((row) => {
      const pick = slots[row.key]
      const listing = offeredListing(providers, pick)
      const shown = listing && pick ? pick : null
      return <div className="bot-model-row" key={row.key} data-testid={`bot-model-row-${row.key}`}>
        <span className="bot-model-row-label" title={row.hint}>{row.label}</span>
        <SettingsModelPicker
          ariaLabel={row.label === 'Model' ? `${name}'s model` : `${name}'s ${row.label} model`}
          providers={providers as LlmProviderOption[]}
          unavailableProviders={unavailableProviders}
          providerId={listing?.id ?? ''}
          instanceId={shown?.instanceId}
          modelId={shown?.model ?? ''}
          effort={shown?.effort}
          placeholder={isPinned(pick) && !listing ? `${shortModelName(pick.model)} · not available` : row.empty}
          quiet={quiet}
          // The whole row is the control: its tooltip says what the row is for too.
          title={quiet ? [row.hint, botRowTitle(providers, pick, named?.[row.key])].filter(Boolean).join('. ') : botRowTitle(providers, pick, named?.[row.key])}
          entry={entries && listing ? listing.label : undefined}
          disabled={disabled}
          {...(offeredBy ? { offeredBy } : {})}
          {...(row.key === 'work' ? { clear: { label: row.empty, active: !pick, onClear: () => onPick('work', null) } } : {})}
          // Every pick is sent, also the one the row has: saving it again accepts an entry whose sign-in changed.
          onSelect={(_providerId, choice, instanceId) => {
            if (instanceId) onPick(row.key, { instanceId, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) })
          }}
        />
      </div>
    })}
    {image ? <ImageRow name={name} image={image} disabled={disabled} offeredBy={offeredBy} quiet={quiet} /> : null}
  </div></div>
}

/**
 * The Images row (#1088): the same label and model picker as the other rows, fed the entries' image models, with
 * Automatic in the menu's footer. While no entry can make pictures, the control says so and its tooltip says what to add.
 */
function ImageRow({ name, image, disabled, offeredBy, quiet }: { name: string; image: BotImageRow; disabled?: boolean; offeredBy?: string; quiet: boolean }) {
  const listing = offeredListing(image.providers, image.pick)
  const shown = listing && image.pick ? image.pick : null
  const none = image.providers.length === 0
  // A pick whose entry offers nothing now can still be set to Automatic: the menu opens on its entry, empty.
  const providers = none && isPinned(image.pick) ? [{ id: image.pick.instanceId.split(':').at(-1) ?? image.pick.instanceId, instanceId: image.pick.instanceId, label: '', models: [] }] : image.providers
  return <div className="bot-model-row" data-testid="bot-model-row-image">
    <span className="bot-model-row-label" title="Pictures it makes when you ask">Images</span>
    <SettingsModelPicker
      ariaLabel={`${name}'s Images model`}
      providers={providers as LlmProviderOption[]}
      providerId={listing?.id ?? ''}
      instanceId={shown?.instanceId}
      modelId={shown?.model ?? ''}
      placeholder={isPinned(image.pick) && !listing ? `${shortModelName(image.pick.model)} · not available` : none ? NO_IMAGE_MODELS : AUTOMATIC_IMAGES}
      quiet={quiet}
      title={imageRowTitle(image.providers, image.pick, image.missing)}
      entry={severalEntries(image.providers) && listing ? listing.label : undefined}
      disabled={disabled}
      {...(offeredBy ? { offeredBy } : {})}
      clear={{ label: AUTOMATIC_IMAGES, active: !image.pick, onClear: () => image.onPick(null) }}
      onSelect={(_providerId, choice, instanceId) => {
        if (instanceId) image.onPick({ instanceId, model: choice.model })
      }}
    />
  </div>
}
