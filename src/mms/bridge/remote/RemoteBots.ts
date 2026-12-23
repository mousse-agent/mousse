import { parseBrowserHostInput, type BrowserHostInput } from '../../../shared/browserHostTransport'
import { botBrowserControl, botBrowserView, type BotBrowserSource } from './botBrowser'
import {
  isHoldId,
  isRequestId,
  isWatchId,
  legacyHoldRequest,
  legacySentInputs,
  legacyTabRequest,
  type LegacyBotBrowsers,
  type LegacyHoldRequest,
  type LegacySent,
  type LegacyTabRequest
} from './legacyBotBrowser'
import { botActionRefusalText, isBotActionRefusalCode } from '../../../shared/bots/personal/actionRefusal'
import { GUARDRAIL_RANGES } from '../../../shared/settings'
import { MAX_RELAY_NEWS_QUESTIONS } from '../../../shared/bots/personal/botMessages'
import { BOT_OFFERS_REPORTED, MAX_OFFER_TO_CHARS, isBotOfferOutcome, isOfferId, isOffersTaken, isRunToken, offerCardFor, type BotOfferOutcome } from '../../../shared/bots/personal/offers'
import { NetError, stageRefusalText, isBlobId, isId, type BlobId, type NodeCapability, type NodeId } from '../../../shared/net'
import { isSendId, isStageId, type RoutedReply } from '../../../shared/bridge/routed'
import type { RoutedStaging } from '../routed/staging'
import { launchedActive, type BotChatCard, type BotChatMessage, type BotDetail, type BotError, type BotSummary } from '../../../shared/bots/personal/chat'
import { plainCards } from '../../../shared/bots/personal/cards'
import { presenceWithThreads } from '../../../shared/bots/personal/presence'
import { isQualifiedId } from '../../../shared/threadRef'
import { managingLine } from '../../bots/chat/projection'
import { MAX_BOT_CUSTOM_SLOT_DESCRIPTION, MAX_BOT_DESCRIPTION_CHARS, MAX_BOT_MODEL_CHARS, MAX_BOT_NAME_CHARS, MAX_BOT_SYSTEM_TEXT_BYTES, type BotSchedule } from '../../../shared/bots/personal/definition'
import { cardAnswersShaped, MAX_CHOICE_LABEL_CHARS, type BotCardAnswer } from '../../../shared/bots/personal/questions'
import type { BotLook } from '../../../shared/bots/personal/look'
import { BOT_ASK_ANSWERS, MAX_BOT_CHAT_ATTACHMENTS, MAX_BOT_CHAT_PAGE, MAX_REMOTE_BOT_CHAT_BYTES, type BotAskAnswer, type BotRunsOnChoices, type BotsPersonalV2Api } from '../../../shared/bots/personal/methods'
import { BOT_PERSON_KEY, REMOTE_BOT_METHOD_NAMES, remoteBotLevel, remoteBotMethod, type RemoteBotMethod } from '../../../shared/bots/personal/methodTable'
import { BOT_SANDBOX_LAUNCH_ANSWERS, isBotSandboxNetwork, isNewBotSandbox, type BotSandboxLaunchAnswer, type BotSandboxNetwork, type NewBotSandbox } from '../../../shared/bots/personal/sandbox'
import { fileAccessChangeProblem, type BotFileAccessChange } from '../../../shared/bots/personal/fileAccess'
import { forwardChangeProblem, isBotSandboxServers, isBotSettingRefusalReason, type BotForwardChange, type BotSandboxServers } from '../../../shared/bots/personal/localServers'
import { botLevelReaches, type BotLevel } from '../../../shared/net/local'
import { BOT_FULL_TRUST_PERMISSION } from '../../../shared/bots/personal/manifest'
import type { BotChatService } from '../../bots/chat/BotChatService'
import type { RpcContext, RpcMethod } from '../../net/contracts'
import { RpcRefusal } from '../../net/sync/rpcDispatcher'
import { BotCreateModelRefused, BotEngineError, BotFileAccessRefusal } from '../../bots/activation/BotEngine'
import { isStricter, type PermissionMode } from '../../../shared/permissionMode'
import { canonicalJson } from '../../net/sync/codec'
import { isBotId } from '../../bots/definitions/BotDefinitionStore'
import { isReaction } from '../../bots/registerMethods'
import type { BotReachPort } from '../../protocol/botReachPort'
import { BOT_DEVICES_REFUSALS, MAX_BOT_DEVICES, REMOTE_BOT_REACH, accessWithDevice, botDeviceAccessProblem, devicesShown, listedDevicesProblem, botDeviceAllowed, copyOfAccess, devicesNamed, type BotDeviceAccess, type BotDevicesRefusal, type BotDeviceChoice, type BotDevicesView } from '../../../shared/bots/personal/deviceAccess'
import { modelPickProblem, modelRowsProblem } from '../../../shared/bots/personal/modelSlots'
import type { BotModelPick, BotModelSlots } from '../../../shared/bots/personal/definition'
import { botDevicesView, type BotDevicesSource } from '../../bots/deviceMethods'
import { BOT_FILE_MAX_WIDTH, BOT_FILE_MIN_WIDTH, BOT_STAGE_PART_BYTES, REMOTE_BOT_FILE_BYTES, REMOTE_BOT_FILE_PAGE_BYTES, REMOTE_BOT_LARGE_FILE_BYTES, REMOTE_BOT_SENT_FILE_BYTES, isBotFileRef, isBotFolderRef, isBotStageId, isShownFileRef, parseShownFileRef, shownFileRef } from '../../../shared/bots/personal/remoteFiles'
import { WEB_PICTURE_MAX_BYTES } from '../../net-public/publicImageFetch'
import { botFileRef, devicePictureFiles, listBotFolder, openBotFileWhole, openInside, openShownPictureWhole, readBotFilePage, readShownPicture, remoteFileType, sniffImage, type WholeBotFile } from './botFiles'
import { shownInOwnWords, type ShowingMessage } from '../../bots/chat/messagePictures'
import type { PictureInfo } from '../../../shared/pictureInfo'
import { webImageAddress } from '../../../shared/replyImages'
import { SECFORM_MAX_FIELDS } from '../../../shared/secform'
import { pictureInfos, pictureThumbs } from '../../pictures/PictureInfos'
import type { PictureThumbs } from '../../pictures/PictureThumbs'
import type { BotStaging } from './botStaging'
import { BOT_SETUP_REFUSALS, isBotSetupRefusal } from '../../bots/setupRefusals'
import { remoteSaveFolder } from './remoteFolders'
import type { FolderRuleEnvironment } from '../../files/sensitiveFolders'
import { appletJsonBytes, type AppletBundle, type AppletReference } from '../../../shared/applets'
import {
  REMOTE_APPLET_PAGE_BYTES,
  REMOTE_APPLET_SAVE_BYTES,
  REMOTE_APPLET_SOURCE_BYTES,
  REMOTE_APPLET_STATE_BYTES,
  isAppletId,
  type RemoteAppletPage,
  type RemoteAppletStatePage
} from '../../../shared/bots/personal/remoteApplets'
import { createHash } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import {
  BOT_TRANSFER_CHUNK_BYTES,
  BOT_TRANSFER_MAX_BUNDLE_BYTES,
  BOT_TRANSFER_MAX_FILES,
  BOT_TRANSFER_MAX_FILE_BYTES,
  isBotTransferFilePath,
  isBotTransferId
} from '../../../shared/bots/personal/transfer'

/**
 * The personal-bot methods of the user's other devices (phones and other computers): a bot's chat and its files both
 * ways, its asks, its pause, what it remembers and the rest of About, and a new bot. Deny-default like
 * `BRIDGE_REMOTE_METHODS`; each one calls the same `BotChatService` method the desktop's `bots.*` handler calls, with
 * the same params (files sent with the message, `bots.send.open` and `sent`, or ahead of it with `bots.stage`, in place of
 * `attachments`, which name files on this computer)
 * and results. No result carries a path on this computer, and only Runs on's rows (at Full) name its entries and
 * models, as About shows them. Which methods these are, their keys and their levels are the `remote` rows of
 * `BOT_METHODS` (`shared/bots/personal/methodTable.ts`).
 *
 * What a device may do with which bot (`docs/bots.md`, Bot access per device) is checked in `remoteBotMethods`'s one
 * wrapper, so a method added here later is held to it too: a device at Off is refused every one, a device at Use every
 * row that needs Full, and a bot whose Devices choice leaves the device out answers exactly as a bot that is not there.
 */
export const REMOTE_BOT_METHODS: Readonly<Record<RemoteBotMethod, { capability: NodeCapability; mutating: boolean }>> = Object.freeze(
  Object.fromEntries(REMOTE_BOT_METHOD_NAMES.map((name) => {
    const { capability, mutating } = remoteBotMethod(name)
    return [name, { capability, mutating }]
  })) as Record<RemoteBotMethod, { capability: NodeCapability; mutating: boolean }>
)
export type { RemoteBotMethod }

/**
 * The bot streams another device opens here, each for itself: the feed of the bots it reaches and one bot's chat. Both
 * stand apart from thread sharing; `remoteBotMethods`' gate admits them by the bot level and each bot's Devices.
 */
export const BOT_STREAM_METHODS: Readonly<Record<'bridge.bots.open' | 'bridge.bot.open', { capability: NodeCapability; mutating: false }>> = Object.freeze({
  'bridge.bots.open': { capability: 'read', mutating: false },
  'bridge.bot.open': { capability: 'read', mutating: false }
})

/** What a bot stream's open answers: the stream, where it is now, and the `threadId` its records carry. */
export interface RemoteBotStreamOpened {
  descriptor: unknown
  head: { epoch: number; seq: number }
  kind: 'bots' | 'bot'
  subject: string
}

/**
 * The version of each method above that this computer accepts, as `net.info` reports it (`bots`), so a device sends only
 * keys this computer knows: an older one refuses any other key. 2 for `bots.create`: `reach` (`RemoteBotReach`), which
 * this computer takes as `home_and_maker` whatever it says. An older computer reports none, and a device offers no
 * choice of reach for a bot it makes there.
 */
export function remoteBotVersions(): Record<RemoteBotMethod, number> {
  const out = {} as Record<RemoteBotMethod, number>
  for (const name of REMOTE_BOT_METHOD_NAMES) out[name] = remoteBotMethod(name).version ?? 1
  return out
}

/** The profile's bots, as the remote methods use them. */
export type RemoteBotsPort = BotChatService

const BOT_SEND_METHOD = 'bots.chat.send:'
/**
 * The method a send of a message's files to a bot is opened for (`bots.send.open`), as the routed staging keeps it: the
 * chat of that one bot. Only a `bots.chat.send` naming that bot, from the device that opened the send, takes its files;
 * no thread call can, since `routed.send.open` opens sends for routed rows alone.
 */
