import {
  BOT_BASE_SLOT_NAMES,
  BOT_CUSTOM_SLOT_NAME,
  BOT_MODEL_SLOT_KEYS,
  MAX_BOT_CUSTOM_SLOT_DESCRIPTION,
  MAX_BOT_CUSTOM_SLOTS,
  MAX_BOT_MODEL_CHARS,
  type BotActivationTrigger,
  type BotCustomSlot,
  type BotLane,
  type BotModelChoice,
  type BotModelOverride,
  type BotModelPick,
  type BotModelSlotKey,
  type BotModelSlots,
  type BotPickCredential,
  type BotThreadSpec
} from './definition'

/**
 * A bot's model (#673), Talk, and an optional second one for the run lane, Work, each picked by the owner on one provider
 * entry. Pure and browser-safe: the daemon resolves a turn's row here, and Runs on reads the same rows.
 *
 * Format 2 keeps `main.model` as it was, so older builds read every bot. While a row holds a pick, `main.model` is a
 * mirror older builds run every turn on, and `main.slots` holds the rows. Once an older build rewrites `main.model`, the
 * rows are stale and dropped: `main.model` is the truth again, as for a bot made before rows existed.
 */

/** No row picked: Mousse chooses, as on a bot from before picks. */
export const UNPICKED_SLOTS: Readonly<BotModelSlots> = Object.freeze({ talk: null, work: null })

/** A row the owner picked on an entry, as opposed to "Mousse chooses" (null) or a model by name from an older bot. */
export function isPinned(pick: BotModelPick | null | undefined): pick is BotModelPick & { instanceId: string } {
  return Boolean(pick?.instanceId)
}

/** The same choice: entry, model and reasoning level (what the sign-in was is the daemon's to check). */
export function samePick(a: BotModelPick | null | undefined, b: BotModelPick | null | undefined): boolean {
  if (!a || !b) return !a && !b
  return a.model === b.model && (a.instanceId ?? '') === (b.instanceId ?? '') && (a.effort ?? '') === (b.effort ?? '')
}

/**
 * The mark on the mirror `withSlots` writes: a space after the model's name. Older builds trim a name before they match
 * it, so they run the mirror as that model, and trim every name they write, so they never write the mark. A mirror
 * without it was written by an older build: the rows beside it are stale, even when that build later wrote the same
 * model again.
 */
const MIRROR_MARK = ' '

/**
 * What `main.model` says when the rows are `slots`: with a pick on an entry, its model by name and marked (Talk's, else
 * Work's); without one, the Talk row as an older build wrote it.
 */
export function mirrorOf(slots: BotModelSlots): BotModelChoice {
  const pinned = [slots.talk, slots.work].find(isPinned)
  if (pinned) return { mode: 'named', model: `${pinned.model.trim().slice(0, MAX_BOT_MODEL_CHARS - MIRROR_MARK.length)}${MIRROR_MARK}` }
  return slots.talk ? { mode: 'named', model: slots.talk.model } : { mode: 'auto' }
}

const sameChoice = (a: BotModelChoice, b: BotModelChoice) => a.mode === b.mode && (a.mode === 'auto' || (b.mode === 'named' && a.model === b.model))

/** `spec.slots` as rows when every known row is there and readable, and `main.model` is still their mirror. */
function liveSlots(spec: Pick<BotThreadSpec, 'model' | 'slots'>): BotModelSlots | undefined {
  const rows = readSlots(spec.slots)
  return rows && sameChoice(mirrorOf(rows), spec.model) ? rows : undefined
}

/**
 * A thread's rows, upgraded on read: the written rows while `main.model` is still their mirror; otherwise `main.model`
 * for everything (Mousse choosing, or one model by name, matched across entries as before).
 */
export function slotsOf(spec: Pick<BotThreadSpec, 'model' | 'slots'>): BotModelSlots {
  return liveSlots(spec) ?? { talk: spec.model.mode === 'named' ? { model: spec.model.model.trim() } : null, work: null }
}

/**
 * The thread with `slots` as its rows: `model` mirrors them, and `slots` is left out when `model` alone says the same
 * (Mousse choosing, or one model by name). Rows a later build added are kept.
 */
export function withSlots<T extends Pick<BotThreadSpec, 'model' | 'slots'>>(spec: T, slots: BotModelSlots): T {
  return storedRows(spec, slots, laterRows(spec))
}

