import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AppError } from '../../../shared/errors'
import { MAX_BOT_IMAGE_BYTES, MAX_BOT_IMAGE_PROMPT_CHARS, type BotModelPick, type BotPickCredential } from '../../../shared/bots/personal/definition'
import { pickReasonText, plainLabel, type BotPickReason } from '../../../shared/bots/personal/modelSlots'
import type { CounterScope } from '../../../shared/harness/counters'
import type { SpendScope } from '../../../shared/harness/spend'
import type { InstanceSnapshot } from '../../../shared/harness/status'
import { IMAGE_NOT_STARTED, ImageRequestError, type GeneratedImage, type ImageFailureKind, type ImageModelFacts, type ImageRequestSpec } from '../../harness/driver'
import { accountOf, instanceReady } from '../model/candidates'
import { imageFileStem, imageTypeOf, saveBotPicture } from './pictures'

/**
 * A bot's pictures (#1088, #3714): `make_image` asks this service, which makes the picture through Mousse's own provider
 * code (`HarnessGateway.generateImage`), never through a runtime's own image tool. No model has to be picked. It goes
 * down the accounts that can make pictures (`choices`): the owner's pick in Runs on's Images row, the account the turn
 * runs on, an API entry, then any other agent's account. One picture is one request: only an account that turned the
 * request away, or was never reached, hands it to the next; after a lost connection nothing is sent again, since the
 * picture may have been made and counted. The picture is saved in the bot's files folder under `images/<date>/`, and
 * nowhere else.
 */

/** One model the Images row can be given: an entry's image model, with what the entry is signed in with now. */
export interface BotImageOption {
  instanceId: string
  entry: string
  model: string
  label: string
  price: { input: number; output: number }
  /** The entry's own model for a picture no model was picked for, and whose account makes it (`ImageModelFacts`). */
  default?: true
  agentAccount?: true
  credential?: BotPickCredential
  account?: string
}

export interface BotImageMakerDeps {
  /** The bot's files folder (`botFilesFolder`). */
  filesFolder(botId: string): string
  /** The Images row now, from the bot's published definition; null: none, and Mousse chooses. */
  pick(botId: string): (BotModelPick & { instanceId: string }) | null
  /** Provider snapshots in the device scope. */
  snapshots(): Promise<readonly InstanceSnapshot[]>
  /** An entry's image models (`HarnessGateway.imageModels`). */
  imageModels(instanceId: string): readonly ImageModelFacts[]
  /** One picture (`HarnessGateway.generateImage`). */
  generate(request: ImageRequestSpec & { instanceId: string; signal: AbortSignal }): Promise<GeneratedImage>
  now?(): Date
  /** Where a provider's own words go: the log, never the bot or the chat. */
  log?(message: string, details: Record<string, unknown>): void
}

/**
 * What `make_image` hands back: the saved picture with the model and account that made it (`madeWith`) and why any
 * account before it did not (`passed`), or one fixed text the bot passes on.
 */
export type BotImageResult =
  | { ok: true; path: string; name: string; markdown: string; madeWith: string; passed: string[]; text?: string }
  | { ok: false; text: string }

/** The bot's line when no connected account can make a picture. */
export const NO_IMAGE_ACCOUNT_TEXT = 'No account connected to Mousse can make pictures now, so nothing was made. Your owner can add one that can in Settings → Providers, such as OpenRouter.'

const NOTHING_MADE = 'Nothing was made.'

/** What each failure says about the account it happened on, after its name; the provider's own words go to the log only. */
const FAILURE_TEXT: Record<ImageFailureKind | 'too_large' | 'not_image', string> = {
  refused: 'refused this description. You may describe it differently, or tell your owner.',
  signed_out: "isn't signed in, or its key was refused.",
  no_credit: 'has no credit left.',
  busy: 'is busy or at its limit right now.',
  unsupported: "can't make this picture right now.",
  unreachable: "couldn't be reached.",
  no_answer: 'took too long or lost the connection, so no picture came back. It may still have been made and counted there.',
  no_image: 'sent no picture back.',
  failed: 'failed, so no picture came back.',
  too_large: `sent a picture larger than ${MAX_BOT_IMAGE_BYTES / 1024 / 1024} MB, so it wasn't saved.`,
  not_image: "sent something that isn't a PNG, JPEG, WebP or GIF picture, so it wasn't saved."
}