export const botSendMethod = (botId: string): string => `${BOT_SEND_METHOD}${botId}`
/** The bot whose chat a send was opened for (`botSendMethod`); undefined for a send of a thread call. */
export function botOfSendMethod(method: string): string | undefined {
  const botId = method.startsWith(BOT_SEND_METHOD) ? method.slice(BOT_SEND_METHOD.length) : undefined
  return botId !== undefined && isBotId(botId) ? botId : undefined
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/
const ASK_ID = /^esc_[0-9a-f-]{36}$/
const QUESTION_ID = /^q_[0-9a-f-]{36}$/
const WORK_ID = /^act_[0-9a-f-]{36}$/
const REMINDER_ID = /^rem_[0-9a-f-]{36}$/
const SCHEDULE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const MEMORY_ID = /^m[0-9]{1,12}$/
/** An entry's version as the owner saw it: `m12`, or `m12v2`. */
const MEMORY_REF = /^m[0-9]{1,12}(?:v[0-9]{1,9})?$/
/** The store refuses words over its own limit; this keeps a huge payload out. */
const MAX_MEMORY_EDIT = 4096
const LOOK_KEYS = new Set(['colour', 'accessory', 'kind', 'eyes', 'eyeColour'])
/**
 * A remote message, in bytes. The desktop's limit is 64K characters; a remote one is smaller so the message the
 * send returns stays within one RPC reply. The sending window checks the same limit (`MAX_REMOTE_BOT_CHAT_BYTES`).
 */
export const REMOTE_BOT_MESSAGE_BYTES = MAX_REMOTE_BOT_CHAT_BYTES
/** A read's result stays below one RPC reply (63 KiB); older messages are left for the next page. */
const RESULT_BYTES = 56 * 1024
/** The largest image another device may read from a bot's chat with `bots.chat.attachment`. */
export const REMOTE_BOT_IMAGE_BYTES = 1536 * 1024
/** One part of an image: 40 KiB, under 55 KiB as base64, so a part fits one reply. */
export const REMOTE_BOT_IMAGE_PART_BYTES = 40 * 1024
/** A staged part as base64: `BOT_STAGE_PART_BYTES` of bytes, rounded up to whole groups of four. */
const STAGE_PART_B64 = Math.ceil(BOT_STAGE_PART_BYTES / 3) * 4
/** A transfer chunk as base64: `BOT_TRANSFER_CHUNK_BYTES` of bytes, rounded up to whole groups of four. */
const TRANSFER_CHUNK_B64 = Math.ceil(BOT_TRANSFER_CHUNK_BYTES / 3) * 4
const SHA256_HEX = /^[a-f0-9]{64}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** A thread of the calling computer, by its own id there: never qualified. */
const THREAD_ID = /^[A-Za-z0-9_-]{1,200}$/
/** The most computers a thread's message names as having written its turn (`bots.threadMessage.send` `from`). */
const MAX_THREAD_MESSAGE_FROM = 8
/** A time as `Date.toISOString` writes it, as `bots.db` keeps times. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const text = (value: unknown, max: number): boolean =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max
const whole = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): boolean =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max

function lookOf(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const look = value as Record<string, unknown>
  return (
    Object.keys(look).every((key) => LOOK_KEYS.has(key)) &&
    text(look.colour, 40) &&
    text(look.accessory, 40) &&
    (look.kind === undefined || text(look.kind, 40)) &&
    (look.eyes === undefined || text(look.eyes, 40)) &&
    (look.eyeColour === undefined || text(look.eyeColour, 40))
  )
}

/** The Images row's pick, as a method takes it: an entry and a model, never a reasoning level. */
const imagePickOf = (value: unknown): boolean =>
  modelPickProblem(value, { client: true }) === undefined && (value as { effort?: unknown }).effort === undefined

/**
 * Rule 5: a grant that would let the bot use threads with full access needs Full access here, as setting a bot up at all
 * does (`botLevelOf`); checked again where it matters, whatever the level says. Only the reason crosses
 * the wire, and the device says it in its own words ("Allow this on <computer>.").
 */
const fullAccessNeeded = () => new NetError('forbidden', 'Allow this on the computer.', { details: { reason: 'full_access_needed' } })
/** An ask a person answers, here or on a phone (an automation let alone with a tool), asked by another computer. */
const onComputerOnly = () => new NetError('forbidden', 'Answer this on the computer.', { details: { reason: 'answer_on_computer' } })

/** Exact keys and bounded values; anything else is `bad_request`. */
/** A check that throws its own error: any refusal is `bad_request`. */
function checked(check: () => void): void {
  try {
    check()
  } catch {
    throw new NetError('bad_request')
  }
}

/** `/secform`'s rows: only a call the device's router marked as a window's (`BOT_PERSON_KEY`) is a person's. */
function secretsPerson(p: Record<string, unknown>): void {
  if (p[BOT_PERSON_KEY] !== 'person')
    throw new NetError('forbidden', 'Share secrets from a Mousse window.', { details: { reason: 'person_only' } })
}

/**
 * What the request ledger matches a retry of `name` on: its params without the keys that hold secret values (the row's
 * `secret`), so the ledger keeps not even a hash of a value. Absent for a row with none: all of them.
 */
export function remoteBotLedgerMatch(name: RemoteBotMethod): ((params: unknown) => unknown) | undefined {
  const secret = remoteBotMethod(name).secret
  if (!secret?.length) return undefined
  return (params) => (params && typeof params === 'object' && !Array.isArray(params) ? Object.fromEntries(Object.entries(params).filter(([key]) => !secret.includes(key))) : params)
}

/**
 * The most bytes a call's params may take. A message to a bot or a parent may be as long as the sending computer's
 * guardrail allows (`GUARDRAIL_RANGES.botMessageMaxChars.max` characters): up to 4 bytes each in UTF-8, more where JSON
 * escapes them, plus the sender and ids, so those two take 512 KiB; every other call 64 KiB.
 */
const MESSAGE_PARAMS_BYTES = 512 * 1024
const PARAMS_BYTES = 64 * 1024
const paramsBytesOf = (method: RemoteBotMethod): number =>
  method === 'bots.botMessage.send' || method === 'bots.threadMessage.send' || method === 'bots.botMessage.news' || method === 'bots.botMessage.carry' ? MESSAGE_PARAMS_BYTES : PARAMS_BYTES

/** What `parse` reads, or `bad_request` when it refuses. */
function parsedOrBad<T>(parse: () => T): T {
  try {
    return parse()
  } catch {
    throw new NetError('bad_request')
  }
}

export function validateRemoteBotParams(method: RemoteBotMethod, value: unknown): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Buffer.byteLength(canonicalJson(value)) > paramsBytesOf(method)
  )
    throw new NetError('bad_request')
  const p = value as Record<string, unknown>
  const { required, optional = [] } = remoteBotMethod(method)
  if (
    required.some((key) => !Object.hasOwn(p, key)) ||
    Object.keys(p).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw new NetError('bad_request')
  const ok = (check: boolean): void => {
    if (!check) throw new NetError('bad_request')
  }
  if (required.includes('botId')) ok(isBotId(p.botId))
  if (required.includes('clientRequestId'))
    ok(typeof p.clientRequestId === 'string' && REQUEST_ID.test(p.clientRequestId))
  switch (method) {
    case 'bots.browser.control':
      ok(typeof p.tabId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(p.tabId))
      // The pointer input is the old phone apps' alone (`bots.browser.send`); this row takes what it always took.
      if (p.op === 'input') {
        ok(parseBrowserHostInput(p.input) !== null && parseBrowserHostInput(p.input)!.kind !== 'pointer' && !Object.hasOwn(p, 'requestId'))
      } else if (p.op === 'resume') {
        ok(isRequestId(p.requestId) && !Object.hasOwn(p, 'input'))
      } else {
        ok((p.op === 'take' || p.op === 'release' || p.op === 'close') && !Object.hasOwn(p, 'input') && !Object.hasOwn(p, 'requestId'))
      }
      ok(whole(p.epoch, 1) && whole(p.documentVersion, 1))
      break
    case 'bots.browser.view':
      if (p.tabId !== undefined) ok(typeof p.tabId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(p.tabId))
      break
    // The rows of the phone apps released before the native browser, checked as they always were.
    case 'bots.browser.get':
      ok(p.viewId === undefined || isWatchId(p.viewId))
      break
    case 'bots.browser.hold':
      ok(isWatchId(p.viewId))
      p.request = parsedOrBad(() => legacyHoldRequest(p.request))
      break
    case 'bots.browser.send':
      ok(isWatchId(p.viewId) && isHoldId(p.holdId))
      p.inputs = parsedOrBad(() => legacySentInputs(p.inputs))
      break
    case 'bots.browser.tab':
      ok(isWatchId(p.viewId))
      p.request = parsedOrBad(() => legacyTabRequest(p.request))
      break
    case 'bots.browser.resume':
      ok(isWatchId(p.viewId) && isHoldId(p.holdId) && isRequestId(p.requestId))
      break
    case 'bots.chat.list':
      if (p.beforeSeq !== undefined) ok(whole(p.beforeSeq, 1))
      if (p.limit !== undefined) ok(whole(p.limit, 1, MAX_BOT_CHAT_PAGE))
      break
    case 'bots.chat.attachment':
      ok(text(p.messageId, 200))
      ok(whole(p.index, 0, MAX_BOT_CHAT_ATTACHMENTS - 1))
      // A picture drawn smaller (`width`) may come from a file up to `REMOTE_BOT_FILE_BYTES`, and its drawing be over
      // what the file itself may be; the part read checks the offset against what it reads.
      if (p.offset !== undefined) ok(whole(p.offset, 0, p.width !== undefined ? REMOTE_BOT_FILE_BYTES : REMOTE_BOT_IMAGE_BYTES))
      if (p.width !== undefined) ok(whole(p.width, BOT_FILE_MIN_WIDTH, BOT_FILE_MAX_WIDTH))
      break
    case 'bots.chat.webPicture':
      ok(text(p.messageId, 200) && text(p.src, 4096))
      if (p.offset !== undefined) ok(whole(p.offset, 0, WEB_PICTURE_MAX_BYTES))
      if (p.width !== undefined) ok(whole(p.width, BOT_FILE_MIN_WIDTH, BOT_FILE_MAX_WIDTH))
      break
    case 'bots.chat.file':
      ok(isBotFileRef(p.path))
      if (p.offset !== undefined) ok(whole(p.offset, 0, REMOTE_BOT_LARGE_FILE_BYTES))
      if (p.width !== undefined) ok(whole(p.width, BOT_FILE_MIN_WIDTH, BOT_FILE_MAX_WIDTH))
      if (p.describe !== undefined) ok(p.describe === true)
      break
    case 'bots.files.list':
      if (p.path !== undefined) ok(isBotFolderRef(p.path))
      break
    case 'bots.applets.get':
    case 'bots.applets.state.get':
    case 'bots.applets.state.save':
      ok(text(p.messageId, 200) && isAppletId(p.appletId) && isAppletId(p.revisionId))
      if (p.offset !== undefined) ok(whole(p.offset, 0, method === 'bots.applets.get' ? REMOTE_APPLET_SOURCE_BYTES : REMOTE_APPLET_STATE_BYTES))
      if (method === 'bots.applets.state.save') {
        let size: number
        try {
          size = appletJsonBytes(p.state)
        } catch {
          size = Infinity
        }
        if (size > REMOTE_APPLET_SAVE_BYTES)
          throw new NetError('too_large', 'This applet’s state is too large to save from another device.', { details: { reason: 'applet_state_too_large' } })
      }
      break
    case 'bots.stage': {
      ok(whole(p.offset, 0, REMOTE_BOT_LARGE_FILE_BYTES))
      ok(typeof p.dataB64 === 'string' && p.dataB64.length <= STAGE_PART_B64 && p.dataB64.length % 4 === 0 && BASE64.test(p.dataB64))
      const length = ((p.dataB64 as string).length / 4) * 3 - ((p.dataB64 as string).endsWith('==') ? 2 : (p.dataB64 as string).endsWith('=') ? 1 : 0)
      // Every part carries bytes, never more than one part's worth.
      ok(length >= 1 && length <= BOT_STAGE_PART_BYTES)
      // The first part names the file and its size, and is no longer than that size; each later one the file it adds to.
      if (p.stage === undefined) ok(p.offset === 0 && text(p.name, 255) && whole(p.size, 1, REMOTE_BOT_LARGE_FILE_BYTES) && length <= (p.size as number))
      else ok(isBotStageId(p.stage) && p.name === undefined && p.size === undefined)
      break
    }
    case 'bots.botMessage.send': {
      // The sending bot, its id there and its name; which turn in a row without the owner this one is.
      const from = p.from as Record<string, unknown> | null
      ok(!!from && typeof from === 'object' && !Array.isArray(from) && Object.keys(from).length === 3 && isBotId(from.botId) && text(from.name, MAX_BOT_NAME_CHARS) && whole(from.chain, 1, 1_000_000))
      // As long as the sending computer's guardrail allows (Settings → Agents → Guardrails), at most its range's top.
      ok(text(p.message, GUARDRAIL_RANGES.botMessageMaxChars.max))
      // Its id names the message's row there, as a message between bots of one computer does.
      ok(UUID.test(p.clientRequestId as string))
      if (p.since !== undefined) ok(typeof p.since === 'string' && ISO_TIME.test(p.since))
      // Whether a webhook's chain sent it: a sender at version 2 always says, an older one never does.
      if (p.webhookRooted !== undefined) ok(typeof p.webhookRooted === 'boolean')
      // The sender asks for replies through this computer's outbox (version 3): only ever true.
      if (p.replyChannel !== undefined) ok(p.replyChannel === true)
      break
    }
    case 'bots.botMessage.outboxOutcome':
      ok(typeof p.id === 'string' && UUID.test(p.id))
      ok(p.state === 'delivered' || p.state === 'refused' || p.state === 'not_here')
      if (p.name !== undefined) ok(p.state === 'delivered' && text(p.name, MAX_BOT_NAME_CHARS))
      break
    case 'bots.botMessage.carry': {
      // The sender as the carrying computer names it: a route id it gave it there, and its name; never its id or computer.
      const from = p.from as Record<string, unknown> | null
      ok(!!from && typeof from === 'object' && !Array.isArray(from) && Object.keys(from).sort().join() === 'name,route' && typeof from.route === 'string' && UUID.test(from.route) && text(from.name, MAX_BOT_NAME_CHARS))
      ok(p.kind === 'tag' || p.kind === 'bot' || p.kind === 'reply')
      // The message's id where it was written: a retry, or the same message from another computer, is one message.
      ok(UUID.test(p.clientRequestId as string))
      ok(text(p.text, GUARDRAIL_RANGES.botMessageMaxChars.max))
      // A reply names the message of the bot here it answers, which the same computer carried; nothing else does.
      if (p.kind === 'reply') ok(typeof p.replyTo === 'string' && UUID.test(p.replyTo))
      else ok(p.replyTo === undefined)
      break
    }
    case 'bots.botMessage.news': {
      // The bot of the calling computer the message went to, by its id and name there; the message; what it did.
      const from = p.from as Record<string, unknown> | null
      ok(!!from && typeof from === 'object' && !Array.isArray(from) && Object.keys(from).sort().join() === 'botId,name' && isBotId(from.botId) && text(from.name, MAX_BOT_NAME_CHARS))
      ok(UUID.test(p.messageId as string) && UUID.test(p.clientRequestId as string))
      ok(p.state === 'asks' || p.state === 'done')
      ok(typeof p.text === 'string' && p.text.length <= GUARDRAIL_RANGES.botMessageMaxChars.max)
      if (p.questions !== undefined) ok(Array.isArray(p.questions) && p.questions.length <= MAX_RELAY_NEWS_QUESTIONS && p.questions.every((question) => text(question, GUARDRAIL_RANGES.botMessageMaxChars.max)))
      break
    }
    case 'bots.threadMessage.send': {
      // The thread there, by its own id there and its title; the message, as long as `message_parent`'s.
      const thread = p.thread as Record<string, unknown> | null
      ok(!!thread && typeof thread === 'object' && !Array.isArray(thread) && Object.keys(thread).sort().join() === 'id,title' && typeof thread.id === 'string' && THREAD_ID.test(thread.id) && typeof thread.title === 'string' && thread.title.length <= 200)
      ok(text(p.message, GUARDRAIL_RANGES.botMessageMaxChars.max))
      ok(UUID.test(p.clientRequestId as string))
      // The other computers whose person wrote the turn: each a node, at most a few, none twice.
      if (p.from !== undefined) ok(Array.isArray(p.from) && p.from.length > 0 && p.from.length <= MAX_THREAD_MESSAGE_FROM && p.from.every((node) => isId('node', node)) && new Set(p.from).size === p.from.length)
      // Said only of a turn on a webhook request's chain, or one that computer can't follow back.
      if (p.webhookRooted !== undefined) ok(p.webhookRooted === true || p.webhookRooted === 'unknown')
      break
    }
    // A send of a message's files: its id, and each file's size and digest, in order. A file may be a long video: its bytes
    // are written to disk as they come, never held in memory. One over `REMOTE_BOT_SENT_FILE_BYTES` is refused before the
    // call is taken, as too large (`stage_too_large`), not here.
    case 'bots.send.open': {
      ok(isSendId(p.send))
      const items = p.items
      ok(
        Array.isArray(items) &&
          items.length > 0 &&
          items.length <= MAX_BOT_CHAT_ATTACHMENTS &&
          items.every((item: unknown) => {
            const file = (item && typeof item === 'object' && !Array.isArray(item) ? item : {}) as Record<string, unknown>
            return Object.keys(file).sort().join() === 'blob,size' && whole(file.size, 1, Number.MAX_SAFE_INTEGER) && isBlobId(file.blob)
          })
      )
      break
    }
    case 'bots.chat.send': {
      const staged = p.staged
      if (staged !== undefined)
        ok(Array.isArray(staged) && staged.length > 0 && staged.length <= MAX_BOT_CHAT_ATTACHMENTS && staged.every(isBotStageId) && new Set(staged).size === staged.length)
      // The files of a send, each named once with the name it gets here; never beside files sent ahead.
      const sent = p.sent
      if (sent !== undefined)
        ok(
          staged === undefined &&
            Array.isArray(sent) &&
            sent.length > 0 &&
            sent.length <= MAX_BOT_CHAT_ATTACHMENTS &&
            sent.every((item: unknown) => {
              const file = (item && typeof item === 'object' && !Array.isArray(item) ? item : {}) as Record<string, unknown>
              return Object.keys(file).sort().join() === 'name,stage' && isStageId(file.stage) && text(file.name, 255)
            }) &&
            new Set(sent.map((file: { stage: string }) => file.stage)).size === sent.length
        )
      // Files alone are a message too.
      ok(typeof p.text === 'string' && p.text.length <= REMOTE_BOT_MESSAGE_BYTES && Buffer.byteLength(p.text) <= REMOTE_BOT_MESSAGE_BYTES && (staged !== undefined || sent !== undefined || text(p.text, REMOTE_BOT_MESSAGE_BYTES)))
      if (p.replyTo !== undefined) ok(text(p.replyTo, 200))
      // The sending computer takes offered messages (its router's mark, version 3), and reports what becomes of them
      // (version 4); a message from the window that holds its chat grant carries its run token, with that mark only.
      if (p.offers !== undefined) ok(isOffersTaken(p.offers))
      if (p.run !== undefined) ok(p.offers === BOT_OFFERS_REPORTED && isRunToken(p.run))
      // A voice chat's message (version 5).
      if (p.spoken !== undefined) ok(p.spoken === true)
      // Which of the questions the message replied to asked together it answers (version 6).
      if (p.questionId !== undefined) ok(typeof p.questionId === 'string' && QUESTION_ID.test(p.questionId) && p.replyTo !== undefined)
      break
    }
    // What became of an offer, from the computer it is for (its router, never a window).
    case 'bots.offers.outcome':
      ok(isOfferId(p.offerId) && isBotOfferOutcome(p.state))
      if (p.to !== undefined) ok(p.state === 'delivered' && text(p.to, MAX_OFFER_TO_CHARS))
      break
    // A piece of work, or a background command (a watcher, `rem_…`): `/stop` and its line's Stop name either. The bot's
    // computer stops only one of the bot the call names (`BotEngine.stopWork`).
    case 'bots.work.stop':
      ok(typeof p.workId === 'string' && (WORK_ID.test(p.workId) || REMINDER_ID.test(p.workId)))
      break
    case 'bots.chat.markRead':
      ok(whole(p.seq, 0))
      break
    case 'bots.asks.answer':
      ok(typeof p.askId === 'string' && ASK_ID.test(p.askId))
      ok(BOT_ASK_ANSWERS.includes(p.answer as BotAskAnswer))
      break
    case 'bots.actions.answer':
      ok(text(p.actionId, 100) && text(p.digest, 64) && (p.answer === 'send' || p.answer === 'not_now'))
      break
    // A person's answer only: the device's router marks a window's call (`BOT_PERSON_KEY`), and nothing else is one.
    case 'bots.chainHold.answer':
      ok(text(p.holdId, 100) && (p.answer === 'continue' || p.answer === 'stop'))
      if (p[BOT_PERSON_KEY] !== 'person')
        throw new NetError('forbidden', 'Only a person at a Mousse window answers this.', { details: { reason: 'person_only' } })
      break
    // About → System instructions: a person at a Mousse window only, as for a held chain's answer.
    case 'bots.systemInstructions.set':
      ok(p.text === null || (typeof p.text === 'string' && p.text.length <= MAX_BOT_SYSTEM_TEXT_BYTES))
      if (p.expectedRevision !== undefined) ok(text(p.expectedRevision, 64))
    // falls through: both need the person
    case 'bots.systemInstructions.get':
      if (p[BOT_PERSON_KEY] !== 'person')
        throw new NetError('forbidden', 'Only a person at a Mousse window reads or edits this.', { details: { reason: 'person_only' } })
      break
    // About → Sandbox: a person at a Mousse window only, as for the system instructions.
    case 'bots.sandbox.set':
      if (p.sandbox !== undefined) ok(p.sandbox === 'on' || p.sandbox === 'off')
      if (p.network !== undefined) ok(isBotSandboxNetwork(p.network) && Object.keys(p.network as object).length === 1)
      if (p.removeAllowance !== undefined) ok(typeof p.removeAllowance === 'string' && p.removeAllowance.length > 0 && p.removeAllowance.length <= 200)
      if (p.servers !== undefined) ok(isBotSandboxServers(p.servers))
      if (p.expectedRevision !== undefined) ok(whole(p.expectedRevision, 1))
    // falls through: both need the person
    case 'bots.sandbox.install':
      if (p.entry !== undefined) ok(text(p.entry, 200))
      if (p[BOT_PERSON_KEY] !== 'person')
        throw new NetError('forbidden', "Only a person at a Mousse window changes a bot's command sandbox.", { details: { reason: 'person_only' } })
      break
    // A kept background command's Allow once or Keep allowing: the same person alone.
    case 'bots.sandbox.launch':
      ok(text(p.launchId, 200))
      ok(BOT_SANDBOX_LAUNCH_ANSWERS.includes(p.answer as BotSandboxLaunchAnswer))
      ok(whole(p.expectedRevision, 1))
      if (p[BOT_PERSON_KEY] !== 'person')
        throw new NetError('forbidden', "Only a person at a Mousse window lets a bot's kept command run.", { details: { reason: 'person_only' } })
      break
    // A server of the bot's sandbox opened to its owner, or closed: the same person alone.
    case 'bots.sandbox.forward':
      ok(forwardChangeProblem(p.change) === undefined)
      ok(whole(p.expectedRevision, 1))
      if (p.askId !== undefined) ok(text(p.askId, 200))
      if (p[BOT_PERSON_KEY] !== 'person')
        throw new NetError('forbidden', "Only a person at a Mousse window opens a bot's server.", { details: { reason: 'person_only' } })
      break
    case 'bots.sandbox.get':
      if (p.recheck !== undefined) ok(typeof p.recheck === 'boolean')
      break
    // The bot's Sandbox settings → Files, or a folder ask's card: a person at a Mousse window only.
    case 'bots.fileAccess.set':
      ok(fileAccessChangeProblem(p.change) === undefined)
      ok(whole(p.expectedRevision, 0))
      if (p.askId !== undefined) ok(text(p.askId, 200))
      if (p[BOT_PERSON_KEY] !== 'person')
        throw new NetError('forbidden', "Only a person at a Mousse window changes a bot's file access.", { details: { reason: 'person_only' } })
      break
    // `/secform` for the bot: a person at a Mousse window only. The names come in `fields`, their values apart in `values`,
    // as many of each; the values themselves are checked where they are kept, in words that never repeat them.
    case 'bots.secrets.share':
      ok(Array.isArray(p.fields) && Array.isArray(p.values) && p.fields.length > 0 && p.fields.length === p.values.length && p.fields.length <= SECFORM_MAX_FIELDS)
      ok(typeof p.expiry === 'string')
      if (p.singleUse !== undefined) ok(typeof p.singleUse === 'boolean')
      secretsPerson(p)
      break
    case 'bots.secrets.revoke':
      ok(text(p.shareId, 256))
      secretsPerson(p)
      break
    case 'bots.secrets.list':
      secretsPerson(p)
      break
    case 'bots.questions.skip':
      ok(typeof p.questionId === 'string' && QUESTION_ID.test(p.questionId))
      break
    case 'bots.questions.answer':
      ok(typeof p.questionId === 'string' && QUESTION_ID.test(p.questionId))
      // A tap names one answer; a card's answers come together, one per question (version 2).
      ok(p.answers !== undefined ? p.choice === undefined && cardAnswersShaped(p.answers, REMOTE_BOT_MESSAGE_BYTES) : text(p.choice, MAX_CHOICE_LABEL_CHARS))
      break
    case 'bots.create':
      ok(lookOf(p.look))
      ok(text(p.description, MAX_BOT_DESCRIPTION_CHARS))
      if (p.name !== undefined) ok(typeof p.name === 'string' && p.name.length <= MAX_BOT_NAME_CHARS)
      if (p.reach !== undefined) ok((REMOTE_BOT_REACH as readonly unknown[]).includes(p.reach))
      if (p.slots !== undefined) ok(modelRowsProblem(p.slots, { all: true }) === undefined)
      if (p.image !== undefined) ok(imagePickOf(p.image))
      if (p.access !== undefined) ok(botDeviceAccessProblem(p.access) === undefined)
      if (p.sandbox !== undefined) ok(isNewBotSandbox(p.sandbox))
      break
    case 'bots.update':
      ok(p.name !== undefined || p.look !== undefined || p.description !== undefined)
      if (p.name !== undefined) ok(text(p.name, MAX_BOT_NAME_CHARS))
      if (p.look !== undefined) ok(lookOf(p.look))
      // null: back to the prompt from before the owner's first edit, as About's Reset does.
      if (p.description !== undefined) ok(p.description === null || text(p.description, MAX_BOT_DESCRIPTION_CHARS))
      break
    case 'bots.model.setSlots':
      ok(modelRowsProblem(p.slots) === undefined)
      break
    case 'bots.model.setImage':
      ok(p.pick === null || imagePickOf(p.pick))
      break
    case 'bots.devices.set':
      ok(botDeviceAccessProblem(p.access) === undefined && listedDevicesProblem(p.listed) === undefined)
      // Make private from that device (version 2): offered messages close too. A device never opens them here.
      if (p.offers !== undefined) ok(p.offers === false)
      break
    case 'bots.reminders.snooze':
      ok(text(p.messageId, 200) && ['10m', '1h', 'tomorrow'].includes(p.choice as string))
      break
    case 'bots.chat.react':
      // One emoji, or null to take the reaction off.
      ok(text(p.messageId, 200) && (p.emoji === null || isReaction(p.emoji)))
      break
    // Settings on the bot's computer change: a person at a Mousse window only, as for a held chain's answer.
    case 'bots.settings.undo':
      ok(text(p.messageId, 200))
      if (p[BOT_PERSON_KEY] !== 'person')
        throw new NetError('forbidden', 'Only a person at a Mousse window undoes this.', { details: { reason: 'person_only' } })
      break
    case 'bots.reminders.cancel':
      ok(typeof p.reminderId === 'string' && REMINDER_ID.test(p.reminderId))
      break
    case 'bots.schedules.remove':
      ok(typeof p.scheduleId === 'string' && SCHEDULE_ID.test(p.scheduleId))
      break
    case 'bots.permissions.set':
      ok(typeof p.enabled === 'boolean')
    case 'bots.permissions.revoke':
      ok(text(p.permissionId, 4096))
      break
    case 'bots.memory.forget':
      ok(typeof p.id === 'string' && MEMORY_ID.test(p.id))
      break
    case 'bots.memory.edit':
      ok(typeof p.id === 'string' && MEMORY_REF.test(p.id) && text(p.text, MAX_MEMORY_EDIT))
      break
    case 'bots.transfer.prepare':
      ok(isBotTransferId(p.transferId))
      break
    case 'bots.transfer.read':
      ok(isBotTransferId(p.transferId))
      ok(p.kind === 'bundle' || p.kind === 'file')
      if (p.kind === 'file') ok(isBotTransferFilePath(p.path))
      else ok(p.path === undefined)
      if (p.offset !== undefined) ok(whole(p.offset, 0, p.kind === 'bundle' ? BOT_TRANSFER_MAX_BUNDLE_BYTES : BOT_TRANSFER_MAX_FILE_BYTES))
      break
    case 'bots.transfer.finalize':
      ok(isBotTransferId(p.transferId))
      ok(p.action === 'commit' || p.action === 'abort')
      break
    case 'bots.transfer.import':
      ok(isBotTransferId(p.transferId))
      ok(p.op === 'stage' || p.op === 'commit' || p.op === 'abort')
      if (p.op === 'stage') {
        ok(p.kind === 'bundle' || p.kind === 'file')
        if (p.kind === 'file') ok(isBotTransferFilePath(p.path))
        else ok(p.path === undefined)
        const max = p.kind === 'bundle' ? BOT_TRANSFER_MAX_BUNDLE_BYTES : BOT_TRANSFER_MAX_FILE_BYTES
        ok(whole(p.size, 0, max))
        ok(whole(p.offset, 0, p.size as number))
        ok(typeof p.dataB64 === 'string' && p.dataB64.length <= TRANSFER_CHUNK_B64 && p.dataB64.length % 4 === 0 && BASE64.test(p.dataB64))
        ok(p.bundleSize === undefined && p.bundleSha256 === undefined && p.fileCount === undefined && p.access === undefined)
      } else if (p.op === 'commit') {
        ok(whole(p.bundleSize, 1, BOT_TRANSFER_MAX_BUNDLE_BYTES))
        ok(typeof p.bundleSha256 === 'string' && SHA256_HEX.test(p.bundleSha256))
        ok(whole(p.fileCount, 0, BOT_TRANSFER_MAX_FILES))
        if (p.access !== undefined) ok(botDeviceAccessProblem(p.access) === undefined)
        ok(p.kind === undefined && p.path === undefined && p.size === undefined && p.offset === undefined && p.dataB64 === undefined)
      } else {
        ok(p.kind === undefined && p.path === undefined && p.size === undefined && p.offset === undefined && p.dataB64 === undefined && p.bundleSize === undefined && p.bundleSha256 === undefined && p.fileCount === undefined && p.access === undefined)
      }
      break
    case 'bots.memory.wipe':
      if (p.keep !== undefined) ok(p.keep === 'saved')
      break
    // A full path; which folder it may be is the bot computer's check (`remoteSaveFolder`).
    case 'bots.memory.export':
      ok(text(p.dir, 4096) && !(p.dir as string).includes('\0') && isAbsolute(p.dir as string))
      if (p.askId !== undefined) ok(typeof p.askId === 'string' && ASK_ID.test(p.askId))
      break
    // The bot's computer says in plain words what is wrong with a name or a description; this keeps the shape.
    case 'bots.model.setCustom':
      ok(text(p.name, 64))
      ok(p.pick === null || modelPickProblem(p.pick, { client: true }) === undefined)
      if (p.description !== undefined) ok(typeof p.description === 'string' && p.description.length <= MAX_BOT_CUSTOM_SLOT_DESCRIPTION * 4)
      break
    case 'bots.schedules.add': {
      const when = p.when as { kind?: unknown; minutes?: unknown; expr?: unknown } | null
      ok(Boolean(when) && typeof when === 'object' && !Array.isArray(when) && (
        (when!.kind === 'interval' && Object.keys(when!).every((key) => key === 'kind' || key === 'minutes') && whole(when!.minutes, 1)) ||
        (when!.kind === 'cron' && Object.keys(when!).every((key) => key === 'kind' || key === 'expr') && text(when!.expr, 128))))
      ok(text(p.prompt, REMOTE_BOT_MESSAGE_BYTES) && Buffer.byteLength(p.prompt as string) <= REMOTE_BOT_MESSAGE_BYTES)
      if (p.model !== undefined) ok(text(p.model, MAX_BOT_MODEL_CHARS))
      break
    }
    default:
      break
  }
  return p
}