/** The keys of `spec.slots` beside the model rows (the Images row, a later build's rows), while the rows are live. */
function laterRows(spec: Pick<BotThreadSpec, 'model' | 'slots'>): Record<string, unknown> {
  if (!liveSlots(spec)) return {}
  return Object.fromEntries(Object.entries(spec.slots as object).filter(([key]) => !(BOT_MODEL_SLOT_KEYS as readonly string[]).includes(key) && !LEVEL_ROWS.includes(key)))
}

/** `spec` with `slots` and `later` written: `slots` is left out only when `model` alone says the same and nothing is beside it. */
function storedRows<T extends Pick<BotThreadSpec, 'model' | 'slots'>>(spec: T, slots: BotModelSlots, later: Record<string, unknown>): T {
  const model = mirrorOf(slots)
  const { slots: _old, ...rest } = spec
  const pinned = BOT_MODEL_SLOT_KEYS.some((key) => isPinned(slots[key]))
  const beside = Object.values(later).some((value) => value !== undefined && value !== null)
  const plain = !pinned && !beside && !slots.work && !slots.talk?.effort
  if (plain) return { ...rest, model } as T
  return { ...rest, model, slots: { ...later, ...copySlots(slots) } } as T
}

/**
 * The Images row (#1088): the model `make_image` runs on, or null when the owner picked none. Read only while the rows
 * are live: once an older build rewrote `main.model`, every row is dropped, this one too. A pick that is unreadable or
 * not on an entry is none.
 */
export function imagePickOf(spec: Pick<BotThreadSpec, 'model' | 'slots'>): (BotModelPick & { instanceId: string }) | null {
  if (!liveSlots(spec)) return null
  const raw = (spec.slots as Record<string, unknown> | undefined)?.image
  if (raw === undefined || raw === null || modelPickProblem(raw)) return null
  const { effort: _effort, ...pick } = copyPick(raw as BotModelPick)
  return isPinned(pick) ? pick : null
}

/** `spec` with the Images row set to `pick`, or taken away (null); the model rows stay as they are. */
export function withImagePick<T extends Pick<BotThreadSpec, 'model' | 'slots'>>(spec: T, pick: BotModelPick | null): T {
  const later = { ...laterRows(spec) }
  if (pick) {
    const { effort: _effort, ...kept } = copyPick(pick)
    later.image = kept
  } else delete later.image
  return storedRows(spec, slotsOf(spec), later)
}

/** Whether `name` is one a custom slot may have: lower case, the right shape, and no base slot's. */
export function isCustomSlotName(name: string): boolean {
  return BOT_CUSTOM_SLOT_NAME.test(name) && !(BOT_BASE_SLOT_NAMES as readonly string[]).includes(name)
}

/**
 * The owner's custom slots, in the order they were added: read only while the rows are live, as the Images row is. A
 * slot that is malformed (a bad name, a base slot's name, a name seen before, a pick not on an entry, a description
 * that is not one short line) is skipped, and so is any beyond `MAX_BOT_CUSTOM_SLOTS`.
 */
export function customSlotsOf(spec: Pick<BotThreadSpec, 'model' | 'slots'>): BotCustomSlot[] {
  if (!liveSlots(spec)) return []
  const raw = (spec.slots as Record<string, unknown> | undefined)?.custom
  if (!Array.isArray(raw)) return []
  const slots: BotCustomSlot[] = []
  for (const entry of raw) {
    const slot = entry as { name?: unknown; pick?: unknown; description?: unknown } | null
    if (!slot || typeof slot !== 'object' || typeof slot.name !== 'string' || !isCustomSlotName(slot.name) || slots.some((seen) => seen.name === slot.name)) continue
    if (modelPickProblem(slot.pick)) continue
    const pick = copyPick(slot.pick as BotModelPick)
    if (!isPinned(pick)) continue
    const description = slot.description
    if (description !== undefined && (typeof description !== 'string' || description.length > MAX_BOT_CUSTOM_SLOT_DESCRIPTION || /[\r\n]/.test(description))) continue
    slots.push({ name: slot.name, pick, ...(description ? { description } : {}) })
    if (slots.length === MAX_BOT_CUSTOM_SLOTS) break
  }
  return slots
}