/** Output tokens one picture may be billed at most, for a spend reservation (a large picture is a few thousand). */
const IMAGE_OUTPUT_TOKENS = 16_000

export class BotImageMaker {
  constructor(private readonly deps: BotImageMakerDeps) {}

  /** Every ready entry's image models, as the Images row offers them (the same model on two entries is two options). */
  async options(): Promise<BotImageOption[]> {
    const snapshots = await this.deps.snapshots()
    return this.optionsOf(snapshots)
  }

  private optionsOf(snapshots: readonly InstanceSnapshot[]): BotImageOption[] {
    const options: BotImageOption[] = []
    for (const snapshot of snapshots) {
      if (!instanceReady(snapshot)) continue
      let models: readonly ImageModelFacts[] = []
      try {
        models = this.deps.imageModels(snapshot.instanceId)
      } catch {
        continue
      }
      const credential = snapshot.auth.credential && snapshot.auth.credential !== 'unknown' ? snapshot.auth.credential : undefined
      const account = accountOf(snapshot)
      for (const model of models) options.push({
        instanceId: snapshot.instanceId,
        entry: snapshot.displayName || snapshot.instanceId,
        model: model.id,
        label: model.label || model.id,
        price: model.price,
        ...(model.default ? { default: true as const } : {}),
        ...(model.agentAccount ? { agentAccount: true as const } : {}),
        ...(credential ? { credential } : {}),
        ...(account ? { account } : {})
      })
    }
    return options
  }

  /** The pick's option now, or why it can't be used: its entry is gone, off, signed out, not ready or signed in otherwise, or no longer offers the model. */
  private pickNow(pick: BotModelPick & { instanceId: string }, options: readonly BotImageOption[], snapshots: readonly InstanceSnapshot[]): BotImageOption | BotPickReason {
    const option = options.find((entry) => entry.instanceId === pick.instanceId && entry.model === pick.model)
    if (option) {
      if (pick.credential && option.credential && pick.credential !== option.credential) return 'sign_in_changed'
      if (pick.account && option.account && pick.account !== option.account) return 'account_changed'
      return option
    }
    const snapshot = snapshots.find((entry) => entry.instanceId === pick.instanceId)
    if (!snapshot) return 'removed'
    if (!snapshot.enabled.effective) return 'off'
    if (snapshot.auth.state === 'signed_out' || snapshot.auth.state === 'expired') return 'signed_out'
    if (!instanceReady(snapshot)) return 'not_ready'
    return 'model_gone'
  }

  /**
   * Where a picture is asked for, in order: the owner's pick, the account the turn runs on, API entries (OpenRouter,
   * Radius), then other agents' accounts. An entry without the pick makes it on its default model, once.
   */
  private choices(options: readonly BotImageOption[], pick: BotImageOption | undefined, runsOn: string | undefined): BotImageOption[] {
    const entries = [...new Set(options.map((option) => option.instanceId))].filter((id) => id !== pick?.instanceId).map((id) => {
      const own = options.filter((option) => option.instanceId === id)
      return own.find((option) => option.default) ?? own[0]!
    })
    const rank = (option: BotImageOption) => (option.instanceId === runsOn ? 0 : option.agentAccount ? 2 : 1)
    return [...(pick ? [pick] : []), ...entries.sort((a, b) => rank(a) - rank(b))]
  }