/** A bot error as another device sees it: no instance id (its Sign in opens on the computer). */
export function remoteBotError(error: BotError): BotError {
  return {
    text: error.text,
    ...(error.action ? { action: { kind: error.action.kind, label: error.action.label } } : {})
  }
}

/**
 * A bot as another device sees it. Its threads are all those it started, a thread on a further computer too (by this
 * computer's id for it, with that computer's name and helper identity, `computerKey`, which the device's router turns
 * into its own id for it): the device opens it there when it reaches that computer, and otherwise lists it as not
 * reachable from there. Each row says no more than a row of a thread here does.
 */
export function remoteBotSummary(bot: BotSummary): BotSummary {
  // Which devices reach the bot is set and shown on its own computer only, and only its own computer's app draws its face picture.
  const { error, reach: _reach, facePicture: _face, ...rest } = bot
  return { ...rest, ...(error ? { error: remoteBotError(error) } : {}) }
}

/**
 * A bot as a phone's lists carry it (`MmsListsSource`): only its threads on this computer. A thread on a further
 * computer is named by this computer's own id for that computer, which a phone can't turn into a computer it reaches;
 * "Managing …", which names threads, then names only the threads left, and so does its presence.
 */
export function phoneBotSummary(bot: BotSummary): BotSummary {
  const summary = remoteBotSummary(bot)
  const threads = summary.threads ?? []
  const here = threads.filter((thread) => !isQualifiedId(thread.threadId))
  if (here.length === threads.length) return summary
  const managing = here.filter(launchedActive)
  const stateText = summary.stateText.startsWith('Managing ') ? (managing.length ? managingLine(managing) : 'Working…') : summary.stateText
  return { ...summary, threads: here, stateText, ...(summary.presence ? { presence: presenceWithThreads(summary.presence, summary, here) } : {}) }
}

/**
 * An answer about a bot as a phone gets it: each bot in it (`summary`, `bot`) as a phone's lists carry it
 * (`phoneBotSummary`). Anything else stays as it is.
 */
export function phoneBotResult(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  const record = result as Record<string, unknown>
  const isBot = (value: unknown): value is BotSummary => !!value && typeof value === 'object' && Array.isArray((value as BotSummary).threads)
  if (!isBot(record.summary) && !isBot(record.bot)) return result
  return {
    ...record,
    ...(isBot(record.summary) ? { summary: phoneBotSummary(record.summary) } : {}),
    ...(isBot(record.bot) ? { bot: phoneBotSummary(record.bot) } : {})
  }
}

/** About a bot as another device sees it. */
export function remoteBotDetail(detail: BotDetail): BotDetail {
  return { ...detail, summary: remoteBotSummary(detail.summary) }
}

/**
 * An attached file as another device sees it: its name and type, and its place inside the bot's files folder (`path`,
 * read with `bots.chat.file`) when it is there; never its path on this computer. `image`: a PNG, JPEG, GIF or WebP by
 * its name (the read checks its bytes).
 */
export interface RemoteBotFile {
  name: string
  mime: string
  image?: true
  path?: string
}

/**
 * A card as another device sees it: a gallery's pictures by name, each with its place inside the bot's files folder
 * (`path`, read with `bots.chat.file`) and its place among the message's files (`index`, read with
 * `bots.chat.attachment`) when it is one of them, never its path on this computer; one on the web by its address (`web`,
 * read with `bots.chat.webPicture`).
 */
export type RemoteBotCard = Exclude<BotChatCard, { type: 'gallery' }> | { type: 'gallery'; title?: string; files: Array<{ name: string; caption?: string; path?: string; index?: number; web?: string }> }

/** An applet a chat row shows, as another device sees it: its reference, opened by the message (`bots.applets.*`). */
export interface RemoteBotApplet {
  reference: AppletReference
}

/** A chat row as another device sees it. */
export type RemoteBotMessage = Omit<BotChatMessage, 'attachments' | 'applets' | 'cards'> & { attachments?: RemoteBotFile[]; applets?: RemoteBotApplet[]; cards?: RemoteBotCard[] }