/**
 * `spec` with the custom slot `name` set to `pick` and `description` (added at the end, or changed in place), or taken
 * away (null). The model rows, the Images row and the other slots stay as they are; a pick keeps what its entry was
 * signed in with, as a row's does.
 */
export function withCustomSlot<T extends Pick<BotThreadSpec, 'model' | 'slots'>>(spec: T, name: string, pick: BotModelPick | null, description?: string): T {
  const later = { ...laterRows(spec) }
  const slots = customSlotsOf(spec)
  const at = slots.findIndex((slot) => slot.name === name)
  if (pick) {
    const slot: BotCustomSlot = { name, pick: copyPick(pick), ...(description ? { description } : {}) }
    if (at >= 0) slots[at] = slot
    else slots.push(slot)
  } else if (at >= 0) slots.splice(at, 1)
  if (slots.length) later.custom = slots
  else delete later.custom
  return storedRows(spec, slotsOf(spec), later)
}

/** A pick with only the fields this build knows. */
export function copyPick(pick: BotModelPick): BotModelPick {
  return {
    ...(pick.instanceId ? { instanceId: pick.instanceId } : {}),
    model: pick.model,
    ...(pick.effort ? { effort: pick.effort } : {}),
    ...(pick.credential ? { credential: pick.credential } : {}),
    ...(pick.account ? { account: pick.account } : {})
  }
}

/** A pick as a client sees it: entry, model and reasoning level, without what the daemon remembers of the sign-in. */
export function shownPick(pick: BotModelPick | null): BotModelPick | null {
  return pick ? { ...(pick.instanceId ? { instanceId: pick.instanceId } : {}), model: pick.model, ...(pick.effort ? { effort: pick.effort } : {}) } : null
}

function copySlots(slots: BotModelSlots): BotModelSlots {
  const copy = (pick: BotModelPick | null) => (pick ? copyPick(pick) : null)
  return { talk: copy(slots.talk), work: copy(slots.work) }
}

const CLIENT_PICK_KEYS = new Set(['instanceId', 'model', 'effort'])
const CREDENTIALS: readonly BotPickCredential[] = ['subscription', 'api_key', 'ambient']
const shortText = (value: unknown, max: number) => typeof value === 'string' && value.trim().length > 0 && value.length <= max

/**
 * Why `value` is not one pick, or undefined. `client`: a pick a method takes, which is always on an entry and carries
 * only the entry, the model and a reasoning level. Otherwise a stored one: fields a later build added are ignored.
 */
export function modelPickProblem(value: unknown, options: { client?: boolean } = {}): string | undefined {
  const pick = value as Record<string, unknown> | null
  if (!pick || typeof pick !== 'object' || Array.isArray(pick)) return 'A model is an entry, a model and a reasoning level.'
  if (options.client && Object.keys(pick).some((key) => !CLIENT_PICK_KEYS.has(key))) return 'A model is an entry, a model and a reasoning level.'
  if (!shortText(pick.model, MAX_BOT_MODEL_CHARS)) return `A model is a name of 1 to ${MAX_BOT_MODEL_CHARS} characters.`
  if (options.client && pick.instanceId === undefined) return 'Pick a model on one of your provider entries.'
  if (pick.instanceId !== undefined && !shortText(pick.instanceId, 200)) return 'An entry is an id of 1 to 200 characters.'
  if (pick.effort !== undefined && !shortText(pick.effort, 40)) return 'A reasoning level is a word of 1 to 40 characters.'
  if (pick.credential !== undefined && !CREDENTIALS.includes(pick.credential as BotPickCredential)) return 'A model\'s sign-in is unreadable.'
  if (pick.account !== undefined && !shortText(pick.account, 128)) return 'A model\'s account is unreadable.'
  return undefined
}

/**
 * Why a definition's rows are unreadable, or undefined. A row this build does not know is ignored, so a later build can
 * add one; a known row must be null or a pick. A known row that is missing makes the rows unreadable to `slotsOf`
 * (`main.model` is read instead) but is not refused.
 */
export function modelSlotsProblem(value: unknown): string | undefined {
  const slots = value as Record<string, unknown> | null
  if (!slots || typeof slots !== 'object' || Array.isArray(slots)) return 'The models are Talk and Work.'
  for (const key of BOT_MODEL_SLOT_KEYS) {
    if (slots[key] === undefined || slots[key] === null) continue
    const problem = modelPickProblem(slots[key])
    if (problem) return problem
  }
  return undefined
}

