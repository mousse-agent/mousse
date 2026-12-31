import { BOT_SANDBOX_LAUNCH_ANSWERS, isBotSandboxNetwork, isNewBotSandbox, type BotSandboxLaunchAnswer, type BotSandboxNetwork, type NewBotSandbox } from '../../shared/bots/personal/sandbox'
import { heardPartsOf } from '../../shared/heardReply'
import { isVoiceAskId, voiceValuesOf } from '../../shared/voiceAsk'
import { fileAccessChangeProblem, type BotFileAccessChange } from '../../shared/bots/personal/fileAccess'
import { forwardChangeProblem, isBotSandboxServers, type BotForwardChange, type BotSandboxServers } from '../../shared/bots/personal/localServers'
import { BOT_ASK_ANSWERS, BOT_WEB_PICTURE_PIECE_BYTES, MAX_BOT_CHAT_ATTACHMENTS, MAX_BOT_CHAT_PAGE, MAX_BOT_CHAT_TEXT, type BotAskAnswer, type BotChatAttachment, type BotsPersonalV2Method } from '../../shared/bots/personal/methods'
import { BOT_FILE_MAX_WIDTH, BOT_FILE_MIN_WIDTH } from '../../shared/bots/personal/remoteFiles'
import { MAX_BOT_CUSTOM_SLOT_DESCRIPTION, MAX_BOT_DESCRIPTION_CHARS, MAX_BOT_MODEL_CHARS, MAX_BOT_NAME_CHARS, MAX_BOT_SYSTEM_TEXT_BYTES, type BotModelPick, type BotModelSlots, type BotSchedule } from '../../shared/bots/personal/definition'
import { modelPickProblem, modelRowsProblem } from '../../shared/bots/personal/modelSlots'
import { cardAnswersShaped, MAX_CHOICE_LABEL_CHARS, type BotCardAnswer } from '../../shared/bots/personal/questions'
import { botExtensionIdValid, isAbsolutePath } from '../../shared/bots/personal/manifest'
import type { BotLook } from '../../shared/bots/personal/look'
import { DomainHandlerRegistry, DomainRpcError, domainObject } from '../protocol/domainRegistry'
import { BotEngineError } from './activation/BotEngine'
import type { BotChatService } from './chat/BotChatService'
import type { HandlerContext } from '../protocol/handlers'
import { botMemoryMethods } from './memory/methods'
import { assertLocalCaller } from './localCallers'
import { localBotMethod, localBotMethods } from '../../shared/bots/personal/methodTable'
import { BotDefinitionError, isBotId } from './definitions/BotDefinitionStore'
import { isFacePictureKey, MAX_FACE_PICTURE_BYTES } from './facePicture'
import { WEB_PICTURE_MAX_BYTES } from '../net-public/publicImageFetch'
import { SECFORM_MAX_FIELDS } from '../../shared/secform'
import { BOT_METHODS } from '../../shared/bots/personal/methodTable'
import { parseSentQuoteSources, sentQuotesOf, type SentQuoteSource } from '../../shared/quoteSources'

/**
 * The Bot UI's methods (`bots.personal.v2`, Bot Phase 1 §5.11): profile-bound, validated with exact
 * keys, and answered from the admitted profile's bots. The form editor's v1 methods are no longer
 * registered for clients; they stay engine functions that tests use. `bots.activate` stays internal.
 */

type Params = Record<string, unknown>

/** A face picture's base64, at most `MAX_FACE_PICTURE_BYTES` decoded. */
const FACE_PICTURE_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/
const ASK_ID = /^esc_[0-9a-f-]{36}$/
const QUESTION_ID = /^q_[0-9a-f-]{36}$/
const SCHEDULE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
/**
 * Emoji code points: pictographs, with their joiners, variation selectors, skin tones and keycaps, at most 16 code points,
 * and at least one pictograph, flag letter or keycap (a digit or `#` alone is no emoji). `isReaction` adds: one character.
 */