/**
 * A chat row as another device sees it: a file's name and type and its place in the bot's files folder, without its
 * path on this computer; an error without an instance id; each applet by its reference alone (never the bot's thread
 * here), which a Mousse window opens through the bot by this message (`bots.applets.*`), and as one plain line naming
 * it after `plainFrom`, for an app that doesn't run applets; and a gallery card's pictures by their places. A place is
 * only ever in the files folder of `botId`, the bot whose chat the message is in. An offer (`bot_offer`) names no
 * device, and says `forYou` to `reader` when it is that device's (`offerCardFor`); with no reader, to nobody.
 */
export function remoteBotMessage(message: BotChatMessage, botId: string, reader?: string): RemoteBotMessage {
  const { attachments, error, applets, cards, pictures, ...rest } = message
  // The title is the bot's words: plain, so it can't add a link or an image to the line.
  const named = applets?.length ? applets.map((applet) => `_Applet: ${applet.reference.title.replace(/[\\`*_[\]()<>!#|~]/g, '').trim()}. It opens on the computer._`).join('\n') : undefined
  const ref = (path: string): { path?: string } => {
    const inside = botFileRef(path, botId)
    return inside ? { path: inside } : {}
  }
  const remoteCards = cards?.map((card): RemoteBotCard => card.type === 'offer' ? offerCardFor(card, reader) : card.type !== 'gallery' ? card : {
    type: 'gallery',
    ...(card.title ? { title: card.title } : {}),
    files: card.files.map((file) => {
      if (file.web) return { name: file.name, ...(file.caption ? { caption: file.caption } : {}), web: file.web }
      const index = attachments?.findIndex((attached) => attached.path === file.path) ?? -1
      return { name: file.name, ...(file.caption ? { caption: file.caption } : {}), ...ref(file.path), ...(index >= 0 ? { index } : {}) }
    })
  })
  return {
    ...rest,
    // An app that runs applets shows the words up to `plainFrom`, then the applets themselves.
    ...(named ? { text: rest.text ? `${rest.text}\n\n${named}` : named, plainFrom: rest.plainFrom ?? rest.text.length } : {}),
    ...(applets?.length ? { applets: applets.map((applet) => ({ reference: applet.reference })) } : {}),
    ...(error ? { error: remoteBotError(error) } : {}),
    ...(attachments ? { attachments: attachments.map((file) => ({ name: file.name, ...remoteFileType(file.path || file.name), ...ref(file.path) })) } : {}),
    ...(remoteCards?.length ? { cards: remoteCards } : {}),
    ...remotePictures(pictures, botId, message)
  }
}

/**
 * A message's pictures as another device names them: an image file by its place in the bot's files folder, one the
 * bot's own words show anywhere else by the place that names it through this message (`shownFileRef`), a picture from
 * the web by its address. Any other file is left out: its path on this computer is no key there.
 */
function remotePictures(pictures: BotChatMessage['pictures'], botId: string, message: ShowingMessage): { pictures?: Record<string, PictureInfo> } {
  if (!pictures) return {}
  const named: Record<string, PictureInfo> = {}
  for (const [key, info] of Object.entries(pictures)) {
    const place = webImageAddress(key) ?? botFileRef(key, botId) ?? (shownInOwnWords(message, key) ? shownFileRef(message.id, key) : undefined)
    if (place) named[place] = info
  }
  return Object.keys(named).length ? { pictures: named } : {}
}

const bytes = (value: unknown): number => Buffer.byteLength(canonicalJson(value))

/** One message within a reply: a very long text is cut, with a note that the rest is on the computer. Cards that leave the text no room are said by it instead. */
function fitted(message: RemoteBotMessage, budget = RESULT_BYTES): RemoteBotMessage {
  if (bytes(message) <= budget) return message
  if (message.action) {
    // Never send a partially reviewable card with a live Send button. Not now still names this row.
    const action = message.action
    message = { ...message, text: 'This action is too large to send from here. Open it on the computer.', action: {
      actionId: action.actionId, digest: action.digest, ...(action.askedAt ? { askedAt: action.askedAt } : {}), title: action.title, serverName: action.serverName,
      args: null, hasHiddenValues: action.hasHiddenValues, hiddenPaths: [], status: action.status,
      ...(action.previous ? { previous: action.previous } : {}), ...(action.at ? { at: action.at } : {}),
      ...(action.result?.notSentInTime ? { result: { text: action.result.text, notSentInTime: true } }
        : action.result?.toolReportedError ? { result: { toolReportedError: true } } : {}), tooLarge: true
    } }
    if (bytes(message) <= budget) return message
  }
  if (message.cards && bytes({ ...message, text: '' }) + 256 > budget) {
    const { cards, ...words } = message
    const said = plainCards(cards)
    const at = words.text.indexOf(said, words.plainFrom)
    return fitted({ ...words, ...(words.plainFrom === undefined || at < 0 ? {} : { plainFrom: at + said.length }) }, budget)
  }
  const over = bytes(message) - budget
  const keep = Math.max(0, Buffer.byteLength(message.text) - over - 256)
  let cut = Buffer.from(message.text).subarray(0, keep).toString()
  // A cut through a character leaves a replacement character at the end.
  cut = cut.replace(/�+$/, '')
  return { ...message, text: `${cut}\n\n… (the rest is on the computer)` }
}

type RemotePage = Omit<BotsPersonalV2Api['bots.chat.list']['result'], 'messages' | 'open'> & { messages: RemoteBotMessage[]; open?: RemoteBotMessage[] }
/** A page of a bot's chat as another device gets it (`bots.chat.list`, a bot stream's snapshot). */
export type RemoteBotPage = RemotePage

/** A chat row as `reader` gets it, within one reply or one stream record. */
export const fittedBotMessage = (message: BotChatMessage, botId: string, reader: string | undefined): RemoteBotMessage => fitted(remoteBotMessage(message, botId, reader))
/** The newest messages of a page that fit one reply or one snapshot, as `bots.chat.list` answers `reader`. */
export const fittedBotPage = (page: BotsPersonalV2Api['bots.chat.list']['result'], botId: string, reader: string | undefined): RemotePage => fittedPage(page, botId, reader)

/**
 * A page within one reply: the newest messages that fit; the device asks for the older ones with `beforeSeq`. What
 * waits on the owner (`open`) comes first, each cut to its share of half the reply at most; one the page keeps comes
 * once, in the page.
 */
function fittedPage(page: BotsPersonalV2Api['bots.chat.list']['result'], botId: string, reader: string | undefined): RemotePage {
  const { open: waiting, ...rest } = page
  const messages = page.messages.map((message) => remoteBotMessage(message, botId, reader))
  const share = Math.floor(RESULT_BYTES / 2 / Math.max(1, waiting?.length ?? 0))
  const open = waiting?.map((message) => fitted(remoteBotMessage(message, botId, reader), share))
  const result = { ...rest, messages, ...(open ? { open } : {}) }
  if (bytes(result) <= RESULT_BYTES) return result
  const kept: RemoteBotMessage[] = []
  let total = bytes({ ...rest, messages: [], ...(open ? { open } : {}) })
  for (let at = messages.length - 1; at >= 0; at--) {
    const message = kept.length ? messages[at]! : fitted(messages[at]!, RESULT_BYTES - total)
    const size = bytes(message) + 1
    if (total + size > RESULT_BYTES) break
    kept.unshift(message)
    total += size
  }
  const shown = new Set(kept.map((message) => message.id))
  return { ...rest, messages: kept, ...(open ? { open: open.filter((message) => !shown.has(message.id)) } : {}) }
}

/** One part of `bots.chat.attachment`; `thumb` when its parts are of the picture drawn smaller (`width` asked). */
export interface RemoteBotImagePart {
  name: string
  mime: string
  size: number
  offset: number
  dataB64: string
  /** The parts are of a WebP of this size, drawn from the original whose hash is `of`. */
  thumb?: { width: number; height: number; of: string }
}

/**
 * One part of an image file of a bot's chat, checked to be a raster image (by its first bytes) within the size limit,
 * and opened only as the file inside the bot's files folder that was checked (`openInside`). With `drawn`, the parts are
 * of the picture drawn for a box that wide, when that is smaller than the file; else of the file itself. A picture drawn
 * smaller may be up to `REMOTE_BOT_FILE_BYTES`; the file itself crosses only up to `REMOTE_BOT_IMAGE_BYTES`.
 */
export async function imagePart(
  file: { name: string; path: string; folder: string },
  offset: number,
  drawn?: { width: number; thumbs: Pick<PictureThumbs, 'ofOpened'> }
): Promise<RemoteBotImagePart> {
  if (!remoteFileType(file.name).image && !remoteFileType(file.path).image)
    throw new NetError('conflict', 'Only images open on another device.')
  const opened = await openInside(file.folder, file.path)
  if (!opened) throw new NetError('stream_unknown', `${file.name} is no longer on the computer.`)
  const { handle, size } = opened
  try {
    const tooLarge = (): never => {
      throw new NetError('too_large', `${file.name} is too large to show here. Open it on the computer.`)
    }
    // A picture asked for drawn smaller may be as large as a thread's file: only the drawing crosses.
    if (size > (drawn ? REMOTE_BOT_FILE_BYTES : REMOTE_BOT_IMAGE_BYTES)) tooLarge()
    const head = Buffer.alloc(Math.min(16, size))
    if (head.length) await handle.read(head, 0, head.length, 0)
    const mime = sniffImage(head)
    if (!mime) throw new NetError('conflict', 'Only images open on another device.')
    // Only the open file is drawn, kept by its checked real path.
    const thumb = drawn ? await drawn.thumbs.ofOpened(file.path, handle, drawn.width, size) : undefined
    if (thumb) {
      if (offset > thumb.data.length) throw new NetError('bad_request')
      return {
        name: file.name,
        mime: 'image/webp',
        size: thumb.data.length,
        offset,
        dataB64: thumb.data.subarray(offset, offset + REMOTE_BOT_IMAGE_PART_BYTES).toString('base64'),
        thumb: { width: thumb.width, height: thumb.height, of: thumb.of }
      }
    }
    if (size > REMOTE_BOT_IMAGE_BYTES) tooLarge()
    if (offset > size) throw new NetError('bad_request')
    const part = Buffer.alloc(Math.min(REMOTE_BOT_IMAGE_PART_BYTES, size - offset))
    const { bytesRead } = part.length ? await handle.read(part, 0, part.length, offset) : { bytesRead: 0 }
    return { name: file.name, mime, size, offset, dataB64: part.subarray(0, bytesRead).toString('base64') }
  } finally {
    await handle.close()
  }
}

/** Where a bot's applets are kept on its computer: the profile's applet store (`AppletStore`). */
export interface RemoteBotAppletStore {
  load(threadId: string, appletId: string, revisionId: string): AppletBundle
  loadState(threadId: string, appletId: string, revisionId: string): unknown
  saveState(threadId: string, appletId: string, revisionId: string, state: unknown): void
  /** The applet's newest revision in the thread. */
  head(threadId: string, appletId: string): AppletReference | undefined
}

/** What an applet that can't be read answers: never the store's own words, which may name a path on this computer. */
const appletGone = (): NetError => new NetError('stream_unknown', 'This applet is no longer in the chat.')
/** A save to a revision the thread has replaced: the store keeps state for an applet's newest revision only. */
const appletStale = (): NetError => new NetError('conflict', 'This applet has a newer version. Open it again.', { details: { reason: 'applet_stale' } })

/** One page of an applet's source, as JSON: `REMOTE_APPLET_PAGE_BYTES` from `offset`, with its reference. */
export function remoteAppletPage(bundle: AppletBundle, offset: number): RemoteAppletPage {
  const json = Buffer.from(JSON.stringify(bundle.source))
  if (json.length > REMOTE_APPLET_SOURCE_BYTES) throw new NetError('too_large', 'This applet is too large to open on another device.')
  if (offset > json.length) throw new NetError('bad_request')
  const { appletId, revisionId, sourceHash, title, description } = bundle
  return { appletId, revisionId, sourceHash, title, description, size: json.length, offset, dataB64: json.subarray(offset, offset + REMOTE_APPLET_PAGE_BYTES).toString('base64') }
}

/** One page of an applet's saved state, as the JSON of `{ state }`, with that JSON's hash. */
export function remoteAppletStatePage(state: unknown, offset: number): RemoteAppletStatePage {
  const json = Buffer.from(JSON.stringify({ state: state ?? null }))
  if (json.length > REMOTE_APPLET_STATE_BYTES) throw new NetError('too_large', 'This applet’s state is too large to open on another device.')
  if (offset > json.length) throw new NetError('bad_request')
  const hash = createHash('sha256').update(json).digest('hex').slice(0, 32)
  return { size: json.length, offset, hash, dataB64: json.subarray(offset, offset + REMOTE_APPLET_PAGE_BYTES).toString('base64') }
}

/** An engine refusal as a plain error; it never becomes an uncertain outcome. */
function refusal(error: unknown): never {
  if (error instanceof NetError) throw error
  const code = (error as { code?: unknown } | undefined)?.code
  // Only the engine's own refusals (which carry a code and plain words) are passed on.
  if (typeof code !== 'string') throw error
  const message = error instanceof Error ? error.message : undefined
  if (isBotActionRefusalCode(code))
    throw new NetError('conflict', undefined, { details: { reason: code } })
  if (code === 'bot_not_found') throw new NetError('stream_unknown', 'This bot is gone.')
  if (code === 'forbidden') throw new NetError('forbidden', message)
  if (code === 'transfer_too_large') throw new NetError('too_large', message)
  // A picture from the web that could not be read: why, as a code the device's window words itself.
  if (code === 'web_picture_failed') {
    const reason = (error as { details?: { reason?: unknown } }).details?.reason
    throw new NetError('conflict', message, { details: { reason: typeof reason === 'string' && /^web_[a-z_]+$/.test(reason) ? reason : 'web_unreachable' } })
  }
  // A message between bots the bot here does not take now: the sending bot is told why, in these words.
  if (code === 'bot_paused' || code === 'bot_message_loop') throw new NetError('conflict', message, { details: { reason: code } })
  // A thread's message past the bot's flood guard (`BotEngine.threadMessage`): the thread is told so.
  if (code === 'agent_hops_exceeded') throw new NetError('conflict', message, { details: { reason: code } })
  // A sandbox change made from a view that is no longer current: the window reads the setting again.
  if (code === 'stale') throw new NetError('conflict', message, { details: { reason: 'stale' } })
  // A kept background command no longer waiting (answered on another device, dropped): nothing started.
  if (code === 'launch_gone') throw new NetError('conflict', message, { details: { reason: 'launch_gone' } })
  // A folder ask answered on another device, or whose folder leads elsewhere since: the card says so in these words.
  // One a device's memory export is answering now (`ask_busy`): nothing was changed, and the card says so.
  if (code === 'ask_answered' || code === 'ask_changed' || code === 'ask_busy') throw new NetError('conflict', message, { details: { reason: code } })
  // A server that can't be opened (its port here taken, its sandbox network not running): the card says so in these words.
  if (code === 'port_in_use' || code === 'forward_failed' || code === 'forward_unavailable') throw new NetError('conflict', message, { details: { reason: code } })
  // Held bot messages already answered (here or on another device): the window shows what waits now.
  if (code === 'hold_settled') throw new NetError('conflict', message, { details: { reason: 'hold_settled' } })
  if (code.endsWith('_not_found') || code === 'not_found') throw new NetError('stream_unknown', message)
  throw new NetError(code === 'invalid_params' || code === 'transfer_invalid' || code === 'transfer_corrupt' ? 'bad_request' : 'conflict', message)
}

/**
 * An ask's answer as it runs: one answered meanwhile (`ask_answered`), or held by a device's memory export (`ask_busy`),
 * changed nothing, so it is a refusal with its reason (`RpcRefusal`), never an uncertain outcome.
 */
async function answeredOrRefused<T>(answer: () => Promise<T>): Promise<T> {
  try {
    return await answer()
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    if (code === 'ask_answered' || code === 'ask_busy') throw new RpcRefusal('conflict', code)
    throw error
  }
}

/** Words for a refusal of a message's files, as a device shows them; the routed staging's own speak of threads. */
const SEND_REFUSALS: Record<string, string> = {
  stage_too_large: `That file is larger than the ${REMOTE_BOT_SENT_FILE_BYTES / 1024 ** 3} GB another device may send a bot.`,
  stage_full: 'Too many files are on their way. Send again when these are sent.',
  stage_unavailable: 'The computer could not keep that file. Try again shortly.',
  stage_not_found: 'That file is no longer held. Send it again.',
  send_incomplete: 'Not every file of that message has arrived. Send it again.',
  stage_in_use: 'Another message is using that file. Send it again.'
}

/** The routed staging's refusal of a message's files, as a bot call refuses: the code as the reason. */
function sendRefused(reply: RoutedReply | { ok: false; error: { code: string; message?: string } }): never {
  const { code, message, details } = (reply as { error: { code: string; message?: string; details?: unknown } }).error
  const netCode = code === 'stage_too_large' ? 'too_large' : code === 'stage_not_found' ? 'stream_unknown' : 'conflict'
  // The number a disk or size refusal names crosses with it, so the device says it in the same words. A message whose
  // files together are more than a device may hold at once says so (`scope: 'message'`), with that limit.
  const counted = details as { freeBytes?: unknown; limitBytes?: unknown } | undefined
  const together = code === 'stage_too_large' && message?.startsWith('Together')
  const crossing =
    code === 'stage_no_room' && Number.isSafeInteger(counted?.freeBytes)
      ? { reason: code, freeBytes: counted!.freeBytes as number }
      : code === 'stage_too_large'
        ? together && Number.isSafeInteger(counted?.limitBytes)
          ? { reason: code, limitBytes: counted!.limitBytes as number, scope: 'message' as const }
          : { reason: code, limitBytes: REMOTE_BOT_SENT_FILE_BYTES }
        : { reason: code }
  throw new NetError(netCode, stageRefusalText(crossing) ?? SEND_REFUSALS[code] ?? message, { details: crossing })
}

/** Runs a check or claim of a send's files; what the routed staging refuses is a bot call's refusal (`sendRefused`). */
function sentFiles<T>(work: () => T): T {
  const refuse = (error: unknown): never => {
    const code = (error as { code?: unknown } | undefined)?.code
    if (error instanceof NetError || typeof code !== 'string') throw error
    return sendRefused({ ok: false, error: { code, message: error instanceof Error ? error.message : '' } })
  }
  try {
    const done = work()
    return (done instanceof Promise ? done.catch(refuse) : done) as T
  } catch (error) {
    return refuse(error)
  }
}

function refusing<T>(check: () => T): T {
  try {
    return check()
  } catch (error) {
    refusal(error)
  }
}

/**
 * The refusals of a setting's change (the sandbox, a kept command, a server, the system instructions) that are made
 * before anything changes: a view that is no longer current (`stale`), a command no longer waiting, an ask answered
 * elsewhere, a server that can't be opened. Thrown as the call runs, each is a refusal with its reason (`RpcRefusal`),
 * never an uncertain outcome, so the device reads the setting again. Anything else is refused as before (`refusal`).
 */
function settingRefusal(error: unknown): never {
  const code = (error as { code?: unknown } | undefined)?.code
  // Keep allowing that saved its allowance before the command was dropped changed something: not a plain refusal.
  const applied = (error as { details?: { allowanceSaved?: unknown } } | undefined)?.details?.allowanceSaved === true
  if (!(error instanceof NetError) && !applied && isBotSettingRefusalReason(code)) throw new RpcRefusal('conflict', code)
  refusal(error)
}

/**
 * `deviceLimit` read from this computer's device settings (Settings, Devices): the device's own limit, and for a device
 * with no limit on record the device policy's default, Accept edits, the most it may run directly.
 */
export function botDeviceLimitFrom(policy: { get(node: NodeId): { maxPermissionMode: PermissionMode } }): (node: string) => PermissionMode {
  return (node) => policy.get(node as NodeId).maxPermissionMode
}

/**
 * A bot's file opened whole for one stream on the bulk lane (`mousse.blob` `{ t: 'botFile' }`), as `bots.chat.file` reads
 * it a page at a time: a file of the bot's files folder up to `REMOTE_BOT_LARGE_FILE_BYTES`, or a picture a message of
 * the bot shows (`shownFileRef`, checked with `checkShownPicture`). `recheck` makes that message's check again, for each
 * chunk; the gate of the call itself is the caller's. Refused as the call is.
 */
export async function openRemoteBotFile(
  port: Pick<RemoteBotsPort, 'filesFolderOf' | 'checkShownPicture'>,
  botId: string,
  path: string
): Promise<{ file: WholeBotFile; recheck(): void }> {
  try {
    if (!isShownFileRef(path))
      return { file: await openBotFileWhole(port.filesFolderOf(botId), path, { limit: REMOTE_BOT_LARGE_FILE_BYTES }), recheck: () => void refusing(() => port.filesFolderOf(botId)) }
    const shown = parseShownFileRef(path)
    if (!shown) throw new NetError('stream_unknown', 'This file is no longer on the computer.')
    const recheck = (): void => port.checkShownPicture(botId, shown.messageId, shown.path)
    recheck()
    const file = await openShownPictureWhole(shown.path)
    return { file, recheck: () => refusing(recheck) }
  } catch (error) {
    refusal(error)
  }
}

export function remoteBotMethods(options: {
  /** The profile's bots; undefined when its `bots.db` could not be opened. */
  bots(): RemoteBotsPort | undefined
  browser?: BotBrowserSource
  /** The bots' browsers as the phone apps released before the native browser read and use them (`legacyBotBrowser.ts`). */
  legacyBrowser?: Pick<LegacyBotBrowsers, 'get' | 'hold' | 'send' | 'tab' | 'resume'>
  /**
   * The most this computer lets the calling device run a turn in (Settings, Devices). A message from it holds what the
   * bot starts or messages in that chat turn to it, and its Allow of "use your threads" needs Full access. The service
   * passes `botDeviceLimitFrom` (a device with none on record: Accept edits). Absent (tests only): the strictest, Ask.
   */
  deviceLimit?(node: string): PermissionMode
  /**
   * Which bots the calling device reaches and what it may do with them (`BotReachPort`): its bot level here, and each
   * bot's Devices choice. Absent (tests of other things only): every device reaches every bot at Full. `turnLimit`: the
   * gate a computer named but not calling (a thread message's `from`) passes, as a bot turn held to it does: not blocked
   * here, still on the account, reaching the bot; without it only the bot level and the bot's Devices are checked.
   */
  reach?: Pick<BotReachPort, 'canReach' | 'level'> & Partial<Pick<BotReachPort, 'hiddenFor' | 'turnLimit' | 'isPhone' | 'enrolledPhone'>>
  /**
   * A bot a device just made: it is kept within reach of that device (its choice gains the device), so the device is not
   * locked out of what it made. A bot with a choice of its own saved (asked for at creation, or set since) is left as it
   * is (`keepMakerInReach`). No other bot changes.
   */
  madeBy?(botId: string, node: string): void
  /**
   * Opens a bot stream for the calling device alone (`bridge.bots.open`, `bridge.bot.open`), after this gate: the
   * device's bot level (any but Off) and, for one bot's chat, that bot in its reach. Absent: neither is offered.
   * `caller`: who opened it, as the gate checked it (what the bots feed's `grant` is checked for).
   */
  openStream?(reader: NodeId, stream: { kind: 'bots' } | { kind: 'bot'; botId: string }, caller: RpcContext['caller']): Promise<RemoteBotStreamOpened>
  /**
   * Files another device sends ahead of a message (`bots.stage`), each bound to the bot and the device that sent it.
   * Absent: `bots.stage` refuses, and a message names no staged file.
   */
  staging?: Pick<BotStaging, 'checkBegin' | 'checkAppend' | 'begin' | 'append' | 'take' | 'check' | 'drop'>
  /**
   * Where a message's files sent with it are held (`bots.send.open`, their bytes on the bulk lane, then `bots.chat.send`'s
   * `sent`): the routed staging, each send bound to the device that opened it and to one bot's chat (`botSendMethod`).
   * Absent: `bots.send.open` refuses, and a message names no file of a send.
   */
  sends?: Pick<RoutedStaging, 'openRefusal' | 'openSend' | 'checkFiles' | 'claimFiles' | 'consume' | 'release'>
  /**
   * Which devices reach each bot, as About's Devices row reads and sets it here (`bots.devices.get`, `bots.devices.set`).
   * Absent: both refuse, as on a computer that keeps no such choice. `known`: the account's devices now, connected or
   * not, which a choice sent by another device may name (undefined while they can't be read: not checked then).
   */
  devices?: Pick<BotDevicesSource, 'store' | 'devices' | 'changed' | 'offers'> & { known?(): readonly string[] | undefined }
  /**
   * The profile's applets, where each bot's thread publishes them (`AppletStore`): what `bots.applets.*` read and save,
   * only for an applet a message of the named bot shows. Absent: those rows answer as for an applet that is not there.
   */
  applets?: RemoteBotAppletStore
  /**
   * Where a memory export from another device may go (`bots.memory.export`): `homes`, the Mousse data folders here (the
   * profile's and the installation's), and the folder rules, for `remoteSaveFolder`. Absent: the export refuses.
   */
  saveFolders?: { homes(): readonly string[]; rules?(): FolderRuleEnvironment }
}): RpcMethod[] {
  const limitOf = (context: RpcContext): PermissionMode => {
    try {
      return options.deviceLimit?.(context.caller.node) ?? 'ask'
    } catch {
      return 'ask'
    }
  }
  /**
   * The gate: the device's bot level here against the row's level (`BOT_METHODS`), read on every admission, every run
   * and every saved-result lookup, so a change applies to the device's next request. Off refuses every call alike, and
   * a Use device every Full row alike: only the code and the reason cross the wire, the same for every bot, so nothing
   * tells one bot from another. Which bot it reaches is the second check (`reachable`).
   */
  const admit = (node: string, name: RemoteBotMethod | 'use'): void => {
    if (!options.reach) return
    let level: BotLevel
    try {
      level = options.reach.level(node)
    } catch {
      level = 'off'
    }
    if (level === 'off')
      throw new NetError('forbidden', "This computer doesn't let this device reach its bots.", { details: { reason: 'bots_off' } })
    if (!botLevelReaches(level, name === 'use' ? 'use' : remoteBotLevel(name)))
      throw new NetError('forbidden', 'This computer lets this device use its bots, not set them up. That needs Full control here.', {
        details: { reason: 'bots_full_needed' }
      })
  }
  const bots = (context: RpcContext, name: RemoteBotMethod): RemoteBotsPort => {
    admit(context.caller.node, name)
    const port = options.bots()
    if (!port) throw new NetError('conflict', 'Bots are unavailable on this computer.')
    return port
  }
  /** What a bot that is not there answers; a bot the device may not reach answers the same, word for word. */
  const absent = (): never => {
    throw new NetError('stream_unknown', 'This bot is gone.')
  }
  /** The bot the call names, which the calling device must reach. */
  const reachable = (botId: string, context: RpcContext): void => {
    if (options.reach && !options.reach.canReach(botId, context.caller.node)) absent()
  }
  /**
   * The bot each kept call named, by execution: a saved result is asked for by request id alone (`rpc.result.get`), with
   * no parameters to check. Kept in memory, the newest few thousand; a result whose bot is no longer known here (this
   * service restarted since) goes only to a device that no bot is held from.
   */
  const named = new Map<string, string>()
  /** In `named`: the call named no bot (a create refused before anything was made). */
  const NO_BOT = ''
  const remember = (execution: string | undefined, botId: string): void => {
    if (!execution) return
    named.delete(execution)
    named.set(execution, botId)
    if (named.size > 4096) named.delete(named.keys().next().value as string)
  }
  /** Before a saved result of a bot call is handed back: the device must still reach the bot it named. */
  const savedResult = (execution: string, caller: RpcContext['caller'], name: RemoteBotMethod): void => {
    admit(caller.node, name)
    if (!options.reach) return
    const botId = named.get(execution)
    if (botId !== undefined) {
      // A create refused before anything was made: its kept refusal names no bot. Forgotten on restart, when the result
      // is unknown again.
      if (botId === NO_BOT) return
      if (!options.reach.canReach(botId, caller.node)) absent()
      return
    }
    const hidden = options.reach.hiddenFor
    if (!hidden || hidden(caller.node) !== undefined) throw new NetError('outcome_uncertain')
  }
  /** A bot the call names must be there, and within the device's reach; checked before the call is admitted. */
  const known = (params: unknown, context: RpcContext, name: RemoteBotMethod): void => {
    const botId = (params as { botId?: unknown }).botId
    const port = bots(context, name)
    if (typeof botId !== 'string') return
    reachable(botId, context)
    refusing(() => port.get(botId))
  }
  type Check = (p: Record<string, unknown>, port: RemoteBotsPort, context: RpcContext) => void | Promise<void>
  /**
   * One remote row. Every way in (admission, a new call's check, the run, a saved result's lookup) passes the gate with
   * this row's level; `firstCheck` (`first`) adds a check for a new call only, after the gate.
   */
  const phone = (context: RpcContext): boolean => {
    try {
      return options.reach?.isPhone?.(context.caller.node) === true
    } catch {
      return false
    }
  }
  /** A phone by its enrollment (`BotReachPort.enrolledPhone`), never by what the device says of itself. */
  const enrolledPhone = (context: RpcContext): boolean => {
    try {
      return options.reach?.enrolledPhone?.(context.caller.node) === true
    } catch {
      return false
    }
  }
  const method = (
    name: RemoteBotMethod,
    handle: (p: Record<string, unknown>, port: RemoteBotsPort, context: RpcContext) => Promise<unknown>,
    firstCheck?: { check: Check },
    /** What an earlier run of this call did, when its outcome is unknown (`RpcMethod.recover`); undefined: nothing. */
    recover?: (p: Record<string, unknown>, port: RemoteBotsPort, context: RpcContext) => unknown
  ): RpcMethod => ({
    method: name,
    family: 'bridge',
    ...REMOTE_BOT_METHODS[name],
    // A read's result is the chat itself: it is never kept in the request ledger on disk.
    ...(REMOTE_BOT_METHODS[name].mutating ? {} : { ephemeral: true }),
    // A secret value (`/secform`) is no part of what a retry is matched on.
    ...(remoteBotLedgerMatch(name) ? { ledgerMatch: remoteBotLedgerMatch(name) } : {}),
    validate: (value) => validateRemoteBotParams(name, value),
    authorize: (value, context) => known(value, context, name),
    authorizeResult: (execution, caller, result) => {
      const message = (result as { message?: { id?: unknown } } | undefined)?.message?.id
      if (name === 'bots.chat.send' && typeof message === 'string') {
        admit(caller.node, name)
        const bot = options.bots()?.botOfSentMessage(message)
        if (!bot || (options.reach && !options.reach.canReach(bot, caller.node))) absent()
        return
      }
      savedResult(execution, caller, name)
    },
    ...(firstCheck
      ? {
          authorizeNew: (value: unknown, context: RpcContext): void | Promise<void> => {
            const p = value as Record<string, unknown>
            const checked = refusing(() => firstCheck.check(p, bots(context, name), context))
            // An async check (one that reads what this computer offers now) refuses as plainly.
            return checked instanceof Promise ? checked.catch(refusal) : undefined
          }
        }
      : {}),
    ...(recover
      ? {
          recover: async (value: unknown, context: RpcContext): Promise<unknown> => {
            const p = value as Record<string, unknown>
            if (typeof p.botId === 'string') reachable(p.botId, context)
            const found = recover(p, bots(context, name), context)
            return found === undefined ? undefined : phone(context) ? phoneBotResult(found) : found
          }
        }
      : {}),
    handle: async (value, context) => {
      const p = value as Record<string, unknown>
      const port = bots(context, name)
      // Read again as the call runs: a device taken off the bot meanwhile gets nothing.
      if (typeof p.botId === 'string') {
        reachable(p.botId, context)
        remember(context.execution, p.botId)
      }
      // A phone gets a bot as its lists carry it, in every answer (`phoneBotResult`).
      const shown = (result: unknown): unknown => (phone(context) ? phoneBotResult(result) : result)
      // A read refuses plainly whatever happens; a change refused after it started is reported as it is.
      if (!REMOTE_BOT_METHODS[name].mutating) {
        try {
          return shown(await handle(p, port, context))
        } catch (error) {
          refusal(error)
        }
      }
      return shown(await handle(p, port, context))
    }
  })
  /** For a new call only (a retry of one that went through gets its saved result): `check` refuses plainly. */
  const first = (check: Check): { check: Check } => ({ check })
  /**
   * The bot computer's own check of a custom slot or a schedule, run before the call is taken: whatever it refuses is a
   * bad request with its reason (`BOT_SETUP_REFUSALS`), which the calling device says in plain words, never an outcome
   * to wonder about. A bot that is gone stays gone.
   */
  const asked = async (check: () => Promise<void>): Promise<void> => {
    try {
      await check()
    } catch (error) {
      const reason = (error as { details?: { reason?: unknown } } | undefined)?.details?.reason
      if (error instanceof NetError || !isBotSetupRefusal(reason)) refusal(error)
      throw new NetError('bad_request', error instanceof Error ? error.message : undefined, { details: { reason } })
    }
  }
  const gone = (what: string): never => {
    throw new NetError('stream_unknown', `${what} is gone.`)
  }
  const botId = (p: Record<string, unknown>): string => p.botId as string
  const offsetOf = (p: Record<string, unknown>): number => (p.offset as number | undefined) ?? 0
  const appletsOf = (): RemoteBotAppletStore => {
    if (!options.applets) throw appletGone()
    return options.applets
  }
  /** Reads the applet store; whatever it fails with is an applet that is not there. */
  const appletStore = <T>(read: () => T): T => {
    try {
      return read()
    } catch (error) {
      if (error instanceof NetError) throw error
      throw appletGone()
    }
  }
  /** The applet a call names, in the bot's thread: only one the named message of the named bot shows, at that revision. */
  const appletAt = (p: Record<string, unknown>, port: RemoteBotsPort): { threadId: string; appletId: string; revisionId: string } => {
    const appletId = p.appletId as string
    const revisionId = p.revisionId as string
    const threadId = refusing(() => port.appletThread(botId(p), p.messageId as string, appletId, revisionId))
    return { threadId, appletId, revisionId }
  }
  /** A message names staged files only where files are taken from other devices. */
  const stagingOf = (): NonNullable<typeof options.staging> => {
    if (!options.staging) throw new NetError('stream_unknown', 'That file is no longer held. Send it again.', { details: { reason: 'stage_not_found' } })
    return options.staging
  }
  /** Where files from other devices are held, on a computer that takes them. */
  const stagerOf = (): NonNullable<typeof options.staging> => {
    if (!options.staging) throw new NetError('conflict', 'This computer takes no files from other devices.')
    return options.staging
  }
  const takeStaged = (node: string, bot: string, ids: readonly string[]): Array<{ name: string; path: string }> => stagingOf().take(node, bot, ids)
  /** Where a message's files sent with it are held, on a computer that takes them. */
  const sendsOf = (): NonNullable<typeof options.sends> => {
    if (!options.sends) throw new NetError('conflict', 'This computer takes no files from other devices.')
    return options.sends
  }
  /** A message names the files of a send only where they are taken; one that is not there is a file no longer held. */
  const sentOf = (): NonNullable<typeof options.sends> => {
    if (!options.sends) throw new NetError('stream_unknown', 'That file is no longer held. Send it again.', { details: { reason: 'stage_not_found' } })
    return options.sends
  }
  // A bot's file may be a long video (`REMOTE_BOT_SENT_FILE_BYTES`), far larger than a thread call's value.
  const sendOpening = (p: Record<string, unknown>): { send: string; method: string; items: Array<{ size: number; blob: BlobId }>; item: number } => ({
    send: p.send as string,
    method: botSendMethod(botId(p)),
    items: p.items as Array<{ size: number; blob: BlobId }>,
    item: REMOTE_BOT_SENT_FILE_BYTES
  })
  const sentIds = (p: Record<string, unknown>): string[] => ((p.sent as Array<{ stage: string }> | undefined) ?? []).map((file) => file.stage)
  /**
   * The real path of the folder a memory export from another device names, once it is one that device could make a
   * project here (`remoteSaveFolder`). A folder refused is a bad request with its reason, which the device says in
   * the words this computer uses (`BOT_SETUP_REFUSALS`).
   */
  const saveFolderOf = (p: Record<string, unknown>): string => {
    const rules = options.saveFolders
    if (!rules) throw new NetError('conflict', 'This computer saves no memory export from other devices.')
    const folder = remoteSaveFolder(p.dir as string, rules.homes(), rules.rules?.())
    if ('refused' in folder) throw new NetError('bad_request', BOT_SETUP_REFUSALS[folder.refused](), { details: { reason: folder.refused } })
    return folder.real
  }
  /** Where each bot's Devices choice is kept, on a computer that keeps one. */
  const devicesOf = (): NonNullable<typeof options.devices> => {
    if (!options.devices) throw new NetError('conflict', 'Which devices reach a bot can only be set on its own computer.')
    return options.devices
  }
  /** The calling device among the devices listed, marked: it shows as the device in hand, and is never left out. */
  const withCaller = (devices: readonly BotDeviceChoice[], node: string): BotDeviceChoice[] =>
    devices.map((device) => (device.node === node ? { ...device, caller: true as const } : device))
  /**
   * A choice a device sends keeps that device: it is never locked out of a bot by its own change, and "this computer
   * alone" from it means this computer and that device.
   */
  const keepingCaller = (access: BotDeviceAccess, node: string): BotDeviceAccess =>
    botDeviceAllowed(access, node) ? copyOfAccess(access) : accessWithDevice(access, node, true)
  /**
   * A Devices choice from a device, as it will be saved (`keepingCaller`): within the limit with that device counted,
   * and naming only the account's devices (the device itself always is one, as it is calling). Checked before the call
   * is taken, so a choice refused here is a plain bad request, never an outcome to wonder about. While the account's
   * devices can't be read, only a choice naming no other device is taken.
   */
  const checkChosen = (access: BotDeviceAccess, node: string): void => {
    const refuse = (reason: BotDevicesRefusal) => new NetError('bad_request', BOT_DEVICES_REFUSALS[reason], { details: { reason } })
    const kept = keepingCaller(access, node)
    const others = devicesNamed(kept).filter((id) => id !== node)
    if (others.length + 1 > MAX_BOT_DEVICES) throw refuse('bot_devices_too_many')
    if (!others.length) return
    const known = options.devices?.known?.()
    if (!known) throw refuse('bot_devices_unread')
    const account = new Set(known)
    if (others.some((id) => !account.has(id))) throw refuse('bot_devices_unknown')
  }
  /** Runs on's choices as another device gets them: this computer is the only one a bot here lives on. */
  const choicesFor = <T extends Pick<BotRunsOnChoices, 'computers' | 'devices'>>(choices: T, node: string): T => ({
    ...choices,
    computers: choices.computers.filter((computer) => computer.id === 'this_computer'),
    ...(choices.devices ? { devices: withCaller(choices.devices, node) } : {})
  })
  /**
   * Where the Devices choice is kept, with the calling device always among the account's devices: it is connected, as
   * it is calling, though this computer lists as connected only the devices it opened a connection to itself.
   */
  const devicesWithCaller = (node: string): NonNullable<typeof options.devices> => {
    const source = devicesOf()
    return {
      ...source,
      devices: async () => {
        const devices = await source.devices(node)
        // Not known now: left unknown, as the choice is then saved unchecked.
        if (!devices) return devices
        return devices.some((device) => device.node === node) ? devices : [...devices, { node, name: 'This device', kind: 'unknown' }]
      }
    }
  }
  const devicesView = async (bot: string, node: string): Promise<BotDevicesView> => {
    const view = await botDevicesView(devicesWithCaller(node), bot)
    return { ...view, devices: withCaller(view.devices, node) }
  }
  const actionSize = (p: Record<string, unknown>, port: RemoteBotsPort, reader: string): void => {
      if (p.answer === 'send') {
        const message = port.actionMessage(botId(p), p.actionId as string)
        // Include the page envelope too: fittedPage may cut its only message to leave room for it.
        const page = port.chatList(botId(p), { limit: 1, beforeSeq: message.seq + 1 })
        if (bytes({ ...page, messages: [remoteBotMessage(message, botId(p), reader)] }) + 1 > RESULT_BYTES)
          throw new NetError('conflict', botActionRefusalText('bot_action_too_large'), { details: { reason: 'bot_action_too_large' } })
      }
  }
  /**
   * The bot streams: the bots feed and one bot's chat, each the caller's own. The same gate as every row: the bot level
   * (at least Use) when the open is admitted and again as it runs; a bot it can't reach answers as one that is not
   * there. Every read afterwards is checked again where the stream is served (`privateReadable` in the Bridge).
   */
  const streamMethod = (name: 'bridge.bots.open' | 'bridge.bot.open', open: NonNullable<typeof options.openStream>): RpcMethod => {
    const botOf = (value: unknown): string | undefined => (name === 'bridge.bot.open' ? (value as { botId: string }).botId : undefined)
    const check = (value: unknown, context: RpcContext): void => {
      admit(context.caller.node, 'use')
      const id = botOf(value)
      if (id === undefined) return
      reachable(id, context)
      const port = options.bots()
      if (!port) throw new NetError('conflict', 'Bots are unavailable on this computer.')
      refusing(() => port.get(id))
    }
    return {
      method: name,
      family: 'bridge',
      ...BOT_STREAM_METHODS[name],
      ephemeral: true,
      validate: (value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new NetError('bad_request')
        const keys = Object.keys(value)
        if (name === 'bridge.bots.open') {
          if (keys.length) throw new NetError('bad_request')
          return {}
        }
        if (keys.length !== 1 || !isBotId((value as { botId?: unknown }).botId)) throw new NetError('bad_request')
        return { botId: (value as { botId: string }).botId }
      },
      authorize: check,
      handle: async (value, context) => {
        check(value, context)
        const id = botOf(value)
        return open(context.caller.node, id === undefined ? { kind: 'bots' } : { kind: 'bot', botId: id }, context.caller)
      }
    }
  }
  const streams = options.openStream
    ? [streamMethod('bridge.bots.open', options.openStream), streamMethod('bridge.bot.open', options.openStream)]
    : []
  const legacy = (): NonNullable<typeof options.legacyBrowser> => {
    if (!options.legacyBrowser) throw new NetError('conflict', 'The browser is unavailable on this computer.')
    return options.legacyBrowser
  }
  return [
    ...streams,
    method('bots.get', async (p, port) => remoteBotDetail(port.get(botId(p)))),
    method('bots.browser.control', async (p, _port, context) => {
      if (!options.browser) throw new NetError('conflict', 'Browser unavailable')
      const id = botId(p)
      return botBrowserControl(options.browser, id, {
        tabId: p.tabId as string,
        ...(p.op === 'input'
          ? { op: 'input' as const, input: p.input as BrowserHostInput }
          : p.op === 'resume'
            ? { op: 'resume' as const, requestId: p.requestId as string }
            : { op: p.op as 'take' | 'release' | 'close' }),
        epoch: p.epoch as number, documentVersion: p.documentVersion as number
      }, context, () => {
        admit(context.caller.node, 'bots.browser.control')
        reachable(id, context)
      })
    }),
    method('bots.browser.get', async (p, _port, context) =>
      legacy().get(context.caller.node, botId(p), p.viewId as string | undefined, context.signal)),
    method('bots.browser.hold', async (p, _port, context) =>
      legacy().hold(context.caller.node, botId(p), p.viewId as string, p.request as LegacyHoldRequest, context.signal)),
    method('bots.browser.send', async (p, _port, context) =>
      legacy().send(context.caller.node, botId(p), p.viewId as string, p.holdId as string, p.inputs as LegacySent[], context.signal)),
    method('bots.browser.tab', async (p, _port, context) =>
      legacy().tab(context.caller.node, botId(p), p.viewId as string, p.request as LegacyTabRequest, context.signal)),
    method('bots.browser.resume', async (p, _port, context) =>
      legacy().resume(context.caller.node, botId(p), p.viewId as string, p.holdId as string, p.requestId as string, context.signal)),
    method('bots.browser.view', async (p, _port, context) => {
      if (!options.browser) throw new NetError('conflict', 'Browser unavailable')
      const id = botId(p)
      return botBrowserView(options.browser, id, p.tabId as string | undefined, context, () => {
        admit(context.caller.node, 'bots.browser.view')
        reachable(id, context)
        return options.reach?.level(context.caller.node) === 'full'
      })
    }),
    method('bots.chat.list', async (p, port, context) =>
      fittedPage(
        // Pictures described only as this device may read them: in the bot's files folder, through its checks.
        await port.chatListShown(botId(p), {
          ...(p.beforeSeq !== undefined ? { beforeSeq: p.beforeSeq as number } : {}),
          ...(p.limit !== undefined ? { limit: p.limit as number } : {})
        }, devicePictureFiles(port.filesFolderOf(botId(p)), botId(p), pictureInfos)),
        botId(p),
        context.caller.node
      )
    ),
    // Version 2: `width` reads the picture drawn that wide (a few parts, not the whole file), as `bots.chat.file` does.
    method('bots.chat.attachment', async (p, port) =>
      imagePart(
        port.attachmentFile(botId(p), p.messageId as string, p.index as number),
        (p.offset as number | undefined) ?? 0,
        typeof p.width === 'number' ? { width: p.width, thumbs: pictureThumbs } : undefined
      )
    ),
    // A file of the bot's files folder, a page at a time: only inside that folder, never SVG (`readBotFilePage`).
    // Version 2: `width` reads the picture drawn that wide (a few pages, not the whole file), `describe` has its first page
    // say what it is; a device sends either only to a computer that says it takes them. Version 3: up to 50 MiB.
    // Version 4: a picture a message of the bot shows by its full path anywhere here (`shownFileRef`), only when that
    // message's own words show it, and only a picture (`readShownPicture`). The message is checked again once the page
    // is read, so a chat cleared meanwhile hands nothing over.
    method('bots.chat.file', async (p, port) => {
      const path = p.path as string
      const offset = (p.offset as number | undefined) ?? 0
      const ask = {
        infos: pictureInfos,
        thumbs: pictureThumbs,
        ...(typeof p.width === 'number' ? { width: p.width } : {}),
        ...(p.describe === true ? { describe: true } : {})
      }
      if (!isShownFileRef(path)) return readBotFilePage(port.filesFolderOf(botId(p)), path, offset, { ...ask, limit: REMOTE_BOT_LARGE_FILE_BYTES })
      const shown = parseShownFileRef(path)
      if (!shown) throw new NetError('stream_unknown', 'This file is no longer on the computer.')
      port.checkShownPicture(botId(p), shown.messageId, shown.path)
      const page = await readShownPicture(shown.path, offset, ask)
      port.checkShownPicture(botId(p), shown.messageId, shown.path)
      return page
    }),
    // One folder of the bot's files folder: what its Files show on another computer, only inside it (`listBotFolder`).
    method('bots.files.list', async (p, port) => listBotFolder(port.filesFolderOf(botId(p)), (p.path as string | undefined) ?? '')),
    // A picture from the web a message of the bot shows, fetched and kept here, a page at a time. The device's reach is
    // read again once the picture is read: one taken off the bot meanwhile gets nothing.
    method('bots.chat.webPicture', async (p, port, context) => {
      const piece = await port.webPicture(botId(p), p.messageId as string, p.src as string, (p.offset as number | undefined) ?? 0, REMOTE_BOT_FILE_PAGE_BYTES, p.width as number | undefined)
      reachable(botId(p), context)
      return piece
    }),
    // An applet a message of this bot shows, at that revision: its source and saved state a page at a time, and its state
    // saved here. The message must be the named bot's and show exactly that applet and revision (`appletThread`); the
    // bot's thread it came from is never named to the device.
    method('bots.applets.get', async (p, port) => {
      const at = appletAt(p, port)
      return remoteAppletPage(appletStore(() => appletsOf().load(at.threadId, at.appletId, at.revisionId)), offsetOf(p))
    }),
    method('bots.applets.state.get', async (p, port) => {
      const at = appletAt(p, port)
      return remoteAppletStatePage(appletStore(() => appletsOf().loadState(at.threadId, at.appletId, at.revisionId)), offsetOf(p))
    }),
    method('bots.applets.state.save', async (p, port) => {
      const at = appletAt(p, port)
      try {
        appletsOf().saveState(at.threadId, at.appletId, at.revisionId, p.state)
      } catch (error) {
        if (error instanceof NetError) throw error
        // The store keeps state for an applet's newest revision only.
        if (/stale applet revision/i.test(error instanceof Error ? error.message : ''))
          throw appletStale()
        throw appletGone()
      }
      return { saved: true }
    }, first((p, port) => {
      const at = appletAt(p, port)
      // A revision replaced since: refused before the call is taken, so the device reads it as certain.
      if (appletStore(() => appletsOf().head(at.threadId, at.appletId))?.revisionId !== at.revisionId) throw appletStale()
    })),
    // A file for a message to this bot, in parts. Each part passes the gate again, so a device that lost the bot sends
    // no more; the file is bound to this bot and this device, and only a message of theirs takes it.
    // Every refusal is given before the call is taken (`first`), so the device reads it as certain, never as a change
    // that may have happened; the part is checked again as it is written.
    method('bots.stage', async (p, _port, context) => {
      const staging = stagerOf()
      const part = Buffer.from(p.dataB64 as string, 'base64')
      if (p.stage === undefined) return staging.begin(context.caller.node, botId(p), p.name as string, p.size as number, part)
      return staging.append(context.caller.node, botId(p), p.stage as string, p.offset as number, part)
    }, first((p, _port, context) => {
      const staging = stagerOf()
      if (p.stage !== undefined) return staging.checkAppend(context.caller.node, botId(p), p.stage as string, p.offset as number, Buffer.from(p.dataB64 as string, 'base64').length)
      staging.checkBegin(context.caller.node, p.name as string, p.size as number)
    })),
    // The files of a message to this bot, sent with it: room is held for all of them before any byte, and the answer is
    // where each stands, so a send cut short goes on from there. The send is bound to this device and this bot's chat
    // (`botSendMethod`); its bytes go on the bulk lane, each chunk through this gate again (`BridgeProfileService.stagedWrite`).
    // Every refusal is given before the call is taken (`first`). Its answer is what this computer holds, true whenever
    // it was taken, so the device leaving changes none of it (`finishesOnCancel`).
    {
      ...method('bots.send.open', async (p, _port, context) => {
        const reply = sendsOf().openSend(sendOpening(p), context.caller.node)
        if (!reply.ok) sendRefused(reply)
        return reply.result
      }, first((p, _port, context) => {
        const refused = sendsOf().openRefusal(sendOpening(p), context.caller.node)
        if (refused) sendRefused(refused)
      })),
      finishesOnCancel: true
    },
    method('bots.memory.list', async (p, port) => port.memoryList(botId(p))),
    method('bots.chat.send', async (p, port, context) => {
      const staged = (p.staged as string[] | undefined) ?? []
      const sent = (p.sent as Array<{ stage: string; name: string }> | undefined) ?? []
      const ids = sent.map((file) => file.stage)
      // Checked again and claimed as it runs: every file of a send this device opened for this bot, all of them in. They
      // are handed on where they are, never read here: each byte was checked as it arrived.
      const paths = ids.length ? await sentFiles(() => sentOf().claimFiles(context.caller.node, ids, botSendMethod(botId(p)))) : undefined
      let message: BotChatMessage
      let kept = false
      try {
        // Checked again as it runs: each file must be one this device staged for this bot, whole and unused.
        // A send's file is this computer's own (`held`): the bot's copy is linked to it, not copied byte by byte.
        const files = staged.length ? takeStaged(context.caller.node, botId(p), staged) : sent.map((file) => ({ name: file.name, path: paths!.get(file.stage)!, held: true as const }))
        // A retry with the same `clientRequestId` returns the first message and adds no second one. Each file is copied
        // into the bot's files folder before this answers.
        ;({ message } = await port.chatAccept({
          botId: botId(p),
          text: p.text as string,
          ...(files.length ? { attachments: files } : {}),
          clientRequestId: p.clientRequestId as string,
          ...(typeof p.replyTo === 'string' ? { replyTo: p.replyTo } : {}),
          ...(typeof p.questionId === 'string' ? { questionId: p.questionId } : {}),
          ...(p.spoken === true ? { spoken: true as const } : {}),
          // The device it came from: a message still queued when the device loses the bot is not delivered. One whose
          // router said it takes offered messages: a turn it starts may offer it one (`bot_offer`), carrying back the
          // run token of a message from the window that holds that chat's grant.
          from: {
            limit: limitOf(context),
            node: context.caller.node,
            ...(isOffersTaken(p.offers) ? { offers: p.offers } : {}),
            ...(p.offers === BOT_OFFERS_REPORTED && isRunToken(p.run) ? { run: p.run } : {})
          }
        }))
        kept = true
      } finally {
        // Used or refused, a staged file is done with: its copy is in the bot's files folder, or the device sends again.
        options.staging?.drop(staged)
        // A send's files are used up once the message is kept, and the send is then answered as accepted; refused, they
        // are given back, held for the device to send the message again.
        if (ids.length) {
          if (kept) options.sends?.consume(ids)
          else options.sends?.release(ids)
        }
      }
      return { message: fitted(remoteBotMessage(message, botId(p), context.caller.node)) }
    }, first((p, _port, context) => {
      const staged = p.staged as string[] | undefined
      if (staged?.length) stagingOf().check(context.caller.node, botId(p), staged)
      const ids = sentIds(p)
      if (ids.length) sentFiles(() => sentOf().checkFiles(context.caller.node, ids, botSendMethod(botId(p))))
    }), (p, port, context) => {
      // A send whose first run stopped with no known outcome (this computer restarted as it ran): the message it saved,
      // found by its request id, answers the retry. None saved: the send runs again.
      const saved = port.sentByRequest(botId(p), p.clientRequestId as string)
      if (saved === null) throw new RpcRefusal('conflict', 'message_deleted')
      return saved ? { message: fitted(remoteBotMessage(saved, botId(p), context.caller.node)) } : undefined
    }),
    method('bots.botMessage.send', async (p, port, context) => {
      const from = p.from as { botId: string; name: string; chain: number }
      try {
        // A retry with the same `clientRequestId` is the same message: it is kept once, and answers `replayed`.
        return await port.botMessageAccept({
          botId: botId(p),
          sender: { node: context.caller.node, botId: from.botId, name: from.name, chain: from.chain },
          message: p.message as string,
          messageId: p.clientRequestId as string,
          ...(typeof p.since === 'string' ? { since: p.since } : {}),
          // The computer it came from: the turn it starts is held to that computer's limit here, and a message still
          // queued when that computer loses the bot is not delivered.
          from: { limit: limitOf(context), node: context.caller.node },
          ...(typeof p.webhookRooted === 'boolean' ? { origin: p.webhookRooted ? 'webhook' as const : 'bot' as const } : {}),
          // The sender asks that this bot may answer through this computer's outbox (`botOutbox.ts`).
          ...(p.replyChannel === true ? { replyChannel: true as const } : {})
        })
      } catch (error) {
        // Refused before anything was kept: said plainly, never an outcome to wonder about.
        refusal(error)
      }
    }),
    method('bots.botMessage.news', async (p, port, context) => {
      const from = p.from as { botId: string; name: string }
      try {
        // From the bot of the calling computer a bot here messaged: checked there (`BotEngine.receiveRelayNews`). A retry with the same `clientRequestId` is the same news.
        return await port.botNewsAccept({
          botId: botId(p),
          from: { node: context.caller.node, botId: from.botId, name: from.name },
          messageId: p.messageId as string,
          newsId: p.clientRequestId as string,
          news: { state: p.state as 'asks' | 'done', text: p.text as string, ...(Array.isArray(p.questions) ? { questions: p.questions as string[] } : {}) }
        })
      } catch (error) {
        refusal(error)
      }
    }),
    // The messages bot `botId` keeps waiting for the calling computer, by its node as the link authenticated it: replies
    // to its bots and the owner's tags (`BotEngine.outboxFor`). Never another computer's.
    method('bots.botMessage.outbox', async (p, port, context) => port.botOutbox({ botId: botId(p), node: context.caller.node })),
    // What became of one of them, from the computer it waited for alone (`BotEngine.outboxOutcome`).
    method('bots.botMessage.outboxOutcome', async (p, port, context) => {
      try {
        return await port.botOutboxOutcome({ botId: botId(p), node: context.caller.node, id: p.id as string, state: p.state as 'delivered' | 'refused' | 'not_here', ...(typeof p.name === 'string' ? { name: p.name } : {}) })
      } catch (error) {
        refusal(error)
      }
    }),
    // A message the calling computer carries to bot `botId` from a bot of a third computer it reaches (`BotEngine.receiveCarried`):
    // the wrapper already checked the caller reaches this bot here (its level and the bot's Devices).
    method('bots.botMessage.carry', async (p, port, context) => {
      const from = p.from as { route: string; name: string }
      try {
        return await port.botCarryAccept({
          botId: botId(p),
          node: context.caller.node,
          message: { kind: p.kind as 'tag' | 'bot' | 'reply', id: p.clientRequestId as string, text: p.text as string, from: { route: from.route, name: from.name }, ...(typeof p.replyTo === 'string' ? { replyTo: p.replyTo } : {}) }
        })
      } catch (error) {
        refusal(error)
      }
    }),
    method('bots.threadMessage.send', async (p, port, context) => {
      const thread = p.thread as { id: string; title: string }
      // A person on a third computer wrote the turn (`from`, as the calling computer's run recorded it): that computer
      // must reach the bot here too, as a bot turn held to it must (`turnLimit`: not blocked here, still on the account,
      // its bot level not Off, the bot's Devices include it), and the turn is held to the narrower limit. It only
      // narrows: the calling computer was checked as it always is.
      let limit = limitOf(context)
      const writers = p.from as string[] | undefined
      for (const node of writers ?? []) {
        admit(node, 'use')
        reachable(botId(p), { ...context, caller: { ...context.caller, node } } as RpcContext)
        let theirs: PermissionMode | null = 'ask'
        try {
          theirs = options.reach?.turnLimit ? options.reach.turnLimit(botId(p), node) : options.deviceLimit?.(node) ?? 'ask'
        } catch {
          theirs = null
        }
        if (theirs === null) return absent()
        if (isStricter(theirs, limit)) limit = theirs
      }
      try {
        // Named by the calling computer's node, which the link authenticated, never by anything the call says; a retry
        // with the same `clientRequestId` is the same message.
        return await port.threadMessageAccept({
          botId: botId(p),
          thread: { node: context.caller.node, threadId: thread.id, title: thread.title },
          message: p.message as string,
          messageId: p.clientRequestId as string,
          from: { limit, node: context.caller.node, ...(writers ? { checkedWriters: writers } : {}) },
          ...(p.webhookRooted ? { webhookRooted: p.webhookRooted as true | 'unknown' } : {})
        })
      } catch (error) {
        refusal(error)
      }
    }),
    // What became of an offer of this bot's, from the device it was made for (that device's router, never a window): kept
    // on the offer's card and shown in the chat. Any other device is told the offer is not there.
    method('bots.offers.outcome', async (p, port, context) => {
      try {
        return port.offerOutcome({ botId: botId(p), offerId: p.offerId as string, from: context.caller.node, state: p.state as BotOfferOutcome, ...(typeof p.to === 'string' ? { to: p.to } : {}) })
      } catch (error) {
        refusal(error)
      }
    }),
    method('bots.chat.stop', async (p, port) => port.chatStop(botId(p), typeof p.activationId === 'string' ? p.activationId : undefined)),
    method('bots.work.stop', async (p, port) => {
      try {
        return await port.workStop(botId(p), p.workId as string)
      } catch (error) {
        // Work the bot does not have (any more) is not running: nothing was stopped.
        if ((error as { code?: unknown } | undefined)?.code === 'work_not_found') return { stopped: false }
        throw error
      }
    }),
    method('bots.chat.markRead', async (p, port) => port.markRead(botId(p), p.seq as number)),
    method('bots.chat.typing', async (p, port) => port.typing(botId(p))),
    method(
      'bots.asks.answer',
      async (p, port, context) => {
        const { message } = await answeredOrRefused(() => port.answer(botId(p), p.askId as string, p.answer as BotAskAnswer))
        return { message: fitted(remoteBotMessage(message, botId(p), context.caller.node)) }
      },
      first((p, port, context) => {
        const kind = port.askKind(botId(p), p.askId as string)
        // Letting an automation call a tool without asking is a person's answer: on this computer, or from a phone, which
        // carries only its person (no agent runs on a phone), known as one by its enrollment rather than by what it says.
        // Another computer's call may come from its command line, which an agent there can run, and this row carries no
        // window's mark (`BOT_PERSON_KEY`).
        if (kind === 'let_alone' && !enrolledPhone(context)) throw onComputerOnly()
        // "Use your threads" starts threads that run with full access: only a device this computer lets run Full access
        // may allow it. Not now works from any device.
        if (kind === 'threads' && p.answer === 'allow' && limitOf(context) !== 'full') throw fullAccessNeeded()
      })
    ),
    // A tap on a question's answer is the owner's chat message, as `bots.chat.send` is: held to the device's limit and
    // dropped with the device. It grants nothing, so any device that may chat may answer. One already answered (on
    // another device) or no longer open is refused before anything is written.
    method(
      'bots.questions.answer',
      async (p, port, context) => {
        const { message, question } = await port.answerQuestion({
          botId: botId(p),
          questionId: p.questionId as string,
          ...(p.answers !== undefined ? { answers: p.answers as BotCardAnswer[] } : { choice: p.choice as string }),
          clientRequestId: p.clientRequestId as string,
          from: { limit: limitOf(context), node: context.caller.node }
        })
        return { message: fitted(remoteBotMessage(message, botId(p), context.caller.node)), ...(question ? { question: fitted(remoteBotMessage(question, botId(p), context.caller.node)) } : {}) }
      },
      first((p, port) => port.questionCheck(botId(p), p.questionId as string))
    ),
    // Skip on a question, from another device: it closes with no answer, as here. One answered or closed meanwhile is
    // refused before anything changes.
    method(
      'bots.questions.skip',
      async (p, port, context) => {
        const { question } = await port.skipQuestion({ botId: botId(p), questionId: p.questionId as string })
        return question ? { question: fitted(remoteBotMessage(question, botId(p), context.caller.node)) } : {}
      },
      first((p, port) => port.questionCheck(botId(p), p.questionId as string))
    ),
    method('bots.actions.answer', async (p, port, context) => {
      actionSize(p, port, context.caller.node)
      // The tap is the owner's, from this device: the result turn is held to its limit, as a message from it would be.
      return port.answerAction({ botId: botId(p), actionId: p.actionId as string, digest: p.digest as string, answer: p.answer as 'send' | 'not_now', from: { limit: limitOf(context), node: context.caller.node } })
    }, first((p, port, context) => {
      port.actionCheck({ botId: botId(p), actionId: p.actionId as string, digest: p.digest as string, answer: p.answer as 'send' | 'not_now' })
      actionSize(p, port, context.caller.node)
    })),
    // The owner's Continue or Stop on what the bot holds past the limit between bots (#2045), as their Mousse window here
    // answers it. A batch already answered, here or on another device, is `hold_settled`, before anything is taken; so
    // is an answer that meets another one still sending (`chainHoldCheck`), never an uncertain outcome. Continue sends each held step once:
    // a second answer, or a retry of this one, finds the batch settled.
    method(
      'bots.chainHold.answer',
      async (p, port) => {
        try {
          return await port.answerChainHold(botId(p), p.holdId as string, p.answer as 'continue' | 'stop')
        } catch (error) {
          // Both refusals come before anything is sent or dropped.
          refusal(error)
        }
      },
      first((p, port) => port.chainHoldCheck(botId(p), p.holdId as string))
    ),
    // `/secform` for the bot from a window of another device: kept in this computer's secret store, for the bot's chat.
    method('bots.secrets.share', async (p, port) => refusing(() => port.secretsShare(botId(p), { fields: p.fields, values: p.values, expiry: p.expiry, singleUse: p.singleUse }))),
    method('bots.secrets.list', async (p, port) => port.secretsList(botId(p))),
    method('bots.secrets.revoke', async (p, port) => refusing(() => port.secretsRevoke(botId(p), p.shareId as string))),
    // About → System instructions, as the owner's window here reads and saves them; the bot's computer keeps the edit.
    method('bots.systemInstructions.get', async (p, port) => port.systemInstructionsGet(botId(p))),
    // A save made from instructions that changed since is refused as `stale`, before anything changes.
    method('bots.systemInstructions.set', async (p, port) => {
      try {
        return port.systemInstructionsSet(botId(p), p.text as string | null, typeof p.expectedRevision === 'string' ? p.expectedRevision : undefined)
      } catch (error) {
        settingRefusal(error)
      }
    }),
    method('bots.sandbox.get', async (p, port) => port.sandboxGet(botId(p), p.recheck === true)),
    // A change from a view that is no longer current is refused as `stale`, before anything changes.
    method('bots.sandbox.set', async (p, port) => {
      try {
        return await port.sandboxSet(botId(p), { ...(p.sandbox !== undefined ? { sandbox: p.sandbox as 'on' | 'off' } : {}), ...(p.network !== undefined ? { network: p.network as BotSandboxNetwork } : {}), ...(p.servers !== undefined ? { servers: p.servers as BotSandboxServers } : {}), ...(p.removeAllowance !== undefined ? { removeAllowance: p.removeAllowance as string } : {}), ...(p.expectedRevision !== undefined ? { expectedRevision: p.expectedRevision as number } : {}) })
      } catch (error) {
        settingRefusal(error)
      }
    }),
    method('bots.sandbox.install', async (p, port) => port.sandboxInstall(botId(p), typeof p.entry === 'string' ? p.entry : undefined)),
    // A change from a view that is no longer current, an ask answered elsewhere or a port taken here is refused before
    // anything opens.
    method('bots.sandbox.forward', async (p, port) => {
      try {
        return await port.sandboxForward(botId(p), p.change as BotForwardChange, p.expectedRevision as number, typeof p.askId === 'string' ? p.askId : undefined)
      } catch (error) {
        settingRefusal(error)
      }
    }),
    method('bots.fileAccess.get', async (p, port) => port.fileAccessGet(botId(p))),
    // A change from a view that is no longer current is refused as `stale`, before anything changes.
    method('bots.fileAccess.set', async (p, port) => {
      try {
        return await port.fileAccessSet(botId(p), p.change as BotFileAccessChange, p.expectedRevision as number, typeof p.askId === 'string' ? p.askId : undefined)
      } catch (error) {
        if (error instanceof BotFileAccessRefusal) throw new RpcRefusal('conflict', error.code)
        throw error
      }
    }),
    // The owner's answer to a kept command: one no longer kept (answered elsewhere, dropped) or from an older view is refused,
    // before anything starts.
    method('bots.sandbox.launch', async (p, port) => {
      try {
        return await port.sandboxLaunch(botId(p), p.launchId as string, p.answer as BotSandboxLaunchAnswer, p.expectedRevision as number)
      } catch (error) {
        settingRefusal(error)
      }
    }),
    method('bots.chat.react', async (p, port, context) => ({ message: fitted(remoteBotMessage(port.react(botId(p), p.messageId as string, p.emoji as string | null).message, botId(p), context.caller.node)) })),
    method('bots.settings.undo', async (p, port, context) => ({ message: fitted(remoteBotMessage(port.undoSettings(botId(p), p.messageId as string).message, botId(p), context.caller.node)) })),
    method('bots.reminders.snooze', async (p, port, context) => fitted(remoteBotMessage(port.reminderSnooze(botId(p), p.messageId as string, p.choice as import('../../../shared/bots/personal/chat').BotSnoozeChoice), botId(p), context.caller.node))),
    method('bots.personal.pause', async (p, port) => ({ bot: remoteBotSummary(port.pause(botId(p)).bot) })),
    method('bots.personal.resume', async (p, port) => ({ bot: remoteBotSummary((await port.resume(botId(p))).bot) })),
    method('bots.create', async (p, port, context) => {
      const before = new Set(port.list().bots.map((bot) => bot.id))
      // Saved before the bot is published (`BotChatService.create`): this computer, the calling device and the devices
      // New bot's Devices step ticked (`access`), so no other device lists the bot even for a moment. Whatever `reach`
      // says: `all`, from a phone made before the lists were explicit, is taken as `home_and_maker`, and so is none.
      const access = keepingCaller((p.access as BotDeviceAccess | undefined) ?? { mode: 'this_computer' }, context.caller.node)
      let made: { bot: BotSummary }
      try {
        made = await port.create({
          look: p.look as BotLook,
          ...(typeof p.name === 'string' && p.name.trim() ? { name: p.name } : {}),
          description: p.description as string,
          clientRequestId: p.clientRequestId as string,
          ...(p.slots !== undefined ? { slots: p.slots as BotModelSlots } : {}),
          ...(p.image !== undefined ? { image: p.image as BotModelPick } : {}),
          ...(p.sandbox !== undefined ? { sandbox: p.sandbox as NewBotSandbox } : {}),
          access
        })
      } catch (error) {
        // A pick refused before anything of the bot existed is certain: kept with this request for its repeats, and
        // said by the device in its own words (`BOT_SETUP_REFUSALS`). Anything else stays an outcome to wonder about.
        if (error instanceof BotCreateModelRefused) {
          remember(context.execution, NO_BOT)
          throw new RpcRefusal('conflict', 'model_unavailable')
        }
        throw error
      }
      const { bot } = made
      remember(context.execution, bot.id)
      // The device that made it keeps it within reach; a request id that names a bot made before is answered only if the
      // device reaches that bot, and never widens it.
      if (before.has(bot.id)) reachable(bot.id, context)
      else
        try {
          options.madeBy?.(bot.id, context.caller.node)
        } catch {
          // The choice could not be written: the bot keeps what was saved for it, or what a new bot has (this computer
          // alone) until the owner picks. The device still learns of the bot it just made, and of nothing else.
        }
      return { bot: remoteBotSummary(bot) }
    }, first((p, _port, context) => checkChosen((p.access as BotDeviceAccess | undefined) ?? { mode: 'this_computer' }, context.caller.node))),
    method('bots.update', async (p, port) => {
      const { bot } = port.update(botId(p), {
        ...(typeof p.name === 'string' ? { name: p.name } : {}),
        ...(p.look !== undefined ? { look: p.look as BotLook } : {}),
        ...(p.description !== undefined ? { description: p.description as string | null } : {})
      })
      return { bot: remoteBotSummary(bot) }
    }),
    method('bots.delete', async (p, port) => port.delete(botId(p))),
    // Runs on, as this computer offers it: its own entries and models. The bot lives here, so no other computer is offered.
    method('bots.model.get', async (p, port, context) => choicesFor(await port.modelGet(botId(p)), context.caller.node)),
    method('bots.model.choices', async (_p, port, context) => choicesFor(await port.modelChoices(), context.caller.node)),
    method('bots.model.setSlots', async (p, port) => {
      const { bot } = await port.modelSlotsSet(botId(p), p.slots as Partial<BotModelSlots>)
      return { bot: remoteBotSummary(bot) }
    }),
    method('bots.model.setImage', async (p, port) => {
      const { bot } = await port.modelImageSet(botId(p), p.pick as BotModelPick | null)
      return { bot: remoteBotSummary(bot) }
    }),
    // A custom slot of `/model` (added, changed or, with no pick, removed), on this computer's entries. What this
    // computer would refuse (a base slot's name, a slot it doesn't have, a model no longer offered) is refused first.
    method('bots.model.setCustom', async (p, port) => {
      const { bot } = await port.modelCustomSet(botId(p), p.name as string, p.pick as BotModelPick | null, typeof p.description === 'string' ? p.description : undefined)
      return { bot: remoteBotSummary(bot) }
    }, first((p, port) => asked(() => port.customSlotCheck(botId(p), p.name as string, p.pick as BotModelPick | null, typeof p.description === 'string' ? p.description : undefined)))),
    // `/clear`, `/forget`, `/forget history` and `/reset`, as the owner runs them here.
    method('bots.chat.clear', async (p, port) => port.chatClear(botId(p))),
    method('bots.memory.wipe', async (p, port) => port.memoryWipe(botId(p), p.keep === 'saved' ? 'saved' : undefined)),
    // The memory export from another device, into a new folder of the one it picked here. It names the files it wrote
    // by their place in that folder, never by their full paths here.
    // With `askId`, the export answers that memory export ask: it is claimed before anything is written, answered Allow
    // once the files are there, and a retry gets the same files without writing them again.
    method('bots.memory.export', async (p, port) => {
      const folder = saveFolderOf(p)
      const { files } = typeof p.askId === 'string' ? await answeredOrRefused(() => port.memoryExportForAsk(botId(p), p.askId as string, folder)) : await port.memoryExport(botId(p), folder)
      return { files: files.map((file) => relative(folder, file)) }
    }, first((p, port) => {
      const folder = saveFolderOf(p)
      if (typeof p.askId !== 'string') return
      // A retry into the folder the export went to gets its files; any other folder is told the ask was answered.
      const done = port.exportedForAsk(botId(p), p.askId)
      if (done && done.dir !== folder) throw new BotEngineError('ask_answered', 'This was already answered.')
      if (!done && port.askKind(botId(p), p.askId) !== 'export_memory') throw new NetError('bad_request', 'This ask is not a memory export.')
    })),
    method('bots.reset', async (p, port) => ({ bot: remoteBotSummary((await port.reset(botId(p))).bot) })),
    // An automation the owner gives the bot from this device. It grants no permission: its runs use the permissions the
    // bot holds, and act on the owner's threads no wider than this device may here, at each run (its limit saved now and
    // its limit then, the narrower); once the device no longer reaches the bot, they only read them. Its time, its
    // prompt, the bot's ceiling of schedules and a model no longer offered are refused first.
    method('bots.schedules.add', async (p, port, context) =>
      remoteBotDetail(await port.addSchedule(botId(p), p.when as BotSchedule['when'], p.prompt as string, typeof p.model === 'string' ? p.model : undefined, { limit: limitOf(context), node: context.caller.node })),
      first((p, port) => asked(() => port.scheduleCheck(botId(p), p.when as BotSchedule['when'], p.prompt as string, typeof p.model === 'string' ? p.model : undefined)))
    ),
    method('bots.devices.get', async (p, _port, context) => devicesView(botId(p), context.caller.node)),
    method(
      'bots.devices.set',
      async (p, _port, context) => {
        // Checked before the call was taken (`checkChosen`): saved as it is, with nothing waited for since the gate let
        // this run in (`method`), so a device blocked or turned down meanwhile saves nothing. Make private from that
        // device closes the bot to offered messages first (`offers: false`), so it never shows private here while it
        // still takes them. The device itself always reaches the bot, so it counts as shown.
        const source = devicesOf()
        const access = keepingCaller(p.access as BotDeviceAccess, context.caller.node)
        if (p.offers === false) source.offers?.set(botId(p), false)
        const shown = devicesShown(access, p.listed as string[] | undefined)
        source.store.set(botId(p), access, shown && new Set([...shown, context.caller.node]))
        source.changed?.(botId(p))
        return devicesView(botId(p), context.caller.node)
      },
      first((p, _port, context) => {
        devicesOf()
        checkChosen(p.access as BotDeviceAccess, context.caller.node)
      })
    ),
    method(
      'bots.reminders.cancel',
      async (p, port) => remoteBotDetail(port.reminderCancel(botId(p), p.reminderId as string)),
      first((p, port) => {
        if (!port.get(botId(p)).reminders?.some((item) => item.id === p.reminderId)) gone('This reminder')
      })
    ),
    method(
      'bots.schedules.remove',
      async (p, port) => remoteBotDetail(port.removeSchedule(botId(p), p.scheduleId as string)),
      first((p, port) => {
        if (!port.get(botId(p)).runs.some((item) => item.id === p.scheduleId)) gone('This schedule')
      })
    ),
    method(
      'bots.permissions.set',
      async (p, port) => remoteBotDetail(port.setPermission(botId(p), p.permissionId as string, p.enabled as boolean)),
      first((p, port, context) => {
        // Full bot access never widens thread access: Allow everything gives "use your threads" too, so turning it on
        // needs Full access here, as that permission does. Turning it off works from any device at Full.
        if (p.permissionId === BOT_FULL_TRUST_PERMISSION) {
          if (p.enabled && limitOf(context) !== 'full') throw fullAccessNeeded()
          return
        }
        const permission = port.get(botId(p)).permissions.find((item) => item.id === p.permissionId)
        if (!permission) gone('This permission')
        // Same rule as Allow on its card. The fingerprint is the permission's canonical request.
        if (p.enabled && limitOf(context) !== 'full' && permission?.needsFullAccess === true) throw fullAccessNeeded()
      })
    ),
    method(
      'bots.permissions.revoke',
      async (p, port) => remoteBotDetail(port.revokePermission(botId(p), p.permissionId as string)),
      first((p, port) => {
        if (!port.get(botId(p)).permissions.some((item) => item.id === p.permissionId)) gone('This permission')
      })
    ),
    method(
      'bots.memory.forget',
      async (p, port) => port.memoryForget(botId(p), p.id as string),
      first((p, port) => {
        if (!port.memoryList(botId(p)).entries.some((entry) => entry.id === p.id && entry.status === 'active')) gone('This memory')
      })
    ),
    method(
      'bots.memory.edit',
      async (p, port) => ({ entry: port.memoryEdit(botId(p), p.id as string, p.text as string) }),
      first((p, port) => {
        const id = (p.id as string).replace(/v[0-9]+$/, '')
        if (!port.memoryList(botId(p)).entries.some((entry) => entry.id === id && entry.status === 'active')) gone('This memory')
      })
    ),
    // Moving a personal bot between computers (Full bot access on both computers).
    method('bots.transfer.prepare', async (p, port) => {
      try {
        return await port.transferPrepare(botId(p), p.transferId as string)
      } catch (error) {
        refusal(error)
      }
    }),
    method('bots.transfer.read', async (p, port) =>
      port.transferRead(
        botId(p),
        p.transferId as string,
        p.kind as 'bundle' | 'file',
        p.path as string | undefined,
        offsetOf(p)
      )
    ),
    method('bots.transfer.finalize', async (p, port) => {
      try {
        return await port.transferFinalize(botId(p), p.transferId as string, p.action as 'commit' | 'abort')
      } catch (error) {
        refusal(error)
      }
    }),
    method(
      'bots.transfer.import',
      async (p, port, context) => {
        const transferId = p.transferId as string
        try {
          if (p.op === 'stage') {
            return port.transferImportStage(transferId, {
              kind: p.kind as 'bundle' | 'file',
              ...(typeof p.path === 'string' ? { path: p.path } : {}),
              size: p.size as number,
              offset: p.offset as number,
              dataB64: p.dataB64 as string
            })
          }
          if (p.op === 'abort') {
            return port.transferImportAbort(transferId)
          }
          const access = keepingCaller((p.access as BotDeviceAccess | undefined) ?? { mode: 'this_computer' }, context.caller.node)
          const res = await port.transferImportCommit(transferId, {
            bundleSize: p.bundleSize as number,
            bundleSha256: p.bundleSha256 as string,
            fileCount: p.fileCount as number,
            access,
            callerLimit: limitOf(context)
          })
          if ('imported' in res && res.imported) {
            remember(context.execution, res.bot.id)
            return { ...res, bot: remoteBotSummary(res.bot) }
          }
          return res
        } catch (error) {
          refusal(error)
        }
      },
      first((p, _port, context) => {
        if (p.op === 'commit' && p.access !== undefined) {
          checkChosen(p.access as BotDeviceAccess, context.caller.node)
        }
      })
    )
  ]
}