/** Work's rows while it had one for each level: light, medium and hard. */
const LEVEL_ROWS: readonly string[] = ['light', 'medium', 'hard']

/**
 * The known rows of `value`, when they are readable. Rows saved while work had levels: Medium work's pick, which most
 * work ran on, is Work's, and none when it is Talk's own. With no pick on Talk, everything ran on the first of Medium,
 * Light and Hard work that had one, so that is Talk's.
 */
function readSlots(value: unknown): BotModelSlots | undefined {
  if (value === undefined || modelSlotsProblem(value)) return undefined
  const { talk, work, medium, light, hard } = value as Record<string, BotModelPick | null | undefined>
  if (talk === undefined) return undefined
  if (work !== undefined) return copySlots({ talk, work })
  if (medium === undefined) return undefined
  const picked = (pick: BotModelPick | null | undefined) => (pick && !modelPickProblem(pick) && isPinned(pick) ? pick : null)
  if (!isPinned(talk)) return copySlots({ talk: picked(medium) ?? picked(light) ?? picked(hard) ?? talk, work: null })
  return copySlots({ talk, work: sameStoredPick(talk, medium) ? null : picked(medium) })
}

/**
 * Why `value` is not rows a method may set, or undefined: Talk, Work or both (`all`: Talk at least), each a pick on an
 * entry. Work may be null, which puts it back on Talk's model; Talk is never set back to Mousse choosing.
 */
export function modelRowsProblem(value: unknown, options: { all?: boolean } = {}): string | undefined {
  const rows = value as Record<string, unknown> | null
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return 'The models are Talk and Work.'
  const keys = Object.keys(rows)
  if (!keys.length || keys.some((key) => !(BOT_MODEL_SLOT_KEYS as readonly string[]).includes(key))) return 'The models are Talk and Work.'
  if (rows.talk === null || (options.all && rows.talk === undefined)) return 'Pick a model for Talk.'
  for (const key of keys) {
    if (rows[key] === null) continue
    const problem = modelPickProblem(rows[key], { client: true })
    if (problem) return problem
  }
  return undefined
}

/** The key a turn on a custom slot is kept under (`BotTurnModel.slot`): `custom:<name>`. */
export type BotCustomSlotKey = `custom:${string}`

/**
 * What one turn runs on (#673): its row, or the custom slot its work was routed to (`custom:<name>`), and the pick on it
 * (null: Mousse chooses).
 */
export interface BotTurnModel {
  slot: BotModelSlotKey | BotCustomSlotKey
  pick: BotModelPick | null
}

/**
 * The model of an activation's turn: Talk's, or for a run Work's when the owner picked one. `slot` names the row the pick
 * is on, so work on Talk's model has Talk's stuck state and usage limit. An activation's own pick (`use_model now`, an
 * automation's model by hand) replaces the row. Work the bot routed to one of the owner's custom slots (`work_start`'s
 * `slot`) runs on that slot's pick while `spec` has the slot; its own pick still comes first.
 */
export function turnModelOf(spec: Pick<BotThreadSpec, 'model' | 'slots'>, activation: { lane: BotLane; trigger: { kind: BotActivationTrigger['kind']; slot?: string }; modelOverride?: BotModelOverride | null }): BotTurnModel {
  const slots = slotsOf(spec)
  const slot: BotModelSlotKey = activation.lane === 'run' && slots.work ? 'work' : 'talk'
  const own = activation.modelOverride
  if (own?.mode === 'named') return { slot, pick: copyPick(own) }
  const routed = activation.lane === 'run' && activation.trigger.kind === 'work' && activation.trigger.slot
    ? customSlotsOf(spec).find((entry) => entry.name === activation.trigger.slot)
    : undefined
  if (routed) return { slot: `custom:${routed.name}`, pick: routed.pick }
  return { slot, pick: slots[slot] }
}

/**
 * Why a pick can't run now: its entry is gone, off, signed out or not ready, the entry no longer offers the model, it
 * can't hold the bot, or the entry now signs in another way or to another account than when it was picked. A pick at
 * its usage limit is not one of these: it waits for the reset.
 */