  /**
   * One picture for `botId`'s activation, saved in its files folder. `runsOn`: the entry its turn runs on. Each request
   * sent is one on the activation's counters and charged to its spend (when it has a token or USD limit). Any refusal or
   * failure is one fixed text and saves nothing.
   */
  async make(input: { botId: string; runsOn?: string; prompt: string; shape?: ImageRequestSpec['shape']; counters?: CounterScope; spend?: SpendScope | null; signal: AbortSignal }): Promise<BotImageResult> {
    const prompt = input.prompt.trim().slice(0, MAX_BOT_IMAGE_PROMPT_CHARS)
    if (!prompt) return { ok: false, text: 'make_image needs a description of the picture.' }
    const snapshots = await this.deps.snapshots()
    const options = this.optionsOf(snapshots)
    const pick = this.deps.pick(input.botId)
    const picked = pick ? this.pickNow(pick, options, snapshots) : undefined
    const passed: string[] = []
    if (typeof picked === 'string') passed.push(`The image model your owner picked can't be used now: ${pickReasonText(picked)}.`)
    const unmade = (why?: string): BotImageResult => ({ ok: false, text: [...passed, ...(why ? [why] : []), NOTHING_MADE].join(' ') })
    const choices = this.choices(options, typeof picked === 'string' ? undefined : picked, input.runsOn)
    if (!choices.length) return { ok: false, text: [...passed, NO_IMAGE_ACCOUNT_TEXT].join(' ') }
    for (const option of choices) {
      const madeWith = `${option.label} on ${option.entry}`
      const counted = input.counters?.charge('request')
      if (counted && !counted.ok) return unmade(`This turn reached its limit of ${counted.limit} model requests.`)
      let reservation: string | undefined
      if (input.spend) {
        const reserved = input.spend.reserve({ inputBound: Math.ceil(prompt.length / 2) + 64, wireCap: IMAGE_OUTPUT_TOKENS, floor: IMAGE_OUTPUT_TOKENS, price: option.price }, {})
        if (!reserved.ok) return unmade('This turn has too little of its spending limit left for a picture.')
        reservation = reserved.id
      }
      const settle = (outcome: Parameters<SpendScope['settle']>[1]) => {
        if (reservation) input.spend?.settle(reservation, outcome)
      }
      let image: GeneratedImage
      try {
        image = await this.deps.generate({ instanceId: option.instanceId, model: option.model, prompt, ...(input.shape ? { shape: input.shape } : {}), signal: input.signal })
      } catch (error) {
        const partial = { kind: 'used', input: 0, output: 0, usd: 0, partial: true } as const
        if (input.signal.aborted) {
          settle(partial)
          return { ok: false, text: 'Stopped before the picture came back. No picture was saved.' }
        }
        // Mousse's own refusals (`AppError`: turned off, signed out) come before anything is sent; any other error may not.
        const kind: ImageFailureKind = error instanceof ImageRequestError ? error.kind : !(error instanceof AppError) ? 'failed' : error.code === 'signed_out' ? 'signed_out' : 'unsupported'
        const detail = error instanceof ImageRequestError ? error.detail : error instanceof Error ? error.message : String(error)
        this.deps.log?.('[bots] an image request made no picture', { botId: input.botId, instanceId: option.instanceId, model: option.model, kind, detail: detail.slice(0, 2000) })
        // A request turned away before anything was made is not billed; any other may have been.
        settle(IMAGE_NOT_STARTED.has(kind) || kind === 'refused' ? { kind: 'released' } : partial)
        const why = `${madeWith} ${FAILURE_TEXT[kind]}`
        if (IMAGE_NOT_STARTED.has(kind)) {
          passed.push(why)
          continue
        }
        return kind === 'refused' ? unmade(why) : { ok: false, text: [...passed, why].join(' ') }
      }
      settle({ kind: 'used', input: image.usage?.input ?? 0, output: image.usage?.output ?? 0, usd: image.usage?.usd ?? 0 })
      return this.saved(input.botId, prompt, image, madeWith, passed)
    }
    return unmade()
  }

  /** The picture that came back, saved in the bot's files folder (`saveBotPicture`). */
  private saved(botId: string, prompt: string, image: GeneratedImage, madeWith: string, passed: string[]): BotImageResult {
    const bytes = Buffer.from(image.data, 'base64')
    if (bytes.length > MAX_BOT_IMAGE_BYTES) return { ok: false, text: `${madeWith} ${FAILURE_TEXT.too_large}` }
    const type = imageTypeOf(bytes)
    if (!type) return { ok: false, text: `${madeWith} ${FAILURE_TEXT.not_image}` }
    let path: string
    try {
      path = saveBotPicture(this.deps.filesFolder(botId), imageFileStem(prompt), type, bytes, this.deps.now?.() ?? new Date())
    } catch (error) {
      this.deps.log?.('[bots] a picture could not be saved', { botId, detail: error instanceof Error ? error.message : String(error) })
      return { ok: false, text: `${madeWith} made the picture, but it couldn't be saved in your files folder.` }
    }
    const alt = plainLabel(prompt, 80).replace(/[[\]]/g, '')
    return {
      ok: true,
      path,
      name: basename(path),
      markdown: `![${alt}](${pathToFileURL(path).href})`,
      madeWith,
      passed,
      ...(image.text ? { text: plainLabel(image.text, 300) } : {})
    }
  }
}