export const REACTION = /^(?=.{1,16}$)(?=.*(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3))(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u200d\ufe0f\u20e3#*0-9]|\p{Emoji_Modifier})+$/u

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
/** One emoji, one character on screen: a flag, a family or a keycap is one; `❤️👍` or `12👍` is not. */
export function isReaction(value: unknown): value is string {
  if (typeof value !== 'string' || !REACTION.test(value)) return false
  let count = 0
  for (const _ of GRAPHEMES.segment(value)) if (++count > 1) return false
  return count === 1
}

const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max
const whole = (value: unknown, min: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min

const LOOK_KEYS = new Set(['colour', 'accessory', 'kind', 'eyes', 'eyeColour'])

function look(value: unknown): BotLook {
  const given = value as { colour?: unknown; accessory?: unknown; kind?: unknown; eyes?: unknown; eyeColour?: unknown } | null
  if (!given || typeof given !== 'object' || Array.isArray(given) || Object.keys(given).some((key) => !LOOK_KEYS.has(key)) ||
      !text(given.colour, 40) || !text(given.accessory, 40) ||
      (given.kind !== undefined && !text(given.kind, 40)) || (given.eyes !== undefined && !text(given.eyes, 40)) || (given.eyeColour !== undefined && !text(given.eyeColour, 40)))
    throw new DomainRpcError('invalid_params', 'A look is a colour and an accessory, with an optional kind, eye shape and eye colour')
  return { colour: given.colour, accessory: given.accessory, ...(given.kind !== undefined ? { kind: given.kind } : {}), ...(given.eyes !== undefined ? { eyes: given.eyes } : {}), ...(given.eyeColour !== undefined ? { eyeColour: given.eyeColour } : {}) }
}

/** A bot's rows (#673): Talk, Work or both (`all`: Talk at least), each a pick on an entry, or null for Work. */
function slots(value: unknown, options: { all?: boolean } = {}): void {
  const problem = modelRowsProblem(value, options)
  if (problem) throw new DomainRpcError('invalid_params', problem)
}

/** The Images row's pick (#1088): a model on an entry, with no reasoning level. */
function imagePick(value: unknown): void {
  const problem = modelPickProblem(value, { client: true }) ?? ((value as { effort?: unknown }).effort !== undefined ? 'An image model has no reasoning level.' : undefined)
  if (problem) throw new DomainRpcError('invalid_params', problem)
}

const MODEL_NAME_TEXT = `A model is a name of 1 to ${MAX_BOT_MODEL_CHARS} characters`

function attachments(value: unknown): BotChatAttachment[] {
  if (!Array.isArray(value) || value.length > MAX_BOT_CHAT_ATTACHMENTS) throw new DomainRpcError('invalid_params', `Attach at most ${MAX_BOT_CHAT_ATTACHMENTS} files`)
  return value.map((entry) => {
    const file = entry as { name?: unknown; path?: unknown } | null
    if (!file || typeof file !== 'object' || Object.keys(file).some((key) => key !== 'name' && key !== 'path') || !text(file.name, 256) || !text(file.path, 4096) || !isAbsolutePath(file.path))
      throw new DomainRpcError('invalid_params', 'An attachment is a name and a full path')
    return { name: file.name, path: file.path }
  })
}

function validate(method: BotsPersonalV2Method, value: unknown): Params {
  const keys = localBotMethod(method).keys
  // `/secform`'s unknown fields are refused without naming them: even a malformed form may hold a value there.
  if (method === 'bots.secrets.share' && value && typeof value === 'object' && Object.keys(value).some((key) => key !== 'profileId' && !keys.includes(key)))
    throw new DomainRpcError('invalid_params', 'Fill in the form again.')
  const p = domainObject(value ?? {}, ['profileId', ...keys])
  if (keys.includes('botId') && !isBotId(p.botId)) throw new DomainRpcError('invalid_params', 'A bot id is required')
  if (keys.includes('clientRequestId') && (typeof p.clientRequestId !== 'string' || !REQUEST_ID.test(p.clientRequestId)))
    throw new DomainRpcError('invalid_params', 'A request id is required')
  switch (method) {
    case 'bots.create':
      p.look = look(p.look)
      if (!text(p.description, MAX_BOT_DESCRIPTION_CHARS)) throw new DomainRpcError('invalid_params', `Say what the bot should do in 1 to ${MAX_BOT_DESCRIPTION_CHARS} characters`)
      if (p.name !== undefined && (typeof p.name !== 'string' || p.name.length > MAX_BOT_NAME_CHARS)) throw new DomainRpcError('invalid_params', `A name is at most ${MAX_BOT_NAME_CHARS} characters`)
      if (p.slots !== undefined) slots(p.slots, { all: true })
      if (p.image !== undefined) imagePick(p.image)
      // New bot's Sandbox step: on or off, with a network the owner can choose now.
      if (p.sandbox !== undefined && !isNewBotSandbox(p.sandbox)) throw new DomainRpcError('invalid_params', 'sandbox is { sandbox: on or off, network: { kind: blocked, public or direct } }')
      // New bot's Extensions step: installed extensions to connect (opt-in), by id.
      if (p.extensions !== undefined && (!Array.isArray(p.extensions) || p.extensions.length > 64 || !p.extensions.every((id) => typeof id === 'string' && botExtensionIdValid(id))))
        throw new DomainRpcError('invalid_params', 'extensions is a list of installed extension ids')
      break
    case 'bots.facePicture.save':
      if (!isFacePictureKey(p.key)) throw new DomainRpcError('invalid_params', 'A face picture key is 1 to 512 printable characters')
      if (typeof p.png !== 'string' || p.png.length > Math.ceil(MAX_FACE_PICTURE_BYTES / 3) * 4 || !FACE_PICTURE_BASE64.test(p.png))
        throw new DomainRpcError('invalid_params', 'A face picture is a PNG of at most 2 MB, in base64')
      break
    case 'bots.private.set':
      if (typeof p.private !== 'boolean') throw new DomainRpcError('invalid_params', 'private is true or false')
      break
    case 'bots.offers.set':
      if (typeof p.open !== 'boolean') throw new DomainRpcError('invalid_params', 'open is true or false')
      break
    case 'bots.model.setImage':
      if (p.pick === undefined) throw new DomainRpcError('invalid_params', 'Give the pick, or null')
      if (p.pick !== null) imagePick(p.pick)
      break
    case 'bots.model.setSlots':
      slots(p.slots)
      break
    case 'bots.update':
      if (p.name === undefined && p.look === undefined && p.description === undefined) throw new DomainRpcError('invalid_params', 'Give a name, a look or a description')
      if (p.name !== undefined && !text(p.name, MAX_BOT_NAME_CHARS)) throw new DomainRpcError('invalid_params', `A name is 1 to ${MAX_BOT_NAME_CHARS} characters`)
      if (p.look !== undefined) p.look = look(p.look)
      // null: back to the prompt from before the owner's first edit.
      if (p.description !== undefined && p.description !== null && !text(p.description, MAX_BOT_DESCRIPTION_CHARS))
        throw new DomainRpcError('invalid_params', `Say what the bot should do in 1 to ${MAX_BOT_DESCRIPTION_CHARS} characters`)
      break
    case 'bots.systemInstructions.set':
      // Text, or null for Mousse's own; its length is checked once its line endings are made `\n` (`setSystemInstructions`).
      if (p.text !== null && (typeof p.text !== 'string' || p.text.length > MAX_BOT_SYSTEM_TEXT_BYTES)) throw new DomainRpcError('invalid_params', 'The instructions are text, or null')
      if (p.expectedRevision !== undefined && !text(p.expectedRevision, 64)) throw new DomainRpcError('invalid_params', 'expectedRevision is the revision the instructions were read at')
      break
    case 'bots.chat.list':
      if (p.beforeSeq !== undefined && !whole(p.beforeSeq, 1)) throw new DomainRpcError('invalid_params', 'beforeSeq must be a positive whole number')
      if (p.limit !== undefined && (!whole(p.limit, 1) || p.limit > MAX_BOT_CHAT_PAGE)) throw new DomainRpcError('invalid_params', `limit must be 1 to ${MAX_BOT_CHAT_PAGE}`)
      break
    case 'bots.chat.send':
      if (p.attachments !== undefined) p.attachments = attachments(p.attachments)
      // Files alone are a message too.
      if (typeof p.text !== 'string' || p.text.length > MAX_BOT_CHAT_TEXT || (!p.text.trim() && !(p.attachments as BotChatAttachment[] | undefined)?.length))
        throw new DomainRpcError('invalid_params', 'The message is empty or too long')
      if (p.replyTo !== undefined && !text(p.replyTo, 200)) throw new DomainRpcError('invalid_params', 'replyTo is a message id')
      if (p.spoken !== undefined && typeof p.spoken !== 'boolean') throw new DomainRpcError('invalid_params', 'spoken must be a boolean')
      if (p.quotes !== undefined) {
        const quotes = parseSentQuoteSources(p.quotes, sentQuotesOf(p.text).length)
        if (!quotes) throw new DomainRpcError('invalid_params', 'quotes say where each quote of the message was selected')
        p.quotes = quotes
      }
      break
    // A piece of work, or a background command (`rem_…`): its line's Stop and `/stop` name either.
    case 'bots.work.stop':
      if (typeof p.workId !== 'string' || !/^(act|rem)_[0-9a-f-]{36}$/.test(p.workId)) throw new DomainRpcError('invalid_params', 'A work id is required')
      break
    case 'bots.browser.resumeAsk':
      if (typeof p.workId !== 'string' || !/^act_[0-9a-f-]{36}$/.test(p.workId)) throw new DomainRpcError('invalid_params', 'A work id is required')
      if (!text(p.askId, 128)) throw new DomainRpcError('invalid_params', 'An ask id is required')
      break
    case 'bots.reminders.snooze':
      if (!text(p.messageId, 200) || !['10m', '1h', 'tomorrow'].includes(p.choice as string)) throw new DomainRpcError('invalid_params', 'Choose a reminder and snooze time.')
      break
    case 'bots.reminders.cancel':
    case 'bots.reminders.restore':
      if (typeof p.reminderId !== 'string' || !/^rem_[0-9a-f-]{36}$/.test(p.reminderId)) throw new DomainRpcError('invalid_params', 'A reminder id is required')
      break
    case 'bots.chat.markRead':
      if (!whole(p.seq, 0)) throw new DomainRpcError('invalid_params', 'seq must be a whole number')
      break
    case 'bots.chat.bringUp':
      if (p.messageId !== undefined && !text(p.messageId, 200)) throw new DomainRpcError('invalid_params', 'messageId must be a message id')
      break
    case 'bots.chat.webPicture':
      if (!text(p.messageId, 200)) throw new DomainRpcError('invalid_params', 'A message id is required')
      if (!text(p.src, 4096)) throw new DomainRpcError('invalid_params', 'A picture address is required')
      if (p.offset !== undefined && (!whole(p.offset, 0) || p.offset > WEB_PICTURE_MAX_BYTES)) throw new DomainRpcError('invalid_params', 'offset is outside the picture')
      if (p.width !== undefined && (!whole(p.width, BOT_FILE_MIN_WIDTH) || (p.width as number) > BOT_FILE_MAX_WIDTH)) throw new DomainRpcError('invalid_params', 'width is the width of a box, in pixels')
      break
    case 'bots.chat.react':
      if (!text(p.messageId, 200)) throw new DomainRpcError('invalid_params', 'A message id is required')
      // One emoji (a flag or a family is several code points), or null to remove it.
      if (p.emoji !== null && !isReaction(p.emoji)) throw new DomainRpcError('invalid_params', 'The reaction is one emoji, or null')
      break
    case 'bots.chat.heard':
      if (!heardPartsOf(p.parts)) throw new DomainRpcError('invalid_params', 'parts say what was not heard of a reply')
      break
    case 'bots.chat.voiceAnswer':
      if (!isVoiceAskId(p.askId) || !voiceValuesOf(p.values)) throw new DomainRpcError('invalid_params', 'values are the voice chat settings of the device')
      break
    case 'bots.settings.undo':
      if (!text(p.messageId, 200)) throw new DomainRpcError('invalid_params', 'A message id is required')
      break
    case 'bots.asks.answer':
      if (typeof p.askId !== 'string' || !ASK_ID.test(p.askId)) throw new DomainRpcError('invalid_params', 'An ask id is required')
      if (!BOT_ASK_ANSWERS.includes(p.answer as BotAskAnswer)) throw new DomainRpcError('invalid_params', 'The answer must be allow, allow_once or not_now')
      break
    case 'bots.chainHold.answer':
      if (!text(p.holdId, 100) || (p.answer !== 'continue' && p.answer !== 'stop')) throw new DomainRpcError('invalid_params', 'Name the held batch and Continue or Stop.')
      break
    case 'bots.actions.answer':
      if (!text(p.actionId, 100) || !text(p.digest, 64) || (p.answer !== 'send' && p.answer !== 'not_now')) throw new DomainRpcError('invalid_params', 'Name the held action, its digest and Send or Not now.')
      break
    case 'bots.questions.skip':
      if (typeof p.questionId !== 'string' || !QUESTION_ID.test(p.questionId)) throw new DomainRpcError('invalid_params', 'A question id is required')
      break
    case 'bots.questions.answer':
      if (typeof p.questionId !== 'string' || !QUESTION_ID.test(p.questionId)) throw new DomainRpcError('invalid_params', 'A question id is required')
      // One of: a tap, which names one answer; a card's answers, together, one per question; the owner's own words.
      if ([p.choice, p.text, p.answers].filter((given) => given !== undefined).length !== 1) throw new DomainRpcError('invalid_params', 'Give one of choice, text and answers')
      if (p.answers !== undefined ? !cardAnswersShaped(p.answers, MAX_BOT_CHAT_TEXT) : p.text !== undefined ? !text(p.text, MAX_BOT_CHAT_TEXT) : !text(p.choice, MAX_CHOICE_LABEL_CHARS))
        throw new DomainRpcError('invalid_params', p.text !== undefined ? 'The answer is empty or too long' : 'The choice is one of the question\'s answers')
      break
    case 'bots.permissions.set':
      if (typeof p.enabled !== 'boolean') throw new DomainRpcError('invalid_params', 'enabled must be true or false')
      // Same permission id as Remove.
    case 'bots.permissions.revoke':
      if (!text(p.permissionId, 4096)) throw new DomainRpcError('invalid_params', 'A permission id is required')
      break
    case 'bots.schedules.add': {
      const when = p.when as { kind?: unknown; minutes?: unknown; expr?: unknown } | null
      const ok = when && typeof when === 'object' && !Array.isArray(when) && (
        (when.kind === 'interval' && Object.keys(when).every((key) => key === 'kind' || key === 'minutes') && whole(when.minutes, 1)) ||
        (when.kind === 'cron' && Object.keys(when).every((key) => key === 'kind' || key === 'expr') && text(when.expr, 128)))
      if (!ok) throw new DomainRpcError('invalid_params', 'When is every N minutes or a five-field cron')
      if (!text(p.prompt, MAX_BOT_CHAT_TEXT)) throw new DomainRpcError('invalid_params', 'Say what the bot should do')
      if (p.model !== undefined && !text(p.model, MAX_BOT_MODEL_CHARS)) throw new DomainRpcError('invalid_params', MODEL_NAME_TEXT)
      break
    }
    case 'bots.schedules.setPaused':
      if (typeof p.paused !== 'boolean') throw new DomainRpcError('invalid_params', 'paused must be true or false')
    // falls through: it names a schedule too
    case 'bots.schedules.remove':
      if (typeof p.scheduleId !== 'string' || !SCHEDULE_ID.test(p.scheduleId)) throw new DomainRpcError('invalid_params', 'A schedule id is required')
      break
    case 'bots.memory.list':
      if (p.history !== undefined && typeof p.history !== 'boolean') throw new DomainRpcError('invalid_params', 'history must be true or false')
      break
    case 'bots.memory.forget':
      if (!text(p.id, 64)) throw new DomainRpcError('invalid_params', 'A memory id is required')
      break
    case 'bots.memory.edit':
      if (!text(p.id, 64)) throw new DomainRpcError('invalid_params', 'A memory id is required')
      if (!text(p.text, MAX_BOT_CHAT_TEXT)) throw new DomainRpcError('invalid_params', 'Write what it should remember.')
      break
    case 'bots.memory.export':
      if (!text(p.dir, 4096) || !isAbsolutePath(p.dir)) throw new DomainRpcError('invalid_params', 'The folder must be a full path')
      break
    case 'bots.memory.wipe':
      if (p.keep !== undefined && p.keep !== 'saved') throw new DomainRpcError('invalid_params', 'keep is saved, or left out')
      break
    case 'bots.sandbox.get':
      if (p.recheck !== undefined && typeof p.recheck !== 'boolean') throw new DomainRpcError('invalid_params', 'recheck must be true or false')
      break
    case 'bots.fileAccess.set': {
      const problem = fileAccessChangeProblem(p.change)
      if (problem) throw new DomainRpcError('invalid_params', problem)
      if (!(Number.isInteger(p.expectedRevision) && (p.expectedRevision as number) >= 0)) throw new DomainRpcError('invalid_params', 'expectedRevision is a revision number')
      if (p.askId !== undefined && !text(p.askId, 200)) throw new DomainRpcError('invalid_params', 'askId is an ask id')
      break
    }
    case 'bots.sandbox.set':
      if (p.sandbox !== undefined && p.sandbox !== 'on' && p.sandbox !== 'off') throw new DomainRpcError('invalid_params', 'sandbox is on or off')
      if (p.network !== undefined && !(isBotSandboxNetwork(p.network) && Object.keys(p.network as object).length === 1)) throw new DomainRpcError('invalid_params', 'network is { kind: blocked }, { kind: public } or { kind: direct }')
      if (p.expectedRevision !== undefined && !(Number.isInteger(p.expectedRevision) && (p.expectedRevision as number) >= 1)) throw new DomainRpcError('invalid_params', 'expectedRevision is a revision number')
      if (p.removeAllowance !== undefined && !(typeof p.removeAllowance === 'string' && p.removeAllowance.length > 0 && p.removeAllowance.length <= 200)) throw new DomainRpcError('invalid_params', 'removeAllowance is an allowance id')
      if (p.servers !== undefined && !isBotSandboxServers(p.servers)) throw new DomainRpcError('invalid_params', 'servers is inside or ask')
      if (p.sandbox === undefined && p.network === undefined && p.servers === undefined && p.removeAllowance === undefined) throw new DomainRpcError('invalid_params', 'Give sandbox, network, servers or removeAllowance')
      break
    // `/secform`: the names in `fields`, their values apart in `values`, as many of each. The values themselves are checked
    // where they are kept (`SecretShares`), in words that never repeat them.
    case 'bots.secrets.share':
      if (!Array.isArray(p.fields) || !Array.isArray(p.values) || p.fields.length === 0 || p.fields.length !== p.values.length || p.fields.length > SECFORM_MAX_FIELDS)
        throw new DomainRpcError('invalid_params', 'Fill in the form again.')
      if (typeof p.expiry !== 'string') throw new DomainRpcError('invalid_params', 'Choose when it expires.')
      if (p.singleUse !== undefined && typeof p.singleUse !== 'boolean') throw new DomainRpcError('invalid_params', 'singleUse is true or false')
      break
    case 'bots.secrets.revoke':
      if (!text(p.shareId, 256)) throw new DomainRpcError('invalid_params', 'A share id is required')
      break
    // The value's own checks run where it is kept (`SecretRequests`), in words that never repeat it.
    case 'bots.secrets.requests.answer':
    case 'bots.secrets.requests.useSaved':
    case 'bots.secrets.requests.decline':
      if (!text(p.requestId, 256)) throw new DomainRpcError('invalid_params', 'A request id is required')
      break
    case 'bots.sandbox.forward': {
      const problem = forwardChangeProblem(p.change)
      if (problem) throw new DomainRpcError('invalid_params', problem)
      if (!(Number.isInteger(p.expectedRevision) && (p.expectedRevision as number) >= 1)) throw new DomainRpcError('invalid_params', 'expectedRevision is a revision number')
      if (p.askId !== undefined && !text(p.askId, 200)) throw new DomainRpcError('invalid_params', 'askId is an ask id')
      break
    }
    case 'bots.sandbox.launch':
      if (typeof p.launchId !== 'string' || !p.launchId || p.launchId.length > 200) throw new DomainRpcError('invalid_params', "launchId is the kept command's id")
      if (!BOT_SANDBOX_LAUNCH_ANSWERS.includes(p.answer as BotSandboxLaunchAnswer)) throw new DomainRpcError('invalid_params', 'answer is allow_once or keep_allowing')
      if (!(Number.isInteger(p.expectedRevision) && (p.expectedRevision as number) >= 1)) throw new DomainRpcError('invalid_params', 'expectedRevision is a revision number')
      break
    // The service checks the name and the description in plain words; this keeps a payload of the wrong shape out.
    case 'bots.model.setCustom':
      if (!text(p.name, 64)) throw new DomainRpcError('invalid_params', 'A slot needs a name')
      if (p.pick === undefined) throw new DomainRpcError('invalid_params', 'Give the pick, or null')
      if (p.pick !== null) {
        const problem = modelPickProblem(p.pick, { client: true })
        if (problem) throw new DomainRpcError('invalid_params', problem)
      }
      if (p.description !== undefined && (typeof p.description !== 'string' || p.description.length > MAX_BOT_CUSTOM_SLOT_DESCRIPTION * 4))
        throw new DomainRpcError('invalid_params', `Say what the slot is for in at most ${MAX_BOT_CUSTOM_SLOT_DESCRIPTION} characters`)
      break
    default:
      break
  }
  return p
}

async function handle(method: BotsPersonalV2Method, p: Params, bots: BotChatService): Promise<unknown> {
  const botId = p.botId as string
  switch (method) {
    case 'bots.personal.list': return bots.list()
    case 'bots.private.set': return bots.setPrivate(p.botId as string, p.private as boolean)
    case 'bots.offers.set': return bots.setOffers(p.botId as string, p.open as boolean)
    case 'bots.create': return bots.create({ starter: 'local', look: p.look as BotLook, ...(typeof p.name === 'string' && p.name.trim() ? { name: p.name } : {}), description: p.description as string, clientRequestId: p.clientRequestId as string, ...(p.slots !== undefined ? { slots: p.slots as BotModelSlots } : {}), ...(p.image !== undefined ? { image: p.image as BotModelPick } : {}), ...(p.sandbox !== undefined ? { sandbox: p.sandbox as NewBotSandbox } : {}), ...(p.extensions !== undefined ? { extensions: p.extensions as string[] } : {}) })
    case 'bots.get': return bots.get(botId)
    case 'bots.update': return bots.update(botId, { ...(p.name !== undefined ? { name: p.name as string } : {}), ...(p.look !== undefined ? { look: p.look as BotLook } : {}), ...(p.description !== undefined ? { description: p.description as string | null } : {}) })
    case 'bots.systemInstructions.get': return bots.systemInstructionsGet(botId)
    case 'bots.systemInstructions.set': return bots.systemInstructionsSet(botId, p.text as string | null, typeof p.expectedRevision === 'string' ? p.expectedRevision : undefined)
    case 'bots.sandbox.get': return bots.sandboxGet(botId, p.recheck === true)
    case 'bots.sandbox.set': return bots.sandboxSet(botId, { ...(p.sandbox !== undefined ? { sandbox: p.sandbox as 'on' | 'off' } : {}), ...(p.network !== undefined ? { network: p.network as BotSandboxNetwork } : {}), ...(p.servers !== undefined ? { servers: p.servers as BotSandboxServers } : {}), ...(p.removeAllowance !== undefined ? { removeAllowance: p.removeAllowance as string } : {}), ...(p.expectedRevision !== undefined ? { expectedRevision: p.expectedRevision as number } : {}) })
    case 'bots.sandbox.forward': return bots.sandboxForward(botId, p.change as BotForwardChange, p.expectedRevision as number, typeof p.askId === 'string' ? p.askId : undefined)
    case 'bots.sandbox.install': return bots.sandboxInstall(botId, typeof p.entry === 'string' ? p.entry : undefined)
    case 'bots.fileAccess.get': return bots.fileAccessGet(botId)
    case 'bots.fileAccess.set': return bots.fileAccessSet(botId, p.change as BotFileAccessChange, p.expectedRevision as number, typeof p.askId === 'string' ? p.askId : undefined)
    case 'bots.sandbox.launch': return bots.sandboxLaunch(botId, p.launchId as string, p.answer as BotSandboxLaunchAnswer, p.expectedRevision as number)
    case 'bots.secrets.share': return bots.secretsShare(botId, { fields: p.fields, values: p.values, expiry: p.expiry, singleUse: p.singleUse })
    case 'bots.secrets.list': return bots.secretsList(botId)
    case 'bots.secrets.revoke': return bots.secretsRevoke(botId, p.shareId as string)
    case 'bots.secrets.requests.list': return bots.secretRequestsList(botId)
    case 'bots.secrets.requests.answer': return bots.secretRequestsAnswer(botId, p.requestId as string, { value: p.value, keep: p.keep })
    case 'bots.secrets.requests.useSaved': return bots.secretRequestsAnswer(botId, p.requestId as string, 'use_saved')
    case 'bots.secrets.requests.decline': return bots.secretRequestsAnswer(botId, p.requestId as string, 'decline')
    case 'bots.personal.pause': return bots.pause(botId)
    case 'bots.personal.resume': return bots.resume(botId)
    case 'bots.delete': return bots.delete(botId, 'local')
    case 'bots.chat.list': return bots.chatListShown(botId, { ...(p.beforeSeq !== undefined ? { beforeSeq: p.beforeSeq as number } : {}), ...(p.limit !== undefined ? { limit: p.limit as number } : {}) })
    case 'bots.chat.send': return bots.chatAccept({ botId, text: p.text as string, ...(p.attachments ? { attachments: p.attachments as BotChatAttachment[] } : {}), clientRequestId: p.clientRequestId as string, ...(typeof p.replyTo === 'string' ? { replyTo: p.replyTo } : {}), ...(p.spoken === true ? { spoken: true } : {}), ...(p.quotes ? { quotes: p.quotes as SentQuoteSource[] } : {}) })
    case 'bots.chat.stop': return bots.chatStop(botId, typeof p.activationId === 'string' ? p.activationId : undefined, 'local')
    case 'bots.chat.retry': return bots.chatRetry(botId)
    case 'bots.work.stop': return bots.workStop(botId, p.workId as string, 'local')
    case 'bots.browser.resumeAsk': return bots.resumeBrowserAsk(botId, p.workId as string, p.askId as string)
    case 'bots.reminders.snooze': return bots.reminderSnooze(botId, p.messageId as string, p.choice as import('../../shared/bots/personal/chat').BotSnoozeChoice, 'local')
    case 'bots.reminders.cancel': return bots.reminderCancel(botId, p.reminderId as string)
    case 'bots.reminders.restore': return bots.reminderRestore(botId, p.reminderId as string)
    case 'bots.chat.markRead': return bots.markRead(botId, p.seq as number)
    case 'bots.chat.typing': return bots.typing(botId)
    case 'bots.chat.bringUp': return bots.bringUp(botId, p.messageId as string | undefined)
    case 'bots.chat.react': return bots.react(botId, p.messageId as string, p.emoji as string | null)
    case 'bots.chat.heard': return bots.noteHeard(botId, heardPartsOf(p.parts)!)
    case 'bots.chat.voiceAnswer': return bots.voiceAnswer(botId, p.askId as string, voiceValuesOf(p.values)!)
    case 'bots.settings.undo': return bots.undoSettings(botId, p.messageId as string)
    case 'bots.chat.webPicture': return bots.webPicture(botId, p.messageId as string, p.src as string, (p.offset as number | undefined) ?? 0, BOT_WEB_PICTURE_PIECE_BYTES, p.width as number | undefined)
    case 'bots.asks.answer': return bots.answer(botId, p.askId as string, p.answer as BotAskAnswer)
    case 'bots.chainHold.answer': return bots.answerChainHold(botId, p.holdId as string, p.answer as 'continue' | 'stop')
    case 'bots.actions.answer': return bots.answerAction({ forBot: botId, actionId: p.actionId as string, digest: p.digest as string, answer: p.answer as 'send' | 'not_now' })
    case 'bots.questions.answer': return bots.answerQuestion({ botId, questionId: p.questionId as string, ...(p.answers !== undefined ? { answers: p.answers as BotCardAnswer[] } : p.text !== undefined ? { text: p.text as string } : { choice: p.choice as string }), clientRequestId: p.clientRequestId as string })
    case 'bots.questions.skip': return bots.skipQuestion({ botId, questionId: p.questionId as string })
    case 'bots.permissions.set': return bots.setPermission(botId, p.permissionId as string, p.enabled as boolean)
    case 'bots.permissions.revoke': return bots.revokePermission(botId, p.permissionId as string)
    case 'bots.schedules.add': return bots.addSchedule(botId, p.when as BotSchedule['when'], p.prompt as string, typeof p.model === 'string' ? p.model : undefined)
    case 'bots.model.get': return bots.modelGet(botId)
    case 'bots.model.choices': return bots.modelChoices()
    case 'bots.reach.list': return bots.reachList(botId)
    case 'bots.model.setSlots': return bots.modelSlotsSet(botId, p.slots as Partial<BotModelSlots>)
    case 'bots.model.setImage': return bots.modelImageSet(botId, p.pick as BotModelPick | null)
    case 'bots.model.setCustom': return bots.modelCustomSet(botId, p.name as string, p.pick as BotModelPick | null, typeof p.description === 'string' ? p.description : undefined)
    case 'bots.chat.clear': return bots.chatClear(botId, 'local')
    case 'bots.memory.wipe': return bots.memoryWipe(botId, p.keep === 'saved' ? 'saved' : undefined, 'local')
    case 'bots.reset': return bots.reset(botId, 'local')
    case 'bots.facePicture.save': return bots.facePictureSave(botId, p.key as string, Buffer.from(p.png as string, 'base64'))
    case 'bots.schedules.remove': return bots.removeSchedule(botId, p.scheduleId as string)
    case 'bots.schedules.setPaused': return bots.setSchedulePaused(botId, p.scheduleId as string, p.paused as boolean, 'local')
    // WP6's handlers, over the profile's memory (their own checks: an entry id like m12, a folder that exists).
    case 'bots.memory.list':
    case 'bots.memory.forget':
    case 'bots.memory.edit':
    case 'bots.memory.export':
      return botMemoryMethods(bots.memoryFor(botId))[method](p)
  }
}

/**
 * Letting an automation call a tool without asking (a `let_alone` ask) is a person's answer: from this computer's window
 * (or a phone, through Bridge), never from its command line, which an agent here can run.
 */
function assertLetAloneCaller(bots: BotChatService, p: Record<string, unknown>, connection: HandlerContext['connection']): void {
  let kind: string | undefined
  try {
    kind = bots.askKind(p.botId as string, p.askId as string)
  } catch {
    return // An ask that is gone is refused by the answer itself.
  }
  if (kind === 'let_alone' && (connection?.clientType !== 'gui' || connection.bridgeCaller))
    throw new DomainRpcError('forbidden', 'Answer this in the Mousse window.')
}

/** Bind once before server seal. The bots come from the daemon's admitted profile, never a client path. */
export function registerPersonalBotMethods(domains: DomainHandlerRegistry, botsForProfile: (profileId: string) => BotChatService | null | undefined | Promise<BotChatService | null | undefined>): void {
  for (const method of localBotMethods()) {
    const { capability } = localBotMethod(method)
    domains.register({
      method, refs: BOT_METHODS[method].refs,
      scope: 'profile',
      capability,
      validate: (params) => validate(method, params),
      async handle(_context, params, binding) {
        // A few are a person's at this computer's window alone (`BOT_METHODS`' `only`): Allow on a permission, letting
        // bots go on messaging each other (issue #1443), and the window's drawing of the bot's face.
        assertLocalCaller(method, _context.connection)
        try {
          const bots = await botsForProfile(binding!.profileId)
          // The profile's bots.db could not be opened: bots are unavailable, nothing else is affected.
          if (!bots) throw new DomainRpcError('bots_unavailable', 'Bots are unavailable in this profile: their data could not be opened.')
          if (method === 'bots.asks.answer') assertLetAloneCaller(bots, params as Record<string, unknown>, _context.connection)
          return await handle(method, params, bots)
        } catch (error) {
          if (error instanceof BotEngineError) throw new DomainRpcError(error.code, error.message, error.details)
          if (error instanceof BotDefinitionError) throw new DomainRpcError(error.code, error.message)
          throw error
        }
      }
    })
  }
}