export type BotPickReason = 'removed' | 'off' | 'signed_out' | 'not_ready' | 'model_gone' | 'cant_hold' | 'sign_in_changed' | 'account_changed'

/** A pick that can't run, named for the owner ("Opus 5.5 on Claude Code"). Shown to the owner only, never to the bot. */
export interface BotPickMiss {
  label: string
  reason: BotPickReason
}

const PICK_REASON_TEXT: Record<BotPickReason, string> = {
  removed: 'it\'s no longer set up',
  off: 'it\'s turned off',
  signed_out: 'it\'s signed out',
  not_ready: 'it isn\'t ready',
  model_gone: 'it no longer offers that model',
  cant_hold: 'it can\'t keep to my permissions',
  sign_in_changed: 'it signs in another way now',
  account_changed: 'it\'s signed in to another account now'
}

/** Why a pick can't run, in a few plain words after "I can't use …:". */
export function pickReasonText(reason: BotPickReason): string {
  return PICK_REASON_TEXT[reason] ?? 'it isn\'t available'
}

/** The chat's one line for a pick that can't run; its action is Pick a model. */
export function pickProblemText(miss: BotPickMiss): string {
  return `I can't use ${miss.label}: ${pickReasonText(miss.reason)}.`
}

/**
 * Characters that never belong in a one-line label: C0 and C1 controls, zero-width and direction marks, line and
 * paragraph separators, direction embeddings and isolates, and the byte-order mark (by code point).
 */
function hiddenChar(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) || code === 0xfeff
}

/** One character policy, with the label's existing replacement rules and data's script-safe rules. */
export function guardTextCharacters(text: string, mode: 'label' | 'data' | 'address' = 'data'): string {
  return [...text].map((char) => {
    const code = char.codePointAt(0) ?? 0
    if (mode === 'label') return hiddenChar(code) ? ' ' : char
    const joiner = code === 0x200c || code === 0x200d
    const preserve = code === 9 || code === 10 || code === 13 || (joiner && mode !== 'address')
    const hidden = (!preserve && hiddenChar(code)) || code === 0xad || code === 0x34f || code === 0x180e ||
      code === 0x115f || code === 0x1160 || code === 0x3164 || code === 0xffa0 ||
      (code >= 0x2060 && code <= 0x2064) || (code >= 0xfff9 && code <= 0xfffb) || (code >= 0xe0000 && code <= 0xe007f)
    return hidden ? '�' : char
  }).join('')
}

/**
 * Text from elsewhere (an entry's name, a custom endpoint's model name) as one plain line: no control or direction
 * characters, spaces collapsed, cut to `max`.
 */
export function plainLabel(text: string, max = 48): string {
  const line = guardTextCharacters(text, 'label').replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

/** What `use_model` with `always` sets: Talk alone, Work alone, or one model for everything. */
export type BotModelRows = 'talk' | 'work' | 'all'

/** `slots` with `pick` on `rows`. Talk alone leaves work on the model it runs on now. */
export function slotsWith(slots: BotModelSlots, rows: BotModelRows, pick: BotModelPick): BotModelSlots {
  if (rows === 'work') return { talk: slots.talk, work: pick }
  if (rows === 'talk' && samePick(slots.talk, pick)) return { talk: pick, work: slots.work }
  return { talk: pick, work: rows === 'all' ? null : slots.work ?? (isPinned(slots.talk) ? slots.talk : null) }
}

/** Lower-case words and numbers: "Opus 5.5" and "opus-5-5" are both opus, 5, 5. */
function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
}

/** Where `wanted` appears in `said` as whole words in a row: each start. */
function spansOf(said: readonly string[], wanted: readonly string[]): number[] {
  const starts: number[] = []
  if (!wanted.length || wanted.length > said.length) return starts
  for (let start = 0; start + wanted.length <= said.length; start += 1)
    if (wanted.every((word, index) => said[start + index] === word)) starts.push(start)
  return starts
}

/**
 * Whether `text` holds one of `names` as whole words in a row, ignoring case and punctuation ("Opus 5.5" and "opus-5-5"
 * are the same words).
 */
export function ownerNamesModel(text: string, names: readonly string[]): boolean {
  const said = wordsOf(text)
  return names.some((name) => spansOf(said, wordsOf(name)).length > 0)
}

/**
 * Words that never name one model on their own: tiers, sizes, settings and makers many models share. A bare number
 * never does either.
 */
