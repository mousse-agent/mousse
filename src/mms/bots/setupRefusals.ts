import { MAX_BOT_CUSTOM_SLOT_DESCRIPTION, MAX_BOT_CUSTOM_SLOTS, MAX_BOT_SCHEDULES } from '../../shared/bots/personal/definition'
import { botScheduleProblem } from '../scheduled/botJobs'

export const MODEL_UNAVAILABLE_TEXT = 'The model you picked is not available now. Pick another one.'

/** A slot's name as the bot's computer takes it: trimmed, in lower case. */
export const customSlotName = (name: unknown): string => String(name ?? '').trim().toLowerCase()

/**
 * Why the bot's computer refused a custom slot (`bots.model.setCustom`) or a new schedule (`bots.schedules.add`) before
 * anything was saved, and the words for it. Only the reason crosses the wire to another device; the device that sent
 * the call says it in these words, from its own params, as the bot's computer does.
 */
export const BOT_SETUP_REFUSALS = {
  custom_slot_base: (p: Record<string, unknown>) => `${customSlotName(p.name)} is a base slot.`,
  custom_slot_name: () => "A slot's name starts with a letter, then letters, digits, - or _, at most 24 characters.",
  custom_slot_about: () => `Say what the slot is for in at most ${MAX_BOT_CUSTOM_SLOT_DESCRIPTION} characters.`,
  custom_slot_missing: (p: Record<string, unknown>) => `No slot named ${customSlotName(p.name)}.`,
  custom_slot_limit: () => `A bot keeps at most ${MAX_BOT_CUSTOM_SLOTS} custom slots. Remove one first.`,
  custom_slot_pick: () => 'Pick a model on one of your provider entries.',
  model_unavailable: () => MODEL_UNAVAILABLE_TEXT,
  schedule_invalid: (p: Record<string, unknown>) => botScheduleProblem(p.when, p.prompt) ?? "This schedule can't be kept.",
  schedule_limit: () => `A bot can have at most ${MAX_BOT_SCHEDULES} schedules, a ceiling only a runaway reaches. Remove some first.`
} as const
export type BotSetupRefusal = keyof typeof BOT_SETUP_REFUSALS

/** The methods whose refusals carry a `BotSetupRefusal`. */
export const BOT_SETUP_REFUSAL_METHODS: readonly string[] = ['bots.model.setCustom', 'bots.schedules.add']

export const isBotSetupRefusal = (value: unknown): value is BotSetupRefusal => typeof value === 'string' && Object.hasOwn(BOT_SETUP_REFUSALS, value)