const GENERIC_MODEL_WORDS = new Set([
  'pro', 'mini', 'flash', 'default', 'max', 'fast', 'lite', 'light', 'turbo', 'plus', 'nano', 'ultra', 'large', 'small',
  'medium', 'high', 'low', 'best', 'latest', 'auto', 'new', 'preview', 'instant', 'thinking', 'chat', 'model', 'code',
  'recommended'
])

/** Makers' and brands' words: part of a full name ("GPT-5", "Claude Opus 5.5"), never one model on their own. */
const BRAND_WORDS = new Set(['claude', 'gpt', 'gemini', 'grok', 'llama', 'openai', 'anthropic', 'google'])

const NUMBER = /^\p{N}+$/u

/**
 * How a name names a model: `full` (the picker's name "Opus 5.5" or "GPT-5 mini", an id "claude-opus-5-5", a one-word
 * id with a number in it "llama3"), `family` (one plain word such as "opus" or "haiku"), or not at all (a bare number,
 * a generic word such as "pro", "mini" or "default", a maker's word alone, or words that are only those).
 */
function nameKind(words: readonly string[]): 'full' | 'family' | undefined {
  if (!words.length) return undefined
  if (words.length > 1) return words.some((word) => !NUMBER.test(word) && !GENERIC_MODEL_WORDS.has(word)) ? 'full' : undefined
  const word = words[0]!
  if (NUMBER.test(word) || GENERIC_MODEL_WORDS.has(word) || BRAND_WORDS.has(word)) return undefined
  return /\p{N}/u.test(word) ? 'full' : 'family'
}

/** One Runs on choice as `modelsNamedBy` reads it. */
export interface NamedModelOption {
  instanceId: string
  model: string
  /** The model's own name; the picker shows it without a maker that comes before a family ("Opus 5.5"). */
  label: string
  /** Other names: catalog id and names, family word, route ids. */
  names?: readonly string[]
}

/** One model the owner's words name, on each entry that offers it; `direct`: named by its own name or id there. */
export interface NamedModel<T> {
  options: T[]
  direct: T[]
}

/**
 * The models the owner's own words name among `options` (#673, `use_model`). Each counts only as whole words in a
 * row. Full names always count: the model's name as the picker shows it, its own name, its id, its catalog names.
 * `family`: one plain word for the model ("opus") counts too. A bare number and generic words ("pro", "mini",
 * "flash", "default") never do. A name inside a longer name the owner said ("GPT-6" inside "GPT-6 mini") is the longer
 * one only. The same name on two entries is one model, offered twice.
 */
export function modelsNamedBy<T extends NamedModelOption>(owner: string, options: readonly T[], shortName: (label: string) => string, family = false): Array<NamedModel<T>> {
  const said = wordsOf(owner)
  const spans: Array<{ option: T; start: number; end: number; key: string; direct: boolean }> = []
  for (const option of options) {
    const own = new Set([option.label, shortName(option.label), option.model].map((name) => wordsOf(name).join(' ')))
    const names = new Map<string, string[]>()
    for (const name of [option.label, shortName(option.label), option.model, ...(option.names ?? [])]) {
      const words = wordsOf(name)
      const kind = nameKind(words)
      if (kind === 'full' || (family && kind === 'family')) names.set(words.join(' '), words)
    }
    for (const [key, words] of names)
      for (const start of spansOf(said, words)) spans.push({ option, start, end: start + words.length, key, direct: own.has(key) })
  }
  const kept = spans.filter((span) => !spans.some((other) => other.start <= span.start && other.end >= span.end && other.end - other.start > span.end - span.start))
  const byKey = new Map<string, NamedModel<T>>()
  for (const span of kept) {
    const named = byKey.get(span.key) ?? { options: [], direct: [] }
    if (!named.options.includes(span.option)) named.options.push(span.option)
    if (span.direct && !named.direct.includes(span.option)) named.direct.push(span.option)
    byKey.set(span.key, named)
  }
  // One option named by two of its names is one model, not two.
  const models: Array<NamedModel<T>> = []
  for (const named of byKey.values()) {
    const same = models.find((other) => other.options.some((option) => named.options.includes(option)))
    if (!same) {
      models.push(named)
      continue
    }
    for (const option of named.options) if (!same.options.includes(option)) same.options.push(option)
    for (const option of named.direct) if (!same.direct.includes(option)) same.direct.push(option)
  }
  return models
}

/** The one option of `named` on `instanceId`: the only one there, else the only one named there by its own name or id. */
export function namedOn<T extends NamedModelOption>(named: NamedModel<T>, instanceId: string): T | undefined {
  const there = named.options.filter((option) => option.instanceId === instanceId)
  if (there.length === 1) return there[0]
  const direct = named.direct.filter((option) => option.instanceId === instanceId)
  return direct.length === 1 ? direct[0] : undefined
}

/** The entries `named` is offered on, each once. */
export function entriesOf<T extends NamedModelOption>(named: NamedModel<T>): string[] {
  return [...new Set(named.options.map((option) => option.instanceId))]
}

// -- A row that can't run (#673) -----------------------------------------------------------------------------------

/**
 * A row whose pick can't run, or one automation's own pick that can't (`schedule:<id>`): the pick as it was when it
 * failed, and the owner's line. It holds until the pick runs again or the owner picks again for that row.
 */
export interface BotStuckEntry {
  pick: BotModelPick
  text: string
  at: string
}

export type BotStuckRows = Partial<Record<string, BotStuckEntry>>

/** The same pick as stored: entry, model, reasoning level and what it signs in with. */
export function sameStoredPick(a: BotModelPick | null | undefined, b: BotModelPick | null | undefined): boolean {
  if (!a || !b) return false
  return samePick(a, b) && (a.credential ?? '') === (b.credential ?? '') && (a.account ?? '') === (b.account ?? '')
}

/** The same model on the same entry, whatever the reasoning level: what decides whether a pick can run. */
export function samePickTarget(a: BotModelPick | null | undefined, b: BotModelPick | null | undefined): boolean {
  return Boolean(a && b && a.instanceId && a.instanceId === b.instanceId && a.model === b.model)
}

/**
 * The rows still stuck: each one whose row holds the same pick as when it failed. A row the owner picked again since
 * is not stuck any more, whatever it holds now. `schedule:` entries are kept as they are; the scheduler compares them.
 */
export function stuckRowsOf(stuck: BotStuckRows | undefined, slots: BotModelSlots): Array<[string, BotStuckEntry]> {
  if (!stuck) return []
  return Object.entries(stuck).filter((entry): entry is [string, BotStuckEntry] => {
    const [key, value] = entry
    if (!value) return false
    if (key.startsWith('schedule:')) return true
    return (BOT_MODEL_SLOT_KEYS as readonly string[]).includes(key) && sameStoredPick(slots[key as BotModelSlotKey], value.pick)
  })
}

/**
 * The model family a provider's limit window is for, when it names one: Claude's weekly `seven_day_opus` and
 * `seven_day_sonnet` windows hold for that family only. Any other window (`five_hour`, `seven_day`, Codex's) holds for
 * the whole entry: undefined.
 */
export function limitFamilyOf(limitKind: string | undefined): string | undefined {
  const family = /^seven_day_([a-z]+)$/.exec(limitKind ?? '')?.[1]
  return family && family !== 'overage' && family !== 'oauth' ? family : undefined
}

/** A usage limit kept for a picked bot's entry: until when, and for one family only or the whole entry. */
export interface BotPickLimit {
  instanceId: string
  until: string
  family?: string
}

/** The kept limit that holds `pick` at `now`: its entry's, or its family's on that entry; the latest reset. */
export function limitOnPick<T extends BotPickLimit>(limits: Record<string, T> | undefined, pick: BotModelPick, now: number): T | undefined {
  if (!limits || !pick.instanceId) return undefined
  const words = wordsOf(pick.model)
  return Object.values(limits)
    .filter((limit) => limit.instanceId === pick.instanceId && Date.parse(limit.until) > now && (!limit.family || words.includes(limit.family)))
    .sort((a, b) => Date.parse(b.until) - Date.parse(a.until))[0]
}

/** A row's name for the owner and the bot: "Talk", "Work"; a custom slot's is its own ("iosdev work"). */
export function rowName(key: BotModelSlotKey | BotCustomSlotKey): string {
  if (key.startsWith('custom:')) return `${key.slice('custom:'.length)} work`
  return key === 'talk' ? 'Talk' : 'Work'
}
