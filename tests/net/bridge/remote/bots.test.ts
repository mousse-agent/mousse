/**
 * The owner's personal bots from a phone: the `bots.*` remote methods (exact params, files only staged or by their place
 * in the bot's files folder, plain refusals, no paths or instance ids in what they return) and the bots in the lists
 * stream.
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RpcRefusal } from '../../../../src/mms/net/sync/rpcDispatcher'
import { NetError, newId } from '../../../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../../../src/mms/net/contracts'
import { systemClock } from '../../../../src/mms/net/clock'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import {
  botDeviceLimitFrom,
  REMOTE_BOT_METHODS,
  remoteBotMessage,
  remoteBotMethods,
  remoteBotSummary,
  remoteBotVersions,
  phoneBotSummary,
  validateRemoteBotParams,
  type RemoteBotMethod,
  type RemoteBotsPort
} from '../../../../src/mms/bridge/remote/RemoteBots'
import { MmsListsSource, type ListsServices } from '../../../../src/mms/bridge/remote/MmsListsSource'
import { BotStaging, stagedFileLost } from '../../../../src/mms/bridge/remote/botStaging'
import { devicePictureFiles, looksLikeSvg, openInside } from '../../../../src/mms/bridge/remote/botFiles'
import { botsFeedSource, botStreamSource, type BotStreamsBotsPort, type BotStreamsServices } from '../../../../src/mms/bridge/remote/BotStreamSources'
import { pictureInfos } from '../../../../src/mms/pictures/PictureInfos'
import { BOT_FOLDER_MAX_ENTRIES, isShownFileRef, isSvgName, parseShownFileRef, shownFileRef } from '../../../../src/shared/bots/personal/remoteFiles'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES } from '../../../../src/shared/bots/personal/methods'
import type { BotChatMessage, BotLaunchedThread, BotSummary } from '../../../../src/shared/bots/personal/chat'
import { qualifyId } from '../../../../src/shared/threadRef'
import type { ChatMessage } from '../../../../src/shared/types'
import type { PermissionMode } from '../../../../src/shared/permissionMode'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from '../../../bots/botFixture'
import { actionDigest } from '../../../../src/mms/bots/actions/BotActions'
import { aloneKey, argumentContract } from '../../../../src/mms/bots/actions/BotAlone'
import { botManifestDigest } from '../../../../src/mms/bots/grants/compile'
import { getDefaultSettings } from '../../../../src/shared/settings'
import { BotDeviceAccessStore } from '../../../../src/mms/bots/definitions/BotDeviceAccessStore'
import { BOT_FULL_TRUST_PERMISSION } from '../../../../src/shared/bots/personal/manifest'
import type { BotLevel } from '../../../../src/shared/net/local'
import { BOT_SETUP_REFUSALS, type BotSetupRefusal } from '../../../../src/mms/bots/setupRefusals'
import { MAX_BOT_CUSTOM_SLOT_DESCRIPTION, MAX_BOT_CUSTOM_SLOTS } from '../../../../src/shared/bots/personal/definition'

const at = '2026-11-07T09:00:00.000Z'
const BOT = 'bot-0123456789ab'
const ASK = 'esc_00000000-0000-0000-0000-000000000000'
const context = { caller: { node: 'n', user: 'u' } } as unknown as RpcContext

/** Calls a method the way the dispatcher does for a new execution: validate, authorize, authorizeNew, handle. */
async function call(methods: RpcMethod[], name: RemoteBotMethod, params: unknown, caller: RpcContext = context): Promise<unknown> {
  const method = methods.find((entry) => entry.method === name)!
  const valid = method.validate ? method.validate(params) : params
  method.authorize?.(valid, caller)
  await method.authorizeNew?.(valid, caller)
  return method.handle(valid, caller)
}

async function refused(work: () => Promise<unknown>): Promise<NetError> {
  try {
    await work()
  } catch (error) {
    expect(error).toBeInstanceOf(NetError)
    return error as NetError
  }
  throw new Error('expected a refusal')
}

describe('bot method params', () => {
  const bad = (method: RemoteBotMethod, params: unknown) =>
    expect(() => validateRemoteBotParams(method, params)).toThrow(NetError)

  it('takes exactly the documented keys', () => {
    expect(validateRemoteBotParams('bots.chat.list', { botId: BOT, beforeSeq: 4, limit: 100 })).toBeTruthy()
    expect(validateRemoteBotParams('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r-1', replyTo: 'm1' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.asks.answer', { botId: BOT, askId: ASK, answer: 'not_now' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.work.stop', { botId: BOT, workId: 'act_00000000-0000-0000-0000-000000000000' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.create', { look: { colour: 'teal', accessory: 'cap' }, description: 'Tidy notes', clientRequestId: 'c1' })).toBeTruthy()
    bad('bots.get', { botId: BOT, profileId: 'p' })
    bad('bots.get', { botId: '../etc' })
    bad('bots.chat.stop', {})
    bad('bots.chat.list', { botId: BOT, limit: 101 })
    bad('bots.chat.list', { botId: BOT, beforeSeq: 0 })
    bad('bots.chat.markRead', { botId: BOT, seq: -1 })
    bad('bots.asks.answer', { botId: BOT, askId: ASK, answer: 'allow_bot' })
    bad('bots.work.stop', { botId: BOT, workId: 'w1' })
    bad('bots.create', { look: { colour: 'teal', accessory: 'cap', model: 'x' }, description: 'Tidy', clientRequestId: 'c1' })
    bad('bots.create', { look: { colour: 'teal', accessory: 'cap' }, description: 'x'.repeat(501), clientRequestId: 'c1' })
    bad('bots.personal.pause', { botId: BOT, extra: true })
  })

  it('takes a message to a bot or a parent as long as the longest guardrail, in any script, and nothing longer', () => {
    // 64,000 characters of 3-byte text, and of text JSON escapes to six bytes each.
    for (const text of ['界'.repeat(64_000), '\u0001'.repeat(64_000)]) {
      expect(validateRemoteBotParams('bots.botMessage.send', { botId: BOT, from: { botId: BOT, name: 'Alpha', chain: 1 }, message: text, clientRequestId: '00000000-0000-4000-8000-000000000001' })).toBeTruthy()
      expect(validateRemoteBotParams('bots.threadMessage.send', { botId: BOT, thread: { id: 'thr_1', title: 'Fix login' }, message: text, clientRequestId: '00000000-0000-4000-8000-000000000002' })).toBeTruthy()
    }
    bad('bots.botMessage.send', { botId: BOT, from: { botId: BOT, name: 'Alpha', chain: 1 }, message: 'x'.repeat(64_001), clientRequestId: '00000000-0000-4000-8000-000000000003' })
    // Whether a webhook chain sent it (version 2): true or false, nothing else.
    const message = { botId: BOT, from: { botId: BOT, name: 'Alpha', chain: 1 }, message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000004' }
    expect(validateRemoteBotParams('bots.botMessage.send', { ...message, webhookRooted: true })).toBeTruthy()
    expect(validateRemoteBotParams('bots.botMessage.send', { ...message, webhookRooted: false })).toBeTruthy()
    bad('bots.botMessage.send', { ...message, webhookRooted: 'yes' })
    bad('bots.botMessage.send', { ...message, owner: { kind: 'message' } })
    // Every other call keeps its smaller cap.
    bad('bots.chat.send', { botId: BOT, text: '界'.repeat(30_000), clientRequestId: 'r-2' })
  })

  it('checks the About and image methods', () => {
    const REM = 'rem_00000000-0000-0000-0000-000000000000'
    expect(validateRemoteBotParams('bots.chat.attachment', { botId: BOT, messageId: 'm1', index: 0, offset: 40_960 })).toBeTruthy()
    bad('bots.chat.attachment', { botId: BOT, messageId: 'm1', index: 10 })
    bad('bots.chat.attachment', { botId: BOT, messageId: 'm1', index: 0, offset: -1 })
    bad('bots.chat.attachment', { botId: BOT, messageId: 'm1', index: 0, path: '/etc/passwd' })
    // Version 2: a picture drawn as wide as its box, within the widths `bots.chat.file` takes.
    expect(validateRemoteBotParams('bots.chat.attachment', { botId: BOT, messageId: 'm1', index: 0, width: 640 })).toBeTruthy()
    bad('bots.chat.attachment', { botId: BOT, messageId: 'm1', index: 0, width: 10 })
    bad('bots.chat.attachment', { botId: BOT, messageId: 'm1', index: 0, width: 5000 })
    // A drawing may be larger than the file itself may be: its parts are read past 1.5 MiB, only with a width.
    expect(validateRemoteBotParams('bots.chat.attachment', { botId: BOT, messageId: 'm1', index: 0, width: 1600, offset: 2 * 1024 * 1024 })).toBeTruthy()
    bad('bots.chat.attachment', { botId: BOT, messageId: 'm1', index: 0, offset: 2 * 1024 * 1024 })
    expect(validateRemoteBotParams('bots.chat.file', { botId: BOT, path: 'images/a b.png', offset: 40_960 })).toBeTruthy()
    expect(validateRemoteBotParams('bots.update', { botId: BOT, name: 'Pip' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.reminders.cancel', { botId: BOT, reminderId: REM })).toBeTruthy()
    expect(validateRemoteBotParams('bots.schedules.remove', { botId: BOT, scheduleId: 'daily-1' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.memory.forget', { botId: BOT, id: 'm12' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.memory.edit', { botId: BOT, id: 'm12v2', text: 'Call me Sam.' })).toBeTruthy()
    // The owner's `/` commands and a new schedule, from another computer: exact keys, bounded values.
    expect(validateRemoteBotParams('bots.chat.clear', { botId: BOT })).toBeTruthy()
    expect(validateRemoteBotParams('bots.memory.wipe', { botId: BOT, keep: 'saved' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.reset', { botId: BOT })).toBeTruthy()
    expect(validateRemoteBotParams('bots.model.setCustom', { botId: BOT, name: 'iosdev', pick: { instanceId: 'codex', model: 'gpt-6.1-sol' }, description: 'iOS apps' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.model.setCustom', { botId: BOT, name: 'iosdev', pick: null })).toBeTruthy()
    expect(validateRemoteBotParams('bots.schedules.add', { botId: BOT, when: { kind: 'interval', minutes: 60 }, prompt: 'Check the servers.' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.schedules.add', { botId: BOT, when: { kind: 'cron', expr: '0 9 * * 1-5' }, prompt: 'Digest', model: 'Opus 5.5' })).toBeTruthy()
    bad('bots.chat.clear', { botId: BOT, all: true })
    bad('bots.memory.wipe', { botId: BOT, keep: 'everything' })
    bad('bots.model.setCustom', { botId: BOT, name: 'iosdev' })
    bad('bots.model.setCustom', { botId: BOT, name: 'x'.repeat(65), pick: null })
    bad('bots.model.setCustom', { botId: BOT, name: 'iosdev', pick: null, description: 'x'.repeat(10_000) })
    bad('bots.schedules.add', { botId: BOT, when: { kind: 'interval', minutes: 0 }, prompt: 'Hi' })
    bad('bots.schedules.add', { botId: BOT, when: { kind: 'cron', expr: '* * * * *', tz: 'UTC' }, prompt: 'Hi' })
    bad('bots.schedules.add', { botId: BOT, when: { kind: 'interval', minutes: 5 }, prompt: '' })
    bad('bots.schedules.add', { botId: BOT, when: { kind: 'interval', minutes: 5 }, prompt: 'x'.repeat(200_000) })
    bad('bots.schedules.add', { botId: BOT, when: { kind: 'interval', minutes: 5 }, prompt: 'Hi', schedule: {} })
    // A file is named by its place inside the bot's files folder: never a way out of it.
    // Nor a name Windows reads as another: a stream (`:`), or a part ending in a dot or a space (`pic.svg.` is `pic.svg`).
    for (const path of ['../other/a.png', 'images/../../a.png', './a.png', '/etc/passwd', '~/a.png', 'C:/a.png', 'images\\a.png', 'images//a.png', '',
      'pic.png:secret', 'C:a.png', 'pic.svg.', 'pic.svg ', 'images./a.png', 'images /a.png'])
      bad('bots.chat.file', { botId: BOT, path })
    bad('bots.chat.file', { botId: BOT, path: 'a.png', offset: -1 })
    // A folder is named the same way, or not at all (the files folder itself); never a way out of it.
    expect(validateRemoteBotParams('bots.files.list', { botId: BOT })).toBeTruthy()
    expect(validateRemoteBotParams('bots.files.list', { botId: BOT, path: '' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.files.list', { botId: BOT, path: 'images/2026' })).toBeTruthy()
    for (const path of ['..', '../other', 'images/../..', '/etc', '~', 'C:/Users', 'images\\a', 'images//a', 'images/', 'a:b', 7])
      bad('bots.files.list', { botId: BOT, path })
    bad('bots.files.list', { botId: BOT, path: 'images', offset: 0 })
    bad('bots.chat.file', { botId: BOT, path: 'a.png', messageId: 'm1' })
    // Version 2: the width of the box a picture shows in, and its first page saying what it is.
    expect(validateRemoteBotParams('bots.chat.file', { botId: BOT, path: 'a.png', offset: 40_960, width: 960, describe: true })).toBeTruthy()
    bad('bots.chat.file', { botId: BOT, path: 'a.png', width: 10 })
    bad('bots.chat.file', { botId: BOT, path: 'a.png', width: 100_000 })
    bad('bots.chat.file', { botId: BOT, path: 'a.png', describe: false })
    expect(validateRemoteBotParams('bots.chat.webPicture', { botId: BOT, messageId: 'm1', src: 'https://example.com/a.png', width: 640 })).toBeTruthy()
    bad('bots.chat.webPicture', { botId: BOT, messageId: 'm1', src: 'https://example.com/a.png', width: 1.5 })
    // A picture from the web names the message that shows it and its address as written; never a path.
    expect(validateRemoteBotParams('bots.chat.webPicture', { botId: BOT, messageId: 'm1', src: 'https://example.com/a.png', offset: 40_960 })).toBeTruthy()
    bad('bots.chat.webPicture', { botId: BOT, src: 'https://example.com/a.png' })
    bad('bots.chat.webPicture', { botId: BOT, messageId: 'm1', src: '' })
    bad('bots.chat.webPicture', { botId: BOT, messageId: 'm1', src: 'https://example.com/a.png', offset: -1 })
    bad('bots.chat.webPicture', { botId: BOT, messageId: 'm1', src: 'https://example.com/a.png', path: 'a.png' })
    bad('bots.memory.list', { botId: BOT, history: true })
    bad('bots.update', { botId: BOT })
    bad('bots.update', { botId: BOT, name: ' ' })
    bad('bots.update', { botId: BOT, look: { colour: 'teal' } })
    bad('bots.reminders.cancel', { botId: BOT, reminderId: 'r1' })
    bad('bots.schedules.remove', { botId: BOT, scheduleId: '../x' })
    bad('bots.permissions.revoke', { botId: BOT, permissionId: '' })
    bad('bots.memory.forget', { botId: BOT, id: 'all' })
    bad('bots.memory.edit', { botId: BOT, id: 'm12', text: ' ' })
    bad('bots.memory.edit', { botId: BOT, id: 'j3', text: 'Call me Sam.' })
  })

  it('takes staged files by their ids, and file parts of their size', () => {
    const STAGE = `bst_${'a'.repeat(32)}`
    expect(validateRemoteBotParams('bots.chat.send', { botId: BOT, text: '', clientRequestId: 'r1', staged: [STAGE] })).toBeTruthy()
    expect(validateRemoteBotParams('bots.stage', { botId: BOT, clientRequestId: 's1', offset: 0, dataB64: 'aGk=', name: 'a.png', size: 2 })).toBeTruthy()
    expect(validateRemoteBotParams('bots.stage', { botId: BOT, clientRequestId: 's2', offset: 2, dataB64: 'aGk=', stage: STAGE })).toBeTruthy()
    bad('bots.chat.send', { botId: BOT, text: '', clientRequestId: 'r1' })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', staged: ['/a.png'] })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', staged: [STAGE, STAGE] })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', staged: Array.from({ length: 11 }, (_, index) => `bst_${String(index).padStart(32, '0')}`) })
    // A first part names the file and its size; a later one only the file it adds to.
    bad('bots.stage', { botId: BOT, clientRequestId: 's1', offset: 0, dataB64: 'aGk=' })
    bad('bots.stage', { botId: BOT, clientRequestId: 's1', offset: 2, dataB64: 'aGk=', name: 'a.png', size: 2 })
    bad('bots.stage', { botId: BOT, clientRequestId: 's1', offset: 2, dataB64: 'aGk=', stage: STAGE, name: 'a.png' })
    bad('bots.stage', { botId: BOT, clientRequestId: 's1', offset: 0, dataB64: 'not base64!', name: 'a.png', size: 2 })
    bad('bots.stage', { botId: BOT, clientRequestId: 's1', offset: 0, dataB64: 'A'.repeat(43_692), name: 'a.png', size: 32_769 })
    // Every part carries bytes, and a first part is no longer than the file it names: refused before the call is taken.
    bad('bots.stage', { botId: BOT, clientRequestId: 's1', offset: 0, dataB64: '', name: 'a.png', size: 2 })
    bad('bots.stage', { botId: BOT, clientRequestId: 's2', offset: 2, dataB64: '', stage: STAGE })
    bad('bots.stage', { botId: BOT, clientRequestId: 's1', offset: 0, dataB64: 'aGk=', name: 'a.png', size: 1 })
  })

  it('takes a bot\'s file as large as one attached on its computer (50 MiB) ahead of a message or read back, and larger sent with one', () => {
    const STAGE = `bst_${'a'.repeat(32)}`
    const BLOB = `blb_${'c'.repeat(64)}`
    const GiB = 1024 ** 3
    // Each method's file size or offset: over the 25 MiB a computer took before, at the method's limit, and past it.
    const rows: Array<[RemoteBotMethod, number, (bytes: number) => Record<string, unknown>]> = [
      ['bots.stage', MAX_BOT_CHAT_ATTACHMENT_BYTES, (size) => ({ botId: BOT, clientRequestId: 's1', offset: 0, dataB64: 'aGk=', name: 'a.png', size })],
      ['bots.stage', MAX_BOT_CHAT_ATTACHMENT_BYTES, (offset) => ({ botId: BOT, clientRequestId: 's2', offset, dataB64: 'aGk=', stage: STAGE })],
      ['bots.chat.file', MAX_BOT_CHAT_ATTACHMENT_BYTES, (offset) => ({ botId: BOT, path: 'clip.mov', offset })]
    ]
    for (const [method, limit, params] of rows) {
      for (const bytes of [25 * 1024 * 1024 + 1, limit]) expect(validateRemoteBotParams(method, params(bytes))).toBeTruthy()
      bad(method, params(limit + 1))
    }
    // A file sent with a message goes to disk as it comes, so it may be a long video. One over the 2 GiB a bot takes is
    // refused when the send is opened, as too large (`sendManifest.test.ts`), not as a bad call.
    const send = (size: number) => ({ botId: BOT, send: `snd_${'b'.repeat(32)}`, items: [{ size, blob: BLOB }] })
    for (const bytes of [25 * 1024 * 1024 + 1, 2 * GiB, 2 * GiB + 1]) expect(validateRemoteBotParams('bots.send.open', send(bytes))).toBeTruthy()
  })

  it('takes the files of a send by their ids and names, and a send of up to ten files of a size and digest each', () => {
    const ID = `stg_${'a'.repeat(32)}`
    const SEND = `snd_${'b'.repeat(32)}`
    const BLOB = `blb_${'c'.repeat(64)}`
    const file = (index: number) => ({ stage: `stg_${String(index).padStart(32, '0')}`, name: `f${index}.png` })
    expect(validateRemoteBotParams('bots.chat.send', { botId: BOT, text: '', clientRequestId: 'r1', sent: [{ stage: ID, name: 'a.png' }] })).toBeTruthy()
    expect(validateRemoteBotParams('bots.send.open', { botId: BOT, send: SEND, items: [{ size: 2, blob: BLOB }] })).toBeTruthy()
    // Never beside files sent ahead; each named once, by a send's id, with a name; at most ten.
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', sent: [{ stage: ID, name: 'a.png' }], staged: [`bst_${'a'.repeat(32)}`] })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', sent: [{ stage: ID, name: 'a.png' }, { stage: ID, name: 'b.png' }] })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', sent: [{ stage: `bst_${'a'.repeat(32)}`, name: 'a.png' }] })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', sent: [{ stage: ID, name: 'x'.repeat(256) }] })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', sent: [{ stage: ID, name: 'a.png', path: '/a.png' }] })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', sent: [] })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', sent: Array.from({ length: 11 }, (_, index) => file(index)) })
    bad('bots.send.open', { botId: BOT, send: 'snd_1', items: [{ size: 2, blob: BLOB }] })
    bad('bots.send.open', { botId: BOT, send: SEND, items: [] })
    bad('bots.send.open', { botId: BOT, send: SEND, items: [{ size: 0, blob: BLOB }] })
    bad('bots.send.open', { botId: BOT, send: SEND, items: [{ size: 2, blob: 'blb_short' }] })
    bad('bots.send.open', { botId: BOT, send: SEND, items: [{ size: 2, blob: BLOB, name: 'a.png' }] })
    bad('bots.send.open', { botId: BOT, send: SEND, items: Array.from({ length: 11 }, () => ({ size: 2, blob: BLOB })) })
  })

  it('names a picture a message shows anywhere on the bot’s computer as one plain place, read back as that message and path alone', () => {
    // Each row: the path as a message shows it, and whether it can be named.
    const paths: Array<[string, boolean]> = [
      ['C:/Users/me/.mousse-wt/4bd/thread-ef5a55/.mousse-dev/qa/shots/guided.png', true],
      ['C:\\Users\\me\\Pictures\\a shot (1).png', true],
      ['/home/me/Pictures/über 写真.webp', true],
      [`/home/me/${'deep/'.repeat(200)}a.png`, false]
    ]
    for (const [path, named] of paths) {
      const ref = shownFileRef('bm_botmsg_1', path)
      expect({ path, named: ref !== undefined }).toEqual({ path, named })
      if (!ref) continue
      expect(validateRemoteBotParams('bots.chat.file', { botId: BOT, path: ref })).toBeTruthy()
      expect(isShownFileRef(ref)).toBe(true)
      expect(parseShownFileRef(ref)).toEqual({ messageId: 'bm_botmsg_1', path })
    }
    // No message id that is not one, and nothing read back that `shownFileRef` did not write.
    expect(shownFileRef('../m1', '/home/me/a.png')).toBeUndefined()
    const ref = shownFileRef('m1', '/home/me/a.png')!
    for (const other of [ref.replace('/a.png', '/b.png'), `${ref}/more`, '.mousse-shown/m1/AAAA/a.png', 'images/a.png'])
      expect(parseShownFileRef(other)).toBeUndefined()
  })

  it('tells an SVG by its name as a file system keeps it, and by its bytes however they are written', () => {
    for (const name of ['a.svg', 'evil.svg.', 'EVIL.SVG ', 'a.svgz..', 'x.SvG. .']) expect(isSvgName(name)).toBe(true)
    for (const name of ['x.svg.png', 'svg', 'a.png.']) expect(isSvgName(name)).toBe(false)
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
    const utf16be = Buffer.from(svg, 'utf16le').swap16()
    const svgFiles: Array<[string, Buffer, boolean]> = [
      ['plain', Buffer.from(svg), true],
      ['UTF-8 mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(svg)]), true],
      ['UTF-16 LE mark', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(svg, 'utf16le')]), true],
      ['UTF-16 BE, no mark', utf16be, true],
      ['declaration, comment, doctype with its own declarations', Buffer.from(`<?xml version="1.0"?>\n<!--${'c'.repeat(5000)}-->\n<!DOCTYPE x [ <!ENTITY a "b>c"> ]>\n${svg}`), true],
      ['namespace prefix', Buffer.from('<x:svg xmlns:x="http://www.w3.org/2000/svg"/>'), true],
      ['SVG doctype', Buffer.from('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x"><g/>'), true],
      ['gzip', gzipSync(Buffer.from(svg)), true],
      ['start of a longer file, all white space', Buffer.alloc(64 * 1024, 0x20), false]
    ]
    for (const [label, bytes, whole] of svgFiles) expect([label, looksLikeSvg(bytes, whole)]).toEqual([label, true])
    const others: Array<[string, Buffer]> = [
      ['PNG', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(svg)])],
      ['PDF with an svg inside', Buffer.from(`%PDF-1.7\n${svg}`)],
      ['HTML with an inline svg', Buffer.from(`<!doctype html><html><body>${svg}</body></html>`)],
      ['Markdown starting with a comment', Buffer.from(`<!-- notes -->\n# Title\n${svg}`)],
      ['gzip of text', gzipSync(Buffer.from('hello, world'))],
      ['a whole file of white space', Buffer.from('   \n')]
    ]
    for (const [label, bytes] of others) expect([label, looksLikeSvg(bytes, true)]).toEqual([label, false])
  })

  it('refuses paths, an empty or oversized message and a bad request id', () => {
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'r1', attachments: [{ name: 'a.txt', path: '/a.txt' }] })
    bad('bots.chat.send', { botId: BOT, text: '  ', clientRequestId: 'r1' })
    bad('bots.chat.send', { botId: BOT, text: 'é'.repeat(20_000), clientRequestId: 'r1' })
    bad('bots.chat.send', { botId: BOT, text: 'Hi', clientRequestId: 'has space' })
    bad('bots.chat.send', { botId: BOT, text: 'Hi' })
  })

  it('lists every method with its capability', () => {
    expect(REMOTE_BOT_METHODS).toMatchObject({
      'bots.chat.list': { capability: 'read', mutating: false },
      'bots.get': { capability: 'read', mutating: false },
      'bots.chat.send': { capability: 'chat', mutating: true },
      'bots.asks.answer': { capability: 'chat', mutating: true },
      'bots.questions.answer': { capability: 'chat', mutating: true },
      'bots.chainHold.answer': { capability: 'chat', mutating: true },
      // `/secform` for the bot: a change kept like a message's, and the read of its chips.
      'bots.secrets.share': { capability: 'chat', mutating: true },
      'bots.secrets.list': { capability: 'read', mutating: false },
      'bots.secrets.revoke': { capability: 'chat', mutating: true },
      'bots.personal.pause': { capability: 'write', mutating: true },
      'bots.create': { capability: 'write', mutating: true }
    })
    const methods = remoteBotMethods({ bots: () => undefined })
    expect(methods.map((entry) => entry.method).sort()).toEqual(Object.keys(REMOTE_BOT_METHODS).sort())
    // A read's result (the chat, the model rows, the devices) is never kept in the request ledger; nor is an offer's
    // outcome, which the same report again leaves as it was.
    expect(methods.filter((entry) => entry.ephemeral).map((entry) => entry.method).sort()).toEqual(['bots.applets.get', 'bots.applets.state.get', 'bots.botMessage.outbox', 'bots.browser.get', 'bots.browser.hold', 'bots.browser.open', 'bots.browser.resume', 'bots.browser.send', 'bots.browser.tab', 'bots.chat.attachment', 'bots.chat.file', 'bots.chat.list', 'bots.chat.webPicture', 'bots.devices.get', 'bots.fileAccess.get', 'bots.files.list', 'bots.get', 'bots.memory.list', 'bots.model.choices', 'bots.model.get', 'bots.offers.outcome', 'bots.sandbox.get', 'bots.sandbox.install', 'bots.secrets.list', 'bots.systemInstructions.get', 'bots.transfer.read'])
    expect(REMOTE_BOT_METHODS).toMatchObject({ 'bots.offers.outcome': { capability: 'chat', mutating: false } })
    expect(REMOTE_BOT_METHODS).toMatchObject({
      'bots.chat.attachment': { capability: 'read', mutating: false },
      'bots.chat.file': { capability: 'read', mutating: false },
      'bots.files.list': { capability: 'read', mutating: false },
      'bots.chat.webPicture': { capability: 'read', mutating: false },
      'bots.stage': { capability: 'chat', mutating: true },
      'bots.send.open': { capability: 'chat', mutating: true },
      // An applet a message shows: read there, and its state saved there.
      'bots.applets.get': { capability: 'read', mutating: false },
      'bots.applets.state.get': { capability: 'read', mutating: false },
      'bots.applets.state.save': { capability: 'chat', mutating: true },
      'bots.botMessage.send': { capability: 'chat', mutating: true },
      'bots.botMessage.news': { capability: 'chat', mutating: true },
      'bots.botMessage.outbox': { capability: 'read', mutating: false },
      'bots.botMessage.outboxOutcome': { capability: 'chat', mutating: true },
      // A message another computer carries between two bots it reaches: a message to the bot, as chat is.
      'bots.botMessage.carry': { capability: 'chat', mutating: true },
      'bots.threadMessage.send': { capability: 'chat', mutating: true },
      'bots.memory.list': { capability: 'read', mutating: false },
      'bots.update': { capability: 'write', mutating: true },
      'bots.reminders.cancel': { capability: 'write', mutating: true },
      'bots.schedules.remove': { capability: 'write', mutating: true },
      'bots.permissions.revoke': { capability: 'write', mutating: true },
      'bots.memory.forget': { capability: 'write', mutating: true },
      'bots.memory.edit': { capability: 'write', mutating: true }
    })
    // Setting a bot up from another computer: write rows, and the reads behind About.
    expect(REMOTE_BOT_METHODS).toMatchObject({
      'bots.delete': { capability: 'write', mutating: true },
      'bots.model.get': { capability: 'read', mutating: false },
      'bots.model.choices': { capability: 'read', mutating: false },
      'bots.model.setSlots': { capability: 'write', mutating: true },
      'bots.model.setImage': { capability: 'write', mutating: true },
      'bots.devices.get': { capability: 'read', mutating: false },
      'bots.devices.set': { capability: 'write', mutating: true },
      // The owner's `/clear`, `/forget`, `/reset`, a custom slot of `/model`, and a new schedule.
      'bots.chat.clear': { capability: 'write', mutating: true },
      'bots.memory.wipe': { capability: 'write', mutating: true },
      'bots.reset': { capability: 'write', mutating: true },
      'bots.systemInstructions.get': { capability: 'read', mutating: false },
      'bots.systemInstructions.set': { capability: 'write', mutating: true },
      'bots.sandbox.get': { capability: 'read', mutating: false },
      'bots.sandbox.set': { capability: 'write', mutating: true },
      'bots.fileAccess.get': { capability: 'read', mutating: false },
      'bots.fileAccess.set': { capability: 'write', mutating: true },
      'bots.sandbox.install': { capability: 'write', mutating: false },
      'bots.sandbox.launch': { capability: 'write', mutating: true },
      'bots.sandbox.forward': { capability: 'write', mutating: true },
      'bots.model.setCustom': { capability: 'write', mutating: true },
      'bots.schedules.add': { capability: 'write', mutating: true }
    })
    // A bot's browser: its state read at Use; taking over, input, tabs, opening and Resume at Full, none of them kept.
    expect(REMOTE_BOT_METHODS).toMatchObject({
      'bots.browser.get': { capability: 'read', mutating: false },
      'bots.browser.open': { capability: 'write', mutating: false },
      'bots.browser.hold': { capability: 'write', mutating: false },
      'bots.browser.send': { capability: 'write', mutating: false },
      'bots.browser.tab': { capability: 'write', mutating: false },
      'bots.browser.resume': { capability: 'write', mutating: false }
    })
    // A memory export into a folder there, at Full.
    expect(REMOTE_BOT_METHODS['bots.memory.export']).toMatchObject({ capability: 'write', mutating: true })
    // What stays on the bot's own computer: the old single model and its own list.
    for (const name of ['bots.model.set', 'bots.personal.list'])
      expect(Object.keys(REMOTE_BOT_METHODS)).not.toContain(name)
  })
})

describe('what a phone sees of a bot', () => {
  it('drops attachment paths and instance ids', () => {
    const message: BotChatMessage = {
      seq: 1, id: 'm1', at, author: 'owner', kind: 'error', text: 'x', chips: [],
      attachments: [{ name: 'list.txt', path: '/home/me/bots/files/list.txt' }],
      error: { text: 'Sign in again', action: { kind: 'sign_in', label: 'Sign in', instanceId: 'claude:bots' } }
    }
    const seen = remoteBotMessage(message, BOT)
    expect(seen.attachments).toEqual([{ name: 'list.txt', mime: 'text/plain' }])
    expect(remoteBotMessage({ ...message, attachments: [{ name: 'Shot.PNG', path: '/home/me/bots/files/Shot.PNG' }, { name: 'x.svg', path: '/x.svg' }] }, BOT).attachments)
      .toEqual([{ name: 'Shot.PNG', mime: 'image/png', image: true }, { name: 'x.svg', mime: 'application/octet-stream' }])
    // A file's place is named only in the folder of the bot whose chat it is: another bot's file is named by its name.
    const OTHER = 'bot-ba9876543210'
    const placed = { ...message, attachments: [{ name: 'a.png', path: `/home/me/bots/files/${BOT}/a.png` }, { name: 'b.png', path: `/home/me/bots/files/${OTHER}/b.png` }] }
    expect(remoteBotMessage(placed, BOT).attachments).toEqual([{ name: 'a.png', mime: 'image/png', image: true, path: 'a.png' }, { name: 'b.png', mime: 'image/png', image: true }])
    expect(seen.error).toEqual({ text: 'Sign in again', action: { kind: 'sign_in', label: 'Sign in' } })
    expect(JSON.stringify(seen)).not.toMatch(/home\/me|claude:bots/)
    const summary = { id: BOT, name: 'Penny', error: { text: 'e', action: { kind: 'sign_in', label: 'Sign in', instanceId: 'claude:bots' } } } as BotSummary
    expect(remoteBotSummary(summary).error).toEqual({ text: 'e', action: { kind: 'sign_in', label: 'Sign in' } })
  })

  it('carries every thread the bot started, one on a further computer by its qualified id with that computer, and its words as they are', () => {
    const thread = (threadId: string, title: string, computer?: string): BotLaunchedThread => ({ threadId, title, status: 'running', startedAt: at, updatedAt: at, ...(computer ? { computer } : {}) })
    const far = qualifyId(newId('node'), 'far')
    const summary = { id: BOT, name: 'Penny', state: 'working', stateText: 'Managing 2 threads: Here, There', threads: [thread('here', 'Here'), thread(far, 'There', 'Studio')] } as BotSummary
    const seen = remoteBotSummary(summary)
    expect(seen.threads).toEqual(summary.threads)
    expect(seen.stateText).toBe('Managing 2 threads: Here, There')
    // A phone can't name a further computer: its lists keep the threads here, and "Managing …" names only those.
    const phone = phoneBotSummary(summary)
    expect(phone.threads?.map((listed) => listed.threadId)).toEqual(['here'])
    expect(phone.stateText).toBe('Managing Here')
    expect(phoneBotSummary({ ...summary, threads: [thread('here', 'Here')] }).stateText).toBe('Managing 2 threads: Here, There')
  })

  it('a phone gets the bot as its lists carry it, in a direct answer and in its feed; a computer gets every thread', async () => {
    const thread = (threadId: string, title: string): BotLaunchedThread => ({ threadId, title, status: 'running', startedAt: at, updatedAt: at })
    const far = qualifyId(newId('node'), 'far')
    const summary = { id: BOT, name: 'Penny', state: 'working', stateText: 'Managing 2 threads', threads: [thread('here', 'Here'), { ...thread(far, 'There'), computer: 'Studio', computerKey: 'ab'.repeat(32) }] } as BotSummary
    const reach = { canReach: () => true, level: () => 'use' as const, hiddenFor: () => undefined, isPhone: (node: string) => node === 'phone' }
    const phone = { caller: { node: 'phone', user: 'u' } } as unknown as RpcContext
    const ids = (bot: { threads?: BotLaunchedThread[] }) => bot.threads?.map((listed) => listed.threadId)
    const methods = remoteBotMethods({ bots: () => ({ get: () => ({ summary }), pause: () => ({ bot: summary }) }) as unknown as RemoteBotsPort, reach })
    expect(ids(((await call(methods, 'bots.get', { botId: BOT }, phone)) as { summary: BotSummary }).summary)).toEqual(['here'])
    expect(ids(((await call(methods, 'bots.get', { botId: BOT })) as { summary: BotSummary }).summary)).toEqual(['here', far])
    const feed = (reader: string) => {
      const services = {
        personalBots: { service: { list: () => ({ bots: [summary] }) }, feedTelling: () => ({ readSeq: 0 }), liveActivity: () => undefined },
        botReach: reach
      } as unknown as BotStreamsServices
      const snapshot = botsFeedSource(services, reader).snapshot()
      return (typeof snapshot === 'string' ? JSON.parse(snapshot) : JSON.parse(JSON.stringify(snapshot))) as { bots: BotSummary[] }
    }
    expect(ids(feed('phone').bots[0]!)).toEqual(['here'])
    expect(JSON.stringify(feed('phone'))).not.toContain('computerKey')
    expect(ids(feed('nod_computer').bots[0]!)).toEqual(['here', far])
  })

  it('a page fits one reply: the newest messages, the older ones on the next page', async () => {
    const messages = Array.from({ length: 10 }, (_, n): BotChatMessage => ({ seq: n + 1, id: `m${n + 1}`, at, author: 'bot', kind: 'text', text: 'x'.repeat(10_000), chips: [] }))
    const port = { get: () => ({}), chatListShown: async () => ({ messages }), filesFolderOf: () => '/no-files' } as unknown as RemoteBotsPort
    const page = (await call(remoteBotMethods({ bots: () => port }), 'bots.chat.list', { botId: BOT })) as { messages: BotChatMessage[] }
    expect(page.messages.length).toBeGreaterThan(0)
    expect(page.messages.length).toBeLessThan(10)
    expect(page.messages.at(-1)!.seq).toBe(10)
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(63 * 1024)
    // One message larger than a reply is cut.
    const huge = { get: () => ({}), chatListShown: async () => ({ messages: [{ ...messages[0]!, text: 'y'.repeat(100_000) }] }), filesFolderOf: () => '/no-files' } as unknown as RemoteBotsPort
    const one = (await call(remoteBotMethods({ bots: () => huge }), 'bots.chat.list', { botId: BOT })) as { messages: BotChatMessage[] }
    expect(one.messages).toHaveLength(1)
    expect(one.messages[0]!.text).toMatch(/the rest is on the computer\)$/)
    expect(Buffer.byteLength(JSON.stringify(one))).toBeLessThan(63 * 1024)
  })

  it('without bots on the computer, every method refuses plainly', async () => {
    const methods = remoteBotMethods({ bots: () => undefined })
    const error = await refused(() => call(methods, 'bots.get', { botId: BOT }))
    expect(error.code).toBe('conflict')
  })
})

describe('bot methods on a real bot', () => {
  let f: BotFixture
  let botId: string
  let methods: RpcMethod[]
  beforeEach(async () => {
    f = botFixture()
    botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    methods = remoteBotMethods({ bots: () => f.bots.service })
  })
  afterEach(() => f.close())

  it('chats: list, send (once per request id), mark read, and the bot detail', async () => {
    const sent = (await call(methods, 'bots.chat.send', { botId, text: 'Sort my notes', clientRequestId: 'phone-1' })) as { message: BotChatMessage }
    expect(sent.message).toMatchObject({ author: 'owner', text: 'Sort my notes' })
    await call(methods, 'bots.chat.send', { botId, text: 'Sort my notes', clientRequestId: 'phone-1' })
    const page = (await call(methods, 'bots.chat.list', { botId })) as { messages: BotChatMessage[] }
    expect(page.messages.filter((message) => message.text === 'Sort my notes')).toHaveLength(1)
    expect(page.messages).toEqual(chatOf(f, botId).map(remoteBotMessage))
    expect(await call(methods, 'bots.chat.markRead', { botId, seq: page.messages.at(-1)!.seq })).toEqual({})
    const detail = (await call(methods, 'bots.get', { botId })) as { summary: BotSummary }
    expect(detail.summary).toMatchObject({ id: botId, name: 'Penny', unread: 0 })
    expect(JSON.stringify(detail)).not.toMatch(/instanceId|some\/model/)
  })

  it('a send whose first run stopped with no known outcome is answered with the message it saved, found by its request id', async () => {
    const send = methods.find((entry) => entry.method === 'bots.chat.send')!
    const params = send.validate!({ botId, text: 'Sort my notes', clientRequestId: 'phone-lost' })
    // Nothing saved under that id yet: the send runs again.
    expect(await send.recover!(params, context)).toBeUndefined()
    const sent = (await call(methods, 'bots.chat.send', { botId, text: 'Sort my notes', clientRequestId: 'phone-lost' })) as { message: BotChatMessage }
    expect(await send.recover!(params, context)).toEqual({ message: sent.message })
    // Another bot's chat never answers for it.
    const other = (await createBot(f, { name: 'Otto', reply: 'Hi.' })).botId
    expect(await send.recover!(send.validate!({ botId: other, text: 'Sort my notes', clientRequestId: 'phone-lost' }), context)).toBeUndefined()
  })

  it('a device switches a permission off and restores it without another ask', async () => {
    const work = await f.bots.activate({ botId, input: 'Run', clientRequestId: 'switch-grant' })
    const turn = await start(f, work.id)
    turn.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'Run' })
    await finish(f, turn.payload, 'completed', { text: 'Asked.' })
    for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
    const permissionId = f.bots.service.get(botId).permissions.find((item) => item.title === 'run commands')!.id
    await call(methods, 'bots.permissions.set', { botId, permissionId, enabled: false })
    expect(f.store.activeGrant(botId)!.manifest.tools).not.toContain('shell')
    await call(methods, 'bots.permissions.set', { botId, permissionId, enabled: true })
    expect(f.store.activeGrant(botId)!.manifest.tools).toContain('shell')
    expect(f.store.openAsks(botId)).toHaveLength(0)
  })

  it('only a Full access device can switch Use your threads on; any reachable device can switch it off', async () => {
    const work = await f.bots.activate({ botId, input: 'Threads', clientRequestId: 'threads-switch-grant' })
    const turn = await start(f, work.id)
    turn.prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'Threads' })
    await finish(f, turn.payload, 'completed', { text: 'Asked.' })
    for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
    const permissionId = f.bots.service.get(botId).permissions.find((item) => item.title === 'use your threads')!.id
    await call(methods, 'bots.permissions.set', { botId, permissionId, enabled: false })
    expect((await refused(() => call(methods, 'bots.permissions.set', { botId, permissionId, enabled: true }))).code).toBe('forbidden')
    expect(f.bots.service.get(botId).permissions.find((item) => item.id === permissionId)?.enabled).toBe(false)
    const full = remoteBotMethods({ bots: () => f.bots.service, deviceLimit: () => 'full' })
    await call(full, 'bots.permissions.set', { botId, permissionId, enabled: true })
    expect(f.bots.service.get(botId).permissions.find((item) => item.id === permissionId)?.enabled).toBe(true)
  })

  it('pauses, resumes and creates a bot', async () => {
    expect(await call(methods, 'bots.personal.pause', { botId })).toMatchObject({ bot: { id: botId, state: 'paused' } })
    expect(await call(methods, 'bots.personal.resume', { botId })).toMatchObject({ bot: { id: botId } })
    // A bot made from another device reaches that device, so the computer keeps its Devices and the caller is a real node.
    const dir = mkdtempSync(join(tmpdir(), 'bots-create-reach-'))
    const store = new BotDeviceAccessStore(dir)
    const maker = botFixture({ deviceAccess: store })
    try {
      const phone = { caller: { node: newId('node'), user: 'u' } } as unknown as RpcContext
      const making = remoteBotMethods({ bots: () => maker.bots.service })
      const params = { look: { colour: 'teal', accessory: 'cap' }, name: 'Notes', description: 'Tidy my notes', clientRequestId: 'phone-c1' }
      const made = (await call(making, 'bots.create', params, phone)) as { bot: BotSummary }
      expect(made.bot).toMatchObject({ name: 'Notes', description: 'Tidy my notes' })
      const again = (await call(making, 'bots.create', params, phone)) as { bot: BotSummary }
      expect(again.bot.id).toBe(made.bot.id)
    } finally {
      maker.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses an unknown bot before the call is admitted', async () => {
    const error = await refused(() => call(methods, 'bots.chat.stop', { botId: 'bot-ffffffffffff' }))
    expect(error.code).toBe('stream_unknown')
  })

  it('stopping work the bot does not have stops nothing', async () => {
    expect(await call(methods, 'bots.work.stop', { botId, workId: 'act_00000000-0000-0000-0000-000000000000' })).toEqual({ stopped: false })
  })

  it('a device\'s change of the system instructions or the sandbox made from an old view is refused plainly as stale', async () => {
    const read = async () => (await call(methods, 'bots.systemInstructions.get', { botId, window: 'person' })) as { text: string; edited: boolean; revision: string }
    const before = await read()
    expect(before.revision).toMatch(/^[0-9a-f]{16}$/)
    const saved = (await call(methods, 'bots.systemInstructions.set', { botId, text: 'My own rules.', window: 'person', expectedRevision: before.revision })) as { edited: boolean; revision: string }
    expect(saved).toMatchObject({ edited: true })
    expect(saved.revision).not.toBe(before.revision)
    // A draft made from the old instructions: refused, as a refusal with its reason (never an uncertain outcome), and
    // nothing changes.
    const handle = (name: RemoteBotMethod, params: Record<string, unknown>) => methods.find((entry) => entry.method === name)!.handle(params, context)
    await expect(handle('bots.systemInstructions.set', { botId, text: 'An older draft.', window: 'person', expectedRevision: before.revision })).rejects.toSatisfy((error: unknown) => error instanceof RpcRefusal && error.reason === 'stale')
    await expect(handle('bots.systemInstructions.set', { botId, text: null, window: 'person', expectedRevision: before.revision })).rejects.toBeInstanceOf(RpcRefusal)
    expect(await read()).toMatchObject({ text: 'My own rules.', revision: saved.revision })
    // A device that names no revision saves as before.
    expect(await call(methods, 'bots.systemInstructions.set', { botId, text: 'Newer rules.', window: 'person' })).toMatchObject({ edited: true })
    expect(() => validateRemoteBotParams('bots.systemInstructions.set', { botId, text: 'x', window: 'person', expectedRevision: '' })).toThrow()
    // The sandbox, from a view that is no longer current: a refusal with its reason too.
    const { setting } = (await call(methods, 'bots.sandbox.get', { botId })) as { setting: { revision: number } }
    await expect(handle('bots.sandbox.set', { botId, window: 'person', sandbox: 'off', expectedRevision: setting.revision + 1 })).rejects.toSatisfy((error: unknown) => error instanceof RpcRefusal && error.reason === 'stale')
    await expect(handle('bots.sandbox.forward', { botId, window: 'person', change: { open: { port: 3000, to: 'browser' } }, expectedRevision: setting.revision + 1 })).rejects.toSatisfy((error: unknown) => error instanceof RpcRefusal && error.reason === 'stale')
    // A server another device closed already: that refusal is known too.
    await expect(handle('bots.sandbox.forward', { botId, window: 'person', change: { close: 'fwd_gone' }, expectedRevision: setting.revision })).rejects.toSatisfy((error: unknown) => error instanceof RpcRefusal && error.reason === 'forward_not_found')
    // Keep allowing that saved its allowance before the command was dropped changed something: never a plain refusal.
    vi.spyOn(f.bots.service, 'sandboxLaunch').mockRejectedValueOnce(Object.assign(new Error('The sandbox setting changed again before this command started, so it was dropped.'), { code: 'stale', details: { allowanceSaved: true } }))
    await expect(handle('bots.sandbox.launch', { botId, window: 'person', launchId: 'rem_1', answer: 'keep_allowing', expectedRevision: setting.revision })).rejects.toSatisfy((error: unknown) => !(error instanceof RpcRefusal))
  })

  it('saves a memory export into a folder here another computer could make a project, then answers its ask', async () => {
    await f.bots.service.chatSend({ botId, text: 'Export your memory', clientRequestId: 'm1' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload, prepared } = await start(f, activation.id)
    prepared.authority.escalate!({ permission: { ask: 'export_memory' }, reason: 'You asked.' })
    await finish(f, payload, 'completed', { text: 'Pick a folder.' })
    const card = chatOf(f, botId).at(-1)!.ask!
    expect(card.kind).toBe('export_memory')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-export-')))
    try {
      const data = join(root, 'data')
      const home = join(root, 'home')
      const place = join(root, 'exports')
      for (const folder of [data, join(home, '.ssh'), join(root, 'hidden', '.notes'), place]) mkdirSync(folder, { recursive: true })
      const exporting = remoteBotMethods({ bots: () => f.bots.service, saveFolders: { homes: () => [data], rules: () => ({ platform: process.platform, home, env: {} }) } })
      // The export as the desktop's writes it: a new folder in the one picked, its files in it.
      const exported = vi.spyOn(f.bots.service, 'memoryExport').mockImplementation(async (_bot, dir) => {
        mkdirSync(join(dir, 'bot-memory-penny'))
        writeFileSync(join(dir, 'bot-memory-penny', 'memory.md'), '')
        return { files: [join(dir, 'bot-memory-penny', 'memory.md')] }
      })
      // The folders another computer may not make a project are refused before anything is written, with their reason.
      for (const [dir, reason] of [
        [join(root, 'missing'), 'save_folder_missing'],
        [join(data, '..', 'data'), 'save_folder_data'],
        [join(home, '.ssh'), 'save_folder_hidden'],
        [home, 'save_folder_sensitive'],
        [join(root, 'hidden', '.notes'), 'save_folder_hidden']
      ] as const) {
        const error = await refused(() => call(exporting, 'bots.memory.export', { botId, dir }))
        expect(error).toMatchObject({ code: 'bad_request', details: { reason } })
      }
      // Without the rules this computer saves no export from another device at all.
      expect((await refused(() => call(methods, 'bots.memory.export', { botId, dir: place }))).code).toBe('conflict')
      expect((await refused(() => call(exporting, 'bots.memory.export', { botId, dir: 'relative/dir' }))).code).toBe('bad_request')
      expect(exported).not.toHaveBeenCalled()
      // A folder it could make a project: the export goes there, and its files are named by their place in it, never by
      // their full paths here.
      const { files } = (await call(exporting, 'bots.memory.export', { botId, dir: place })) as { files: string[] }
      expect(exported).toHaveBeenCalledWith(botId, realpathSync.native(place))
      expect(files).toEqual([join('bot-memory-penny', 'memory.md')])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
    // Its Allow is the device's to give too.
    await call(methods, 'bots.asks.answer', { botId, askId: card.askId, answer: 'allow' })
    expect(chatOf(f, botId).at(-1)!.ask!.status).not.toBe('open')
    // An ask that is not there is a plain refusal.
    const missing = await refused(() => call(methods, 'bots.asks.answer', { botId, askId: ASK, answer: 'allow' }))
    expect(missing.code).toBe('stream_unknown')
  })

  it('a phone can remove one automation exception without widening a grant', async () => {
    f.host.settings = { get: getDefaultSettings } as never
    const binding = { identity: 'mail', configDigest: 'same', schemaDigest: 'same' }
    f.host.mcp = { binding: () => binding, servers: () => [], offered: () => [] } as never
    const schedule = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'Send digest' }, 'owner')
    const manifest = { ...f.store.activeGrant(botId)!.manifest, mcp: [{ serverId: 'mail', tool: 'send', level: 'asks_first' as const }] }
    f.store.approve(botId, botManifestDigest(manifest), manifest)
    const request = { scheduleId: schedule.scheduleId, serverId: 'mail', tool: 'send' }
    const key = aloneKey(request)
    const place = { to: 'inbox@example.test' }
    const entry = { ...request, place, placeDigest: actionDigest(place), binding, promptDigest: actionDigest('Send digest'),
      arguments: argumentContract({ ...place, body: 'A plain message' }, 'phone-test-key'), grantedAt: f.store.now(),
      title: '‘Send digest’ sends to Inbox in Mail without asking', askTitle: 'let ‘Send digest’ send to Inbox in Mail without asking' }
    f.store.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, key, JSON.stringify(entry))
    expect(f.bots.service.get(botId).permissions.some(item => item.id === key)).toBe(true)
    const before = f.store.activeGrant(botId)!.digest
    await call(methods, 'bots.permissions.revoke', { botId, permissionId: key })
    expect(f.store.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, key)).toBeUndefined()
    expect(f.store.activeGrant(botId)!.digest).toBe(before)
  })

  it('a memory export that names its ask claims it first: a Not now or a message meanwhile settles nothing, and a retry writes nothing again', async () => {
    await f.bots.service.chatSend({ botId, text: 'Export your memory', clientRequestId: 'm-claim' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload, prepared } = await start(f, activation.id)
    prepared.authority.escalate!({ permission: { ask: 'export_memory' }, reason: 'You asked.' })
    await finish(f, payload, 'completed', { text: 'Pick a folder.' })
    const askId = chatOf(f, botId).at(-1)!.ask!.askId
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-export-claim-')))
    try {
      const place = join(root, 'exports')
      mkdirSync(place, { recursive: true })
      const exporting = remoteBotMethods({ bots: () => f.bots.service, saveFolders: { homes: () => [join(root, 'data')], rules: () => ({ platform: process.platform, home: join(root, 'home'), env: {} }) } })
      let write!: () => void
      const exported = vi.spyOn(f.bots.service, 'memoryExport').mockImplementation(async (_bot, dir) => {
        await new Promise<void>((resolve) => (write = resolve))
        return { files: [join(dir, 'bot-memory-penny', 'memory.md')] }
      })
      // A failed write leaves the ask open.
      exported.mockRejectedValueOnce(new Error('disk full'))
      await expect(call(exporting, 'bots.memory.export', { botId, dir: place, askId })).rejects.toBeDefined()
      expect(f.store.escalation(askId)?.status).toBe('open')
      const saving = call(exporting, 'bots.memory.export', { botId, dir: place, askId })
      await vi.waitFor(() => expect(write).toBeTypeOf('function'))
      // The owner taps Not now on another device, or a second export comes, while the files are written: each is refused
      // with its reason, plainly, and the ask stays the export's.
      expect(await refused(() => call(methods, 'bots.asks.answer', { botId, askId, answer: 'not_now' }))).toMatchObject({ code: 'conflict', details: { reason: 'ask_busy' } })
      expect(await refused(() => call(exporting, 'bots.memory.export', { botId, dir: place, askId }))).toMatchObject({ code: 'conflict', details: { reason: 'ask_busy' } })
      // Past the checks too (a claim taken after them): a refusal, never an uncertain outcome.
      await expect(f.bots.service.answer(botId, askId, 'not_now')).rejects.toMatchObject({ code: 'ask_busy' })
      const answer = methods.find((entry) => entry.method === 'bots.asks.answer')!
      await expect(answer.handle({ botId, askId, answer: 'not_now' }, context)).rejects.toBeInstanceOf(RpcRefusal)
      expect(f.store.escalation(askId)?.status).toBe('open')
      write()
      expect(await saving).toEqual({ files: [join('bot-memory-penny', 'memory.md')] })
      expect(f.store.escalation(askId)?.status).not.toBe('open')
      // A retry gets the same files, and nothing is written again.
      expect(await call(exporting, 'bots.memory.export', { botId, dir: place, askId })).toEqual({ files: [join('bot-memory-penny', 'memory.md')] })
      expect(exported).toHaveBeenCalledTimes(2)
      // Another folder for the same ask (a second device's stale picker) is told it was answered, and nothing is written.
      const other = join(root, 'elsewhere')
      mkdirSync(other, { recursive: true })
      expect(await refused(() => call(exporting, 'bots.memory.export', { botId, dir: other, askId }))).toMatchObject({ code: 'conflict', details: { reason: 'ask_answered' } })
      expect(exported).toHaveBeenCalledTimes(2)
      // An ask that is no memory export is refused before anything is written.
      expect(() => validateRemoteBotParams('bots.memory.export', { botId, dir: place, askId: 'nope' })).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a let-alone answer from another computer without changing authority, and takes it from a phone', async () => {
    await f.bots.service.chatSend({ botId, text: 'Ask', clientRequestId: 'alone' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload, prepared } = await start(f, activation.id)
    prepared.authority.escalate!({ permission: { ask: 'export_memory' }, reason: 'Ask' })
    await finish(f, payload, 'completed', { text: 'Allow?' })
    const ask = f.store.openAsks(botId)[0]!
    f.store.run('UPDATE bot_escalations SET permission_json = ? WHERE id = ?', JSON.stringify({ ask: 'let_alone', scheduleId: 's', serverId: 'mail', tool: 'send' }), ask.id)
    const before = f.store.all('SELECT * FROM bot_memory_state')
    const error = await refused(() => call(methods, 'bots.asks.answer', { botId, askId: ask.id, answer: 'allow' }))
    expect(error).toMatchObject({ code: 'forbidden', message: 'Answer this on the computer.', details: { reason: 'answer_on_computer' } })
    expect(f.store.escalation(ask.id)?.status).toBe('open')
    expect(f.store.all('SELECT * FROM bot_memory_state')).toEqual(before)
    // A phone carries only its person: its answer is taken, as one on this computer is.
    const phone = { caller: { node: 'phone', user: 'u' } } as unknown as RpcContext
    // A device that only says it is a phone (`isPhone`) is refused like any other computer.
    const saysPhone = remoteBotMethods({ bots: () => f.bots.service, reach: { canReach: () => true, level: () => 'full', isPhone: () => true, enrolledPhone: () => false } })
    expect(await refused(() => call(saysPhone, 'bots.asks.answer', { botId, askId: ask.id, answer: 'allow' }, phone))).toMatchObject({ details: { reason: 'answer_on_computer' } })
    const fromPhone = remoteBotMethods({ bots: () => f.bots.service, reach: { canReach: () => true, level: () => 'full', isPhone: () => true, enrolledPhone: (node: string) => node === 'phone' } })
    const answered = vi.spyOn(f.bots.service, 'answer')
    await call(fromPhone, 'bots.asks.answer', { botId, askId: ask.id, answer: 'not_now' }, phone)
    expect(answered).toHaveBeenCalledWith(botId, ask.id, 'not_now')
    expect(f.store.escalation(ask.id)?.status).not.toBe('open')
  })

  it('"use your threads" from a device: its message holds the turn to its own limit, and only a Full access device may Allow the card', async () => {
    let limit: PermissionMode = 'ask'
    methods = remoteBotMethods({ bots: () => f.bots.service, deviceLimit: (node) => (node === 'n' ? limit : 'full') })
    await call(methods, 'bots.chat.send', { botId, text: 'Start a thread to fix the login page', clientRequestId: 'phone-t1' })
    // The send answers once the message is saved; its turn starts behind it.
    await flush()
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    expect(f.bots.ownerTurn(activation.id)).toEqual({ limit: 'ask' })
    const { payload, prepared } = await start(f, activation.id)
    prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'You asked me to start one.' })
    await finish(f, payload, 'completed', { text: 'May I?' })
    const card = chatOf(f, botId).at(-1)!.ask!
    const error = await refused(() => call(methods, 'bots.asks.answer', { botId, askId: card.askId, answer: 'allow' }))
    expect(error).toMatchObject({ code: 'forbidden', message: 'Allow this on the computer.' })
    expect(f.store.activeGrant(botId)!.manifest.appTools).not.toContain('threads')
    // A device whose own limit here is Full access may allow it.
    limit = 'full'
    const answered = (await call(methods, 'bots.asks.answer', { botId, askId: card.askId, answer: 'allow' })) as { message: BotChatMessage }
    expect(answered.message.ask).toMatchObject({ askId: card.askId, status: 'allowed' })
    expect(f.store.activeGrant(botId)!.manifest.appTools).toContain('threads')
  })

  it('"use your threads": a device with no limit on record is held to Accept edits, the device settings\' default, as the service wires it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bots-device-limit-'))
    const db = new NetDatabase({ profileDir: dir })
    try {
      const policy = new SqliteNodePolicy(db, systemClock)
      methods = remoteBotMethods({ bots: () => f.bots.service, deviceLimit: botDeviceLimitFrom(policy) })
      await call(methods, 'bots.chat.send', { botId, text: 'Start a thread', clientRequestId: 'phone-t3' })
      const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
      expect(f.bots.ownerTurn(activation.id)).toEqual({ limit: 'accept_edits' })
      // A device whose limit is on record is held to it.
      const phone = newId('node')
      policy.set(phone, { maxPermissionMode: 'ask' })
      expect(botDeviceLimitFrom(policy)(phone)).toBe('ask')
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('"use your threads": Not now works from any device, and with no device settings wired at all a device is held to Ask', async () => {
    methods = remoteBotMethods({ bots: () => f.bots.service })
    await call(methods, 'bots.chat.send', { botId, text: 'Start a thread', clientRequestId: 'phone-t2' })
    await flush()
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    expect(f.bots.ownerTurn(activation.id)).toEqual({ limit: 'ask' })
    const { payload, prepared } = await start(f, activation.id)
    prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'You asked.' })
    await finish(f, payload, 'completed', { text: 'May I?' })
    const card = chatOf(f, botId).at(-1)!.ask!
    expect((await refused(() => call(methods, 'bots.asks.answer', { botId, askId: card.askId, answer: 'allow' }))).code).toBe('forbidden')
    const answered = (await call(methods, 'bots.asks.answer', { botId, askId: card.askId, answer: 'not_now' })) as { message: BotChatMessage }
    expect(answered.message.ask).toMatchObject({ status: 'not_now' })
  })

  it('answers a question with a tap, as a message from that device, and refuses one answered elsewhere before anything is written', async () => {
    methods = remoteBotMethods({ bots: () => f.bots.service, deviceLimit: () => 'accept_edits' })
    await f.bots.service.chatSend({ botId, text: 'Find me a flat', clientRequestId: 'q-1' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, activation.id)
    expect(f.bots.tools.questions!.ask(botId, activation.id, [{ spec: { question: 'Which flat?', choices: [{ label: 'Flat A' }, { label: 'Flat B' }], other: true } }]).asked).toBe(true)
    await finish(f, payload, 'completed', { text: 'Two to pick from.' })
    const bubble = chatOf(f, botId).find((message) => message.question)!
    const questionId = bubble.question!.questionId
    const tapped = (await call(methods, 'bots.questions.answer', { botId, questionId, choice: 'Flat B', clientRequestId: 'phone-q1' })) as { message: BotChatMessage; question: BotChatMessage }
    expect(tapped.message).toMatchObject({ author: 'owner', text: 'Flat B', answers: { questionId, tapped: true } })
    expect(tapped.question.question).toMatchObject({ status: 'answered', answer: 'Flat B' })
    // Its turn is the device's message: held to the device's limit, and dropped if the device loses the bot.
    const turn = f.store.activation(tapped.message.activationId!)!
    expect(turn.trigger).toMatchObject({ kind: 'manual', owner: { limit: 'accept_edits', node: 'n' } })
    // Answered: another device's tap is refused plainly, and nothing more is written.
    const rows = chatOf(f, botId).length
    const error = await refused(() => call(methods, 'bots.questions.answer', { botId, questionId, choice: 'Flat A', clientRequestId: 'phone-q2' }))
    expect(error).toMatchObject({ code: 'conflict', message: 'This was already answered.' })
    expect(chatOf(f, botId)).toHaveLength(rows)
    const missing = await refused(() => call(methods, 'bots.questions.answer', { botId, questionId: 'q_00000000-0000-0000-0000-000000000000', choice: 'Flat A', clientRequestId: 'phone-q3' }))
    expect(missing.code).toBe('stream_unknown')
    expect(() => validateRemoteBotParams('bots.questions.answer', { botId, questionId, choice: 'x'.repeat(41), clientRequestId: 'r' })).toThrow(NetError)
    expect(() => validateRemoteBotParams('bots.questions.answer', { botId, questionId: 'nope', choice: 'Flat A', clientRequestId: 'r' })).toThrow(NetError)
  })

  it('the lists carry the bots, and push again when a bot changes', async () => {
    const services = {
      threads: Object.assign(new EventEmitter(), { listAllThreads: () => [] }),
      projects: { listProjects: () => [] },
      orchestrator: Object.assign(new EventEmitter(), { getTurnSnapshot: () => ({}) }),
      threadRuntimes: Object.assign(new EventEmitter(), { getActivitySnapshot: () => ({}) }),
      questions: new EventEmitter(),
      events: new EventEmitter(),
      platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } },
      personalBots: f.bots
    } as unknown as ListsServices
    const timeouts: Array<() => void> = []
    const timers = {
      setTimeout: (run: () => void) => timeouts.push(run),
      clearTimeout: () => undefined,
      setInterval: () => 0,
      clearInterval: () => undefined
    }
    const lists = new MmsListsSource(services, timers)
    expect(lists.snapshot().bots).toMatchObject([{ id: botId, name: 'Penny', state: 'idle', last: { text: 'Hello.', author: 'bot' } }])
    expect(new MmsListsSource({ ...services, personalBots: null } as ListsServices).snapshot().bots).toEqual([])
    let pushes = 0
    const stop = lists.watch(() => pushes++)
    f.bots.service.pause(botId)
    timeouts.splice(0).forEach((run) => run())
    expect(pushes).toBe(1)
    expect(lists.snapshot().bots[0]).toMatchObject({ state: 'paused' })
    // A live chip of the bot's working activation, cleared with null.
    await f.bots.service.resume(botId)
    await f.bots.service.chatSend({ botId, text: 'Look it up', clientRequestId: 'm3' })
    const working = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    timeouts.splice(0).forEach((run) => run())
    f.bots.publishActivity({ botId, activationId: working.id, chip: { icon: 'web', text: 'Searching', live: true } })
    timeouts.splice(0).forEach((run) => run())
    expect(lists.snapshot().bots[0]!.activity).toEqual({ icon: 'web', text: 'Searching', live: true })
    f.bots.publishActivity({ botId, activationId: working.id, chip: null })
    timeouts.splice(0).forEach((run) => run())
    expect(lists.snapshot().bots[0]!.activity).toBeUndefined()
    expect(pushes).toBeGreaterThanOrEqual(4)
    // The bot's words for what it is doing now: a change of them alone pushes the lists again, and the turn's end clears them.
    const { payload } = await start(f, working.id)
    timeouts.splice(0).forEach((run) => run())
    const before = pushes
    const said = (id: string, role: ChatMessage['role'], content: string, kind?: ChatMessage['kind']): ChatMessage => ({ id, role, content, timestamp: '2026-11-14T10:00:00.000Z', turnId: 't1', ...(kind ? { kind } : {}) })
    f.bots.stepStarted(`thread:bot:${botId}`, () => [said('u1', 'user', 'Look it up'), said('a1', 'assistant', 'Checking prices now'), said('c1', 'assistant', '', 'tool_call')])
    timeouts.splice(0).forEach((run) => run())
    expect(pushes).toBe(before + 1)
    expect(lists.snapshot().bots[0]!.status).toBe('Checking prices now')
    await finish(f, payload, 'completed', { text: 'Found it.' })
    timeouts.splice(0).forEach((run) => run())
    expect(lists.snapshot().bots[0]).not.toHaveProperty('status')
    stop()
    expect(f.bots.events.listenerCount('activity')).toBe(0)
  })
})

describe('the bot level of the calling device', () => {
  const params: Record<RemoteBotMethod, unknown> = {
      'bots.get': { botId: BOT },
      'bots.chat.list': { botId: BOT },
      'bots.chat.attachment': { botId: BOT, messageId: 'm1', index: 0 },
      'bots.chat.file': { botId: BOT, path: 'a.png' },
      'bots.files.list': { botId: BOT },
      'bots.stage': { botId: BOT, clientRequestId: 's1', offset: 0, dataB64: 'aGk=', name: 'a.png', size: 2 },
      'bots.send.open': { botId: BOT, send: `snd_${'1'.repeat(32)}`, items: [{ size: 2, blob: `blb_${'1'.repeat(64)}` }] },
      'bots.applets.get': { botId: BOT, messageId: 'm1', appletId: 'a1', revisionId: 'r1' },
      'bots.applets.state.get': { botId: BOT, messageId: 'm1', appletId: 'a1', revisionId: 'r1' },
      'bots.applets.state.save': { botId: BOT, messageId: 'm1', appletId: 'a1', revisionId: 'r1', state: { n: 1 } },
      'bots.memory.list': { botId: BOT },
      'bots.chat.send': { botId: BOT, text: 'Hi', clientRequestId: 'r1' },
      'bots.botMessage.send': { botId: BOT, from: { botId: 'bot-0123456789ac', name: 'Loki', chain: 1 }, message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000000' },
      'bots.botMessage.news': { botId: BOT, from: { botId: 'bot-0123456789ac', name: 'Loki' }, messageId: '00000000-0000-4000-8000-000000000000', clientRequestId: '00000000-0000-4000-8000-000000000002', state: 'done', text: 'Done.' },
      'bots.botMessage.outbox': { botId: BOT },
      'bots.botMessage.carry': { botId: BOT, kind: 'tag', from: { route: '00000000-0000-4000-8000-000000000005', name: 'Loki' }, text: '@Alpha hi', clientRequestId: '00000000-0000-4000-8000-000000000004' },
      'bots.botMessage.outboxOutcome': { botId: BOT, id: '00000000-0000-4000-8000-000000000000', state: 'delivered', clientRequestId: '00000000-0000-4000-8000-000000000003' },
      'bots.threadMessage.send': { botId: BOT, thread: { id: 'thread-1', title: 'Desk' }, message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000001' },
      'bots.offers.outcome': { botId: BOT, offerId: '0d6b3b62-8a5b-4b0c-9f1e-2f6c1d1a7b10', state: 'delivered', to: 'Alpha' },
      'bots.chat.stop': { botId: BOT },
      'bots.work.stop': { botId: BOT, workId: 'act_00000000-0000-0000-0000-000000000000' },
      'bots.chat.markRead': { botId: BOT, seq: 1 },
      'bots.asks.answer': { botId: BOT, askId: ASK, answer: 'allow' },
      'bots.actions.answer': { botId: BOT, actionId: 'action_1', digest: 'digest', answer: 'send' },
      'bots.chainHold.answer': { botId: BOT, holdId: 'bhold_1', answer: 'stop', window: 'person' },
      'bots.secrets.share': { botId: BOT, fields: [{ name: 'API_KEY' }], values: ['synthetic-value'], expiry: '1d', window: 'person' },
      'bots.secrets.list': { botId: BOT, window: 'person' },
      'bots.secrets.revoke': { botId: BOT, shareId: 'share-1', window: 'person' },
      'bots.questions.answer': { botId: BOT, questionId: 'q_00000000-0000-0000-0000-000000000000', choice: 'Yes', clientRequestId: 'r-q' },
      'bots.personal.pause': { botId: BOT },
      'bots.personal.resume': { botId: BOT },
      'bots.create': { look: { colour: 'teal', accessory: 'cap' }, description: 'Tidy', clientRequestId: 'c1' },
      'bots.update': { botId: BOT, name: 'Pip' },
      'bots.reminders.snooze': { botId: BOT, messageId: 'm1', choice: '10m' },
      'bots.chat.react': { botId: BOT, messageId: 'm1', emoji: '👍' },
      'bots.chat.webPicture': { botId: BOT, messageId: 'm1', src: 'https://example.com/a.png' },
      'bots.reminders.cancel': { botId: BOT, reminderId: 'rem_00000000-0000-0000-0000-000000000000' },
      'bots.schedules.remove': { botId: BOT, scheduleId: 'daily' },
      'bots.permissions.set': { botId: BOT, permissionId: 'p1', enabled: false },
      'bots.permissions.revoke': { botId: BOT, permissionId: 'p1' },
      'bots.memory.forget': { botId: BOT, id: 'm1' },
      'bots.memory.export': { botId: BOT, dir: tmpdir() },
      'bots.memory.edit': { botId: BOT, id: 'm1', text: 'Call me Sam.' },
      'bots.delete': { botId: BOT },
      'bots.chat.clear': { botId: BOT },
      'bots.memory.wipe': { botId: BOT },
      'bots.reset': { botId: BOT },
      'bots.systemInstructions.get': { botId: BOT, window: 'person' },
      'bots.systemInstructions.set': { botId: BOT, text: 'My own rules.', window: 'person' },
      'bots.sandbox.get': { botId: BOT },
      'bots.sandbox.set': { botId: BOT, sandbox: 'off', window: 'person' },
      'bots.fileAccess.get': { botId: BOT },
      'bots.fileAccess.set': { botId: BOT, change: { remove: 'wholeComputer' }, expectedRevision: 0, window: 'person' },
      'bots.sandbox.install': { botId: BOT, window: 'person' },
      'bots.sandbox.launch': { botId: BOT, launchId: 'rem_1', answer: 'allow_once', expectedRevision: 1, window: 'person' },
      'bots.sandbox.forward': { botId: BOT, change: { close: 'fw1' }, expectedRevision: 1, window: 'person' },
      'bots.model.setCustom': { botId: BOT, name: 'iosdev', pick: null },
      'bots.schedules.add': { botId: BOT, when: { kind: 'interval', minutes: 60 }, prompt: 'Check the servers.' },
      'bots.model.get': { botId: BOT },
      'bots.model.choices': {},
      'bots.model.setSlots': { botId: BOT, oneWork: true },
      'bots.model.setImage': { botId: BOT, pick: null },
      'bots.devices.get': { botId: BOT },
    'bots.devices.set': { botId: BOT, access: { mode: 'this_computer' } },
    'bots.browser.get': { botId: BOT },
    'bots.browser.open': { botId: BOT },
    'bots.browser.hold': { botId: BOT, viewId: 'v1', request: { op: 'take' } },
    'bots.browser.send': { botId: BOT, viewId: 'v1', holdId: 'hold_1', inputs: [{ seq: 1, input: { kind: 'back' } }] },
    'bots.transfer.prepare': { botId: BOT, transferId: 'trf_12345678' },
    'bots.transfer.read': { botId: BOT, transferId: 'trf_12345678', kind: 'bundle', offset: 0 },
    'bots.transfer.finalize': { botId: BOT, transferId: 'trf_12345678', action: 'abort' },
    'bots.transfer.import': { transferId: 'trf_12345678', op: 'abort' },
    'bots.browser.tab': { botId: BOT, viewId: 'v1', request: { op: 'new' } },
    'bots.browser.resume': { botId: BOT, viewId: 'v1', holdId: 'hold_1', requestId: 'ask-1' }
  }
  const names = Object.keys(REMOTE_BOT_METHODS) as RemoteBotMethod[]
  /** The rows another device may call at Use; every other remote row needs Full. */
  const USE_ROWS = ['bots.botMessage.send', 'bots.botMessage.news', 'bots.botMessage.outbox', 'bots.botMessage.outboxOutcome', 'bots.botMessage.carry', 'bots.threadMessage.send', 'bots.offers.outcome', 'bots.get', 'bots.chat.list', 'bots.chat.attachment', 'bots.chat.file', 'bots.files.list', 'bots.stage', 'bots.send.open', 'bots.applets.get', 'bots.applets.state.get', 'bots.applets.state.save', 'bots.memory.list', 'bots.chat.send', 'bots.chat.stop', 'bots.work.stop', 'bots.chat.markRead', 'bots.questions.answer', 'bots.reminders.snooze', 'bots.chat.react', 'bots.chat.webPicture', 'bots.actions.answer', 'bots.chainHold.answer', 'bots.secrets.share', 'bots.secrets.list', 'bots.secrets.revoke', 'bots.browser.get']
  /** Methods over a port that counts every read, for a device at `level`. */
  const counted = (level: BotLevel) => {
    const seen = { reads: 0 }
    const port = new Proxy({}, { get: () => () => { seen.reads++; return {} } }) as RemoteBotsPort
    return { seen, methods: remoteBotMethods({ bots: () => port, reach: { level: () => level, canReach: () => true } }) }
  }
  /** The gate's refusal of `name`, at every way in: a new call, its run, and its saved result's lookup. */
  const gateRefusals = async (methods: RpcMethod[], name: RemoteBotMethod): Promise<unknown[]> => {
    const method = methods.find((entry) => entry.method === name)!
    const reasons: unknown[] = []
    const reason = (error: unknown) => (error as NetError).details && ((error as NetError).details as { reason?: unknown }).reason
    await call(methods, name, params[name]).catch((error) => reasons.push(reason(error)))
    // The handler refuses too, for a call admitted just before the level went down.
    await Promise.resolve().then(() => method.handle(params[name], context)).catch((error) => reasons.push(reason(error)))
    try {
      method.authorizeResult!('exec-1', context.caller)
    } catch (error) {
      reasons.push(reason(error))
    }
    return reasons
  }

  it('Off: every method refuses before it reads anything', async () => {
    const { seen, methods } = counted('off')
    for (const name of names) {
      const error = await refused(() => call(methods, name, params[name]))
      expect(error).toMatchObject({ code: 'forbidden', details: { reason: 'bots_off' } })
      expect(await gateRefusals(methods, name), name).toEqual(['bots_off', 'bots_off', 'bots_off'])
    }
    expect(seen.reads).toBe(0)
  })

  it('Use: chat, answers, stop and reading pass; every other row refuses with its own reason before it reads anything', async () => {
    const { seen, methods } = counted('use')
    for (const name of names.filter((item) => !USE_ROWS.includes(item))) {
      const error = await refused(() => call(methods, name, params[name]))
      expect(error, name).toMatchObject({ code: 'forbidden', details: { reason: 'bots_full_needed' } })
      expect(await gateRefusals(methods, name), name).toEqual(['bots_full_needed', 'bots_full_needed', 'bots_full_needed'])
    }
    expect(seen.reads).toBe(0)
    for (const name of USE_ROWS as RemoteBotMethod[]) {
      // Past the gate the fake port answers nonsense, so a call may still fail, but never on the device's level.
      for (const reason of await gateRefusals(methods, name)) expect(String(reason), name).not.toMatch(/^bots_/)
    }
    expect(seen.reads).toBeGreaterThan(0)
  })

  it('Full: no row is refused for the level', async () => {
    const { methods } = counted('full')
    for (const name of names) for (const reason of await gateRefusals(methods, name)) expect(String(reason), name).not.toMatch(/^bots_/)
  })

  it('reads the level on every call, so a lowered level applies to the next request', async () => {
    let level: BotLevel = 'full'
    const port = new Proxy({}, { get: () => () => ({}) }) as RemoteBotsPort
    const methods = remoteBotMethods({ bots: () => port, reach: { level: () => level, canReach: () => true } })
    const pause = methods.find((entry) => entry.method === 'bots.personal.pause')!
    pause.authorize!(params['bots.personal.pause'], context)
    level = 'use'
    await expect(Promise.resolve().then(() => pause.handle(params['bots.personal.pause'], context))).rejects.toMatchObject({ details: { reason: 'bots_full_needed' } })
  })

  it("a kept command's card answered where it is no longer kept is a plain refusal, never an uncertain outcome", async () => {
    const gone = Object.assign(new Error('This command is no longer waiting.'), { code: 'launch_gone' })
    const port = new Proxy({}, { get: (_target, key) => (key === 'sandboxLaunch' ? () => Promise.reject(gone) : key === 'then' ? undefined : () => ({})) }) as RemoteBotsPort
    const methods = remoteBotMethods({ bots: () => port, reach: { level: () => 'full', canReach: () => true } })
    await expect(call(methods, 'bots.sandbox.launch', params['bots.sandbox.launch'])).rejects.toMatchObject({ code: 'conflict', details: { reason: 'launch_gone' } })
  })
})

describe('Full bot access never widens thread access', () => {
  let f: BotFixture
  let botId: string
  beforeEach(async () => {
    f = botFixture()
    botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
  })
  afterEach(() => f.close())
  const at = (level: BotLevel, limit: PermissionMode) =>
    remoteBotMethods({ bots: () => f.bots.service, deviceLimit: () => limit, reach: { level: () => level, canReach: () => true } })

  it('a Full device whose thread ceiling is below Full access sets the bot up, but cannot turn on Allow everything', async () => {
    const methods = at('full', 'accept_edits')
    expect(await call(methods, 'bots.update', { botId, name: 'Pip' })).toMatchObject({ bot: { name: 'Pip' } })
    expect(await call(methods, 'bots.personal.pause', { botId })).toMatchObject({ bot: { state: 'paused' } })
    const error = await refused(() => call(methods, 'bots.permissions.set', { botId, permissionId: BOT_FULL_TRUST_PERMISSION, enabled: true }))
    // Its reason crosses the wire, so the window says it in these words, naming the computer.
    expect(error).toMatchObject({ code: 'forbidden', message: 'Allow this on the computer.', details: { reason: 'full_access_needed' } })
    expect(f.bots.service.get(botId).fullTrust).not.toBe(true)
    // With a Full access ceiling it may, and turning it off needs no ceiling.
    await call(at('full', 'full'), 'bots.permissions.set', { botId, permissionId: BOT_FULL_TRUST_PERMISSION, enabled: true })
    expect(f.bots.service.get(botId).fullTrust).toBe(true)
    await call(methods, 'bots.permissions.set', { botId, permissionId: BOT_FULL_TRUST_PERMISSION, enabled: false })
    expect(f.bots.service.get(botId).fullTrust).toBe(false)
    // A Use device cannot, whatever its ceiling.
    const use = await refused(() => call(at('use', 'full'), 'bots.permissions.set', { botId, permissionId: BOT_FULL_TRUST_PERMISSION, enabled: true }))
    expect(use).toMatchObject({ code: 'forbidden', details: { reason: 'bots_full_needed' } })
  })

  it('a Full device whose thread ceiling is below Full access cannot Allow "use your threads"; a Use device answers no ask', async () => {
    await f.bots.service.chatSend({ botId, text: 'Start a thread', clientRequestId: 'ceiling-1' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload, prepared } = await start(f, activation.id)
    prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'You asked me to start one.' })
    await finish(f, payload, 'completed', { text: 'May I?' })
    const card = chatOf(f, botId).at(-1)!.ask!
    const allow = { botId, askId: card.askId, answer: 'allow' }
    expect(await refused(() => call(at('full', 'auto'), 'bots.asks.answer', allow))).toMatchObject({ code: 'forbidden', message: 'Allow this on the computer.' })
    expect(await refused(() => call(at('use', 'full'), 'bots.asks.answer', allow))).toMatchObject({ details: { reason: 'bots_full_needed' } })
    expect(f.store.activeGrant(botId)!.manifest.appTools).not.toContain('threads')
    const answered = (await call(at('full', 'full'), 'bots.asks.answer', allow)) as { message: BotChatMessage }
    expect(answered.message.ask).toMatchObject({ askId: card.askId, status: 'allowed' })
  })
})

describe('files and About from another device', () => {
  let f: BotFixture
  let botId: string
  let methods: RpcMethod[]
  let dir: string
  beforeEach(async () => {
    f = botFixture()
    botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    methods = remoteBotMethods({ bots: () => f.bots.service })
    dir = mkdtempSync(join(tmpdir(), 'remote-bot-files-'))
  })
  afterEach(() => {
    f.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const png = (size: number): Buffer => {
    const data = Buffer.alloc(size, 7)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data)
    return data
  }
  const sendWith = async (files: Array<{ name: string; data: Buffer }>): Promise<BotChatMessage> => {
    const attachments = files.map((file) => {
      const path = join(dir, file.name)
      writeFileSync(path, file.data)
      return { name: file.name, path }
    })
    const { message } = await f.bots.service.chatSend({ botId, text: 'Look', attachments, clientRequestId: `img-${files.length}-${files[0]!.name}` })
    return message
  }

  type FilePage = { name: string; mime: string; size: number; offset: number; dataB64: string; image?: true }
  /** Reads a whole file of the bot's files folder the way another device does, a page at a time. */
  const readFile = async (path: string, from = methods, id = botId): Promise<{ first: FilePage; data: Buffer; pages: number }> => {
    const parts: Buffer[] = []
    let first: FilePage | undefined
    for (let offset = 0; ;) {
      const page = (await call(from, 'bots.chat.file', { botId: id, path, ...(offset ? { offset } : {}) })) as FilePage
      first ??= page
      expect(page.offset).toBe(offset)
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(63 * 1024)
      const bytes = Buffer.from(page.dataB64, 'base64')
      parts.push(bytes)
      offset += bytes.length
      if (offset >= page.size) break
    }
    return { first: first!, data: Buffer.concat(parts), pages: parts.length }
  }

  const expectNoPathLeak = (value: unknown, folder: string): void => {
    const serialized = JSON.stringify(value)
    expect(serialized).not.toContain(folder)
    expect(serialized).not.toContain(JSON.stringify(folder).slice(1, -1))
  }

  it('reads any file of the bot\'s files folder in pages, by its place there, never its path', async () => {
    const data = png(100 * 1024)
    const message = await sendWith([{ name: 'shot.png', data }, { name: 'notes.txt', data: Buffer.from('hi') }])
    const page = (await call(methods, 'bots.chat.list', { botId })) as { messages: Array<{ id: string; attachments?: Array<{ path?: string }> }> }
    const row = page.messages.find((entry) => entry.id === message.id)!
    expect(row.attachments).toEqual([
      { name: 'shot.png', mime: 'image/png', image: true, path: expect.stringMatching(/^attachments\/\d{4}-\d\d-\d\d\/shot\.png$/) },
      { name: 'notes.txt', mime: 'text/plain', path: expect.stringMatching(/^attachments\/\d{4}-\d\d-\d\d\/notes\.txt$/) }
    ])
    // Its place inside the folder, never where the folder or the owner's file is on this computer.
    expectNoPathLeak(page, dir)
    expectNoPathLeak(page, f.bots.service.filesFolderOf(botId))
    const picture = await readFile(row.attachments![0]!.path!)
    expect(picture.first).toMatchObject({ name: 'shot.png', mime: 'image/png', size: data.length, image: true })
    expect(picture.pages).toBe(3)
    expect(picture.data.equals(data)).toBe(true)
    // Any file, not only pictures.
    const notes = await readFile(row.attachments![1]!.path!)
    expect(notes.first).toMatchObject({ name: 'notes.txt', mime: 'text/plain', size: 2 })
    expect(notes.first.image).toBeUndefined()
    expect(notes.data.toString()).toBe('hi')
  })

  it('describes each picture a message shows by its place there, with its size and hash, before a byte is read', async () => {
    // A real PNG header: 640 by 480.
    const data = png(100 * 1024)
    Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0x80, 0, 0, 1, 0xe0]).copy(data, 8)
    const outside = join(dir, 'outside.png')
    writeFileSync(outside, data)
    const attachments = [{ name: 'shot.png', path: join(dir, 'shot.png') }]
    writeFileSync(attachments[0]!.path, data)
    const { message } = await f.bots.service.chatSend({ botId, text: `Look ![elsewhere](${outside})`, attachments, clientRequestId: 'described' })
    type Page = { messages: Array<{ id: string; text?: string; attachments?: Array<{ path?: string }>; pictures?: Record<string, unknown> }> }
    // A list waits for a file's description only so long (a busy disk sends the message without it, and the next list
    // has it), so read until it comes.
    const described = async (expected: (place: string) => unknown) => vi.waitFor(async () => {
      const read = (await call(methods, 'bots.chat.list', { botId })) as Page
      const found = read.messages.find((entry) => entry.id === message.id)!
      expect(found.pictures).toEqual(expected(found.attachments![0]!.path!))
      return { page: read, row: found }
    }, { timeout: 5000, interval: 20 })
    const hash = createHash('sha256').update(data).digest('hex')
    // By its place in the bot's folder only: the owner's file elsewhere is no key another device can read.
    const { page, row } = await described((place) => ({ [place]: { width: 640, height: 480, hash } }))
    const place = row.attachments![0]!.path!
    // The owner's own message text mentions `outside`; nothing else in the page (attachments, pictures) may leak a host path.
    const pageWithoutText = { ...page, messages: page.messages.map(({ text: _text, ...rest }) => rest) }
    expectNoPathLeak(pageWithoutText, dir)
    expectNoPathLeak(pageWithoutText, f.bots.service.filesFolderOf(botId))
    // The first page says it too when asked (version 2), for a message that did not.
    const first = (await call(methods, 'bots.chat.file', { botId, path: place, describe: true })) as { info?: unknown }
    expect(first.info).toEqual({ width: 640, height: 480, hash })
    // The bot writes a new picture at the same place: the next page describes the new bytes.
    const copy = join(f.bots.service.filesFolderOf(botId), ...place.split('/'))
    const changed = Buffer.from(data)
    changed[changed.length - 1] = 1
    writeFileSync(copy, changed)
    utimesSync(copy, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
    await described(() => ({ [place]: { width: 640, height: 480, hash: createHash('sha256').update(changed).digest('hex') } }))
  })

  // `bots.chat.attachment` stays for the phone app until it moves to `bots.chat.file` (#2023).
  it('reads an image of the chat in parts by its message and place among its files, never its path', async () => {
    const data = png(100 * 1024)
    const message = await sendWith([{ name: 'shot.png', data }, { name: 'notes.txt', data: Buffer.from('hi') }])
    const page = (await call(methods, 'bots.chat.list', { botId })) as { messages: Array<{ id: string; attachments?: unknown }> }
    expectNoPathLeak(page, dir)
    const parts: Buffer[] = []
    for (let offset = 0; ;) {
      const part = (await call(methods, 'bots.chat.attachment', { botId, messageId: message.id, index: 0, offset })) as { name: string; mime: string; size: number; offset: number; dataB64: string }
      expect(part).toMatchObject({ name: 'shot.png', mime: 'image/png', size: data.length, offset })
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(63 * 1024)
      const bytes = Buffer.from(part.dataB64, 'base64')
      parts.push(bytes)
      offset += bytes.length
      if (offset >= part.size) break
    }
    expect(parts.length).toBe(3)
    expect(Buffer.concat(parts).equals(data)).toBe(true)
    // A file that is not an image, and a file past the list, are refused.
    expect((await refused(() => call(methods, 'bots.chat.attachment', { botId, messageId: message.id, index: 1 }))).code).toBe('conflict')
    expect((await refused(() => call(methods, 'bots.chat.attachment', { botId, messageId: message.id, index: 2 }))).code).toBe('stream_unknown')
    expect((await refused(() => call(methods, 'bots.chat.attachment', { botId, messageId: 'nope', index: 0 }))).code).toBe('stream_unknown')
  })

  it('refuses an image by message that is too large, not what its name says, or outside the bot\'s files', async () => {
    const big = await sendWith([{ name: 'big.png', data: png(1536 * 1024 + 1) }])
    expect((await refused(() => call(methods, 'bots.chat.attachment', { botId, messageId: big.id, index: 0 }))).code).toBe('too_large')
    const fake = await sendWith([{ name: 'fake.png', data: Buffer.from('<svg onload="x()"/>') }])
    expect((await refused(() => call(methods, 'bots.chat.attachment', { botId, messageId: fake.id, index: 0 }))).code).toBe('conflict')
    // A row that names a file anywhere else (it never does) is not read.
    const outside = join(dir, 'outside.png')
    writeFileSync(outside, png(100))
    f.store.run('UPDATE bot_messages SET attachments_json = ? WHERE id = ?', JSON.stringify([{ name: 'outside.png', path: outside }]), fake.id)
    expect((await refused(() => call(methods, 'bots.chat.attachment', { botId, messageId: fake.id, index: 0 }))).code).toBe('stream_unknown')
  })

  it('refuses a way out of the folder, a link out of it, another bot\'s file, an SVG and a file over the limit', async () => {
    const folder = f.bots.service.filesFolderOf(botId)
    mkdirSync(folder, { recursive: true })
    const outside = join(dir, 'outside.png')
    writeFileSync(outside, png(100))
    const code = async (path: string): Promise<string> => (await refused(() => call(methods, 'bots.chat.file', { botId, path }))).code
    // A path that climbs out or starts anywhere else is refused as it comes.
    expect(await code('../outside.png')).toBe('bad_request')
    expect(await code(outside)).toBe('bad_request')
    // A link in the folder to a file or a folder outside it is not followed out.
    symlinkSync(outside, join(folder, 'link.png'))
    symlinkSync(dir, join(folder, 'away'))
    expect(await code('link.png')).toBe('stream_unknown')
    expect(await code('away/outside.png')).toBe('stream_unknown')
    // Another bot's file is not this bot's, whatever its place.
    const other = (await createBot(f, { name: 'Otto', reply: 'Hi.' })).botId
    const theirs = f.bots.service.filesFolderOf(other)
    mkdirSync(theirs, { recursive: true })
    writeFileSync(join(theirs, 'secret.png'), png(100))
    expect(await code('secret.png')).toBe('stream_unknown')
    expect(await code(`../${other}/secret.png`)).toBe('bad_request')
    expect((await readFile('secret.png', methods, other)).first.name).toBe('secret.png')
    // An SVG never goes, by its name or by its first bytes.
    writeFileSync(join(folder, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    writeFileSync(join(folder, 'fake.png'), '<svg onload="x()"/>')
    expect(await refused(() => call(methods, 'bots.chat.file', { botId, path: 'pic.svg' }))).toMatchObject({ code: 'conflict', details: { reason: 'svg' } })
    expect(await refused(() => call(methods, 'bots.chat.file', { botId, path: 'fake.png' }))).toMatchObject({ code: 'conflict', details: { reason: 'svg' } })
    // Over 25 MiB is read, as large as a file attached here; over that is refused before anything is read.
    const large = join(folder, 'large.bin')
    writeFileSync(large, '')
    truncateSync(large, 25 * 1024 * 1024 + 1)
    expect(await call(methods, 'bots.chat.file', { botId, path: 'large.bin' })).toMatchObject({ size: 25 * 1024 * 1024 + 1, offset: 0 })
    const big = join(folder, 'big.bin')
    writeFileSync(big, '')
    truncateSync(big, MAX_BOT_CHAT_ATTACHMENT_BYTES + 1)
    expect(await code('big.bin')).toBe('too_large')
    expect(await code('gone.png')).toBe('stream_unknown')
  })

  it('reads a picture the bot’s own words show anywhere on this computer through that message, and nothing else by it', async () => {
    // The screenshot a bot shows from a worktree, named as on Windows: a drive path with forward slashes.
    const shots = join(dir, 'wt', '.mousse-dev', 'qa', 'shots')
    mkdirSync(shots, { recursive: true })
    const data = png(100 * 1024)
    // A real PNG header: 640 by 480.
    Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0x80, 0, 0, 1, 0xe0]).copy(data, 8)
    writeFileSync(join(shots, 'guided.png'), data)
    writeFileSync(join(shots, 'beside.png'), png(100))
    writeFileSync(join(shots, 'notes.png'), 'not a picture')
    writeFileSync(join(shots, 'fake.png'), '<svg onload="x()"/>')
    writeFileSync(join(dir, 'away.png'), png(100))
    // Windows makes a link only with Developer Mode or administrator rights (#2251): without, that row is left out.
    const linked = (() => {
      try {
        symlinkSync(join(dir, 'away.png'), join(shots, 'link.png'))
        return true
      } catch {
        return false
      }
    })()
    const at = (name: string) => join(shots, name).replaceAll('\\', '/')
    const words = ['guided.png', 'notes.png', 'fake.png', 'link.png'].map((name) => `![${name}](${at(name)})`).join('\n')
    const shower = (await createBot(f, { name: 'Shotty', reply: `Done:\n\n${words}\n\nIn \`![code](${at('beside.png')})\`.` })).botId
    const reply = chatOf(f, shower).find((row) => row.author === 'bot' && row.text.startsWith('Done:'))!
    const { message: mine } = await f.bots.service.chatSend({ botId: shower, text: `Mine: ![x](${at('guided.png')})`, clientRequestId: 'shown-owner' })
    const place = (messageId: string, name: string) => shownFileRef(messageId, at(name))!
    const ref = place(reply.id, 'guided.png')

    // Listed under the place that names it through the message, described, and never by its path here.
    await vi.waitFor(async () => {
      const page = (await call(methods, 'bots.chat.list', { botId: shower })) as { messages: Array<{ id: string; text: string; pictures?: Record<string, unknown> }> }
      const row = page.messages.find((entry) => entry.id === reply.id)!
      expect(row.pictures?.[ref]).toEqual({ width: 640, height: 480, hash: createHash('sha256').update(data).digest('hex') })
      expectNoPathLeak(page.messages.map(({ text: _text, ...rest }) => rest), shots)
    }, { timeout: 5000, interval: 20 })
    // Read whole, a page at a time, as a file of the folder is.
    const read = await readFile(ref, methods, shower)
    expect(read.first).toMatchObject({ name: 'guided.png', mime: 'image/png', image: true, size: data.length })
    expect(read.data.equals(data)).toBe(true)

    const other = (await createBot(f, { name: 'Otto', reply: 'Hi.' })).botId
    // Each row: what a device names, of which bot, and how it is refused.
    const rows: Array<[string, string, string, { code: string; reason?: string }]> = [
      ['the owner’s words show it', shower, place(mine.id, 'guided.png'), { code: 'stream_unknown' }],
      ['the message names that file only in code', shower, place(reply.id, 'beside.png'), { code: 'stream_unknown' }],
      ['the message is another bot’s', other, ref, { code: 'stream_unknown' }],
      ['a file named a picture that is none', shower, place(reply.id, 'notes.png'), { code: 'conflict', reason: 'not_picture' }],
      ['an SVG under a picture’s name', shower, place(reply.id, 'fake.png'), { code: 'conflict', reason: 'svg' }],
      ...(linked ? [['a link to a file elsewhere', shower, place(reply.id, 'link.png'), { code: 'stream_unknown' }] as [string, string, string, { code: string }]] : []),
      ['a place not written for a message', shower, `.mousse-shown/${reply.id}/AAAA/guided.png`, { code: 'stream_unknown' }]
    ]
    for (const [why, id, path, expected] of rows) {
      const error = await refused(() => call(methods, 'bots.chat.file', { botId: id, path }))
      const reason = (error.details as { reason?: string } | undefined)?.reason
      expect({ why, code: error.code, ...(expected.reason ? { reason } : {}) }).toEqual({ why, ...expected })
    }
  })

  it('reads no file that has another name (a hard link, which can be outside), by its place or by its message', async () => {
    const folder = f.bots.service.filesFolderOf(botId)
    mkdirSync(folder, { recursive: true })
    const outside = join(dir, 'secret.png')
    writeFileSync(outside, png(100))
    linkSync(outside, join(folder, 'hard.png'))
    expect(await refused(() => call(methods, 'bots.chat.file', { botId, path: 'hard.png' }))).toMatchObject({ code: 'conflict', details: { reason: 'linked' } })
    // The phone's read by message refuses it too.
    const message = await sendWith([{ name: 'ok.png', data: png(100) }])
    const copy = f.bots.service.attachmentFile(botId, message.id, 0).path
    rmSync(copy)
    linkSync(outside, copy)
    expect(await refused(() => call(methods, 'bots.chat.attachment', { botId, messageId: message.id, index: 0 }))).toMatchObject({ code: 'conflict', details: { reason: 'linked' } })
  })

  it('lists a folder of the bot’s files folder: folders first, only what is inside it, and each file one it can read', async () => {
    type Listing = { entries: Array<{ name: string; kind: string; size?: number }>; more?: true }
    const list = async (path?: string, id = botId): Promise<Listing> => (await call(methods, 'bots.files.list', { botId: id, ...(path !== undefined ? { path } : {}) })) as Listing
    // A bot that has made nothing yet has an empty folder.
    expect(await list()).toEqual({ entries: [] })
    const folder = f.bots.service.filesFolderOf(botId)
    mkdirSync(join(folder, 'images', '2026'), { recursive: true })
    writeFileSync(join(folder, 'notes.md'), '# Notes')
    writeFileSync(join(folder, 'Brief.pdf'), 'pdf')
    writeFileSync(join(folder, 'images', 'cat.png'), png(100))
    writeFileSync(join(folder, 'images', '2026', 'dog.png'), png(50))
    // A link is never named: not one out of the folder, nor one to a file inside it.
    const outside = join(dir, 'outside.txt')
    writeFileSync(outside, 'secret')
    symlinkSync(outside, join(folder, 'away.txt'))
    symlinkSync(dir, join(folder, 'away'))
    symlinkSync(join(folder, 'notes.md'), join(folder, 'same.md'))
    expect(await list()).toEqual({ entries: [
      { name: 'images', kind: 'directory' },
      { name: 'Brief.pdf', kind: 'file', size: 3 },
      { name: 'notes.md', kind: 'file', size: 7 }
    ] })
    expect(await list('images')).toEqual({ entries: [{ name: '2026', kind: 'directory' }, { name: 'cat.png', kind: 'file', size: 100 }] })
    expect(await list('images/2026')).toEqual({ entries: [{ name: 'dog.png', kind: 'file', size: 50 }] })
    // A file with another name (a hard link, which may be a file outside) is not named, not even its size.
    const secret = join(dir, 'secret.txt')
    writeFileSync(secret, 'outside')
    linkSync(secret, join(folder, 'images', 'hard.txt'))
    expect((await list('images')).entries.map((entry) => entry.name)).toEqual(['2026', 'cat.png'])
    // A place a device could not name (over `MAX_BOT_FILE_PATH` in full) is not offered.
    const deep = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(250))
    mkdirSync(join(folder, ...deep), { recursive: true })
    writeFileSync(join(folder, ...deep, 'short.md'), '')
    writeFileSync(join(folder, ...deep, `${'x'.repeat(30)}.md`), '')
    expect((await list(deep.join('/'))).entries.map((entry) => entry.name)).toEqual(['short.md'])
    // Each file named reads through `bots.chat.file`, by the same place.
    expect((await readFile('images/2026/dog.png')).data.length).toBe(50)
    const code = async (path: string, id = botId): Promise<string> => (await refused(() => call(methods, 'bots.files.list', { botId: id, path }))).code
    // A way out is refused as it comes; a link out, a file, or a folder not there is a folder not there.
    expect(await code('..')).toBe('bad_request')
    expect(await code(dir)).toBe('bad_request')
    expect(await code('away')).toBe('stream_unknown')
    expect(await code('notes.md')).toBe('stream_unknown')
    expect(await code('gone')).toBe('stream_unknown')
    // Another bot's folder is its own: this bot's places name nothing there, and its own name nothing here.
    const other = (await createBot(f, { name: 'Otto', reply: 'Hi.' })).botId
    mkdirSync(join(f.bots.service.filesFolderOf(other), 'private'), { recursive: true })
    writeFileSync(join(f.bots.service.filesFolderOf(other), 'private', 'plan.txt'), 'theirs')
    expect(await code('private')).toBe('stream_unknown')
    expect(await code(`../${other}/private`)).toBe('bad_request')
    expect(await list('private', other)).toEqual({ entries: [{ name: 'plan.txt', kind: 'file', size: 6 }] })
  })

  it('names at most a page of a large folder, and says more', async () => {
    const folder = f.bots.service.filesFolderOf(botId)
    mkdirSync(folder, { recursive: true })
    for (let index = 0; index < BOT_FOLDER_MAX_ENTRIES + 5; index += 1) writeFileSync(join(folder, `f${String(index).padStart(4, '0')}.txt`), '')
    const listing = (await call(methods, 'bots.files.list', { botId })) as { entries: unknown[]; more?: true }
    expect(listing.entries).toHaveLength(BOT_FOLDER_MAX_ENTRIES)
    expect(listing.more).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(listing))).toBeLessThan(48 * 1024)
  })

  it('tells another device nothing of a picture outside the bot’s files: not its size, its hash or a drawing, through a link out, a hard link, or a file that became one since', async () => {
    const folder = f.bots.service.filesFolderOf(botId)
    mkdirSync(folder, { recursive: true })
    const sized = (width: number, height: number, mark: number): Buffer => {
      const data = png(2048)
      Buffer.concat([Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]), Buffer.from([0, 0, width >> 8, width & 255, 0, 0, height >> 8, height & 255])]).copy(data, 8)
      data[data.length - 1] = mark
      return data
    }
    // A protected picture outside the folder, 640 by 480.
    const away = mkdtempSync(join(tmpdir(), 'remote-bot-secret-'))
    const secret = join(away, 'secret.png')
    writeFileSync(secret, sized(640, 480, 1))
    // Reached from the folder through a junction (any account makes one on Windows) and through a hard link.
    symlinkSync(away, join(folder, 'away'), 'junction')
    linkSync(secret, join(folder, 'hard.png'))
    // And a picture of the bot's own, 320 by 240.
    const own = sized(320, 240, 2)
    writeFileSync(join(folder, 'own.png'), own)
    const words = [join(folder, 'away', 'secret.png'), join(folder, 'hard.png'), join(folder, 'own.png')].map((path, at) => `![${at}](${path})`).join(' ')
    const { message } = await f.bots.service.chatSend({ botId, text: words, clientRequestId: 'links-out' })
    const pictures = async () => ((await call(methods, 'bots.chat.list', { botId })) as { messages: Array<{ id: string; pictures?: Record<string, unknown> }> })
      .messages.find((entry) => entry.id === message.id)!.pictures
    // Only its own picture is described, as the device reads it.
    await vi.waitFor(async () => expect(await pictures()).toEqual({ 'own.png': { width: 320, height: 240, hash: createHash('sha256').update(own).digest('hex') } }), { timeout: 5000, interval: 20 })
    // This computer's own window is told of all three: the files are there, it is the device that may not know them.
    await vi.waitFor(async () => expect(Object.keys((await f.bots.service.chatListShown(botId)).messages.find((entry) => entry.id === message.id)!.pictures ?? {})).toHaveLength(3), { timeout: 5000, interval: 20 })
    // Their pages, described or drawn, are refused the same way.
    expect((await refused(() => call(methods, 'bots.chat.file', { botId, path: 'away/secret.png', describe: true, width: 320 }))).code).toBe('stream_unknown')
    expect(await refused(() => call(methods, 'bots.chat.file', { botId, path: 'hard.png', describe: true, width: 320 }))).toMatchObject({ code: 'conflict', details: { reason: 'linked' } })
    // The bot's own picture becomes a second name of the protected one: what was said of it before is said no more,
    // in a list or in a stream's first page.
    rmSync(join(folder, 'own.png'))
    linkSync(secret, join(folder, 'own.png'))
    // A stream's first page, taken before any read could find that out, says nothing of it from memory.
    const stream = botStreamSource({ personalBots: f.bots as unknown as BotStreamsBotsPort, orchestrator: new EventEmitter() }, 'nod_reader', botId)
    const snapshot = JSON.parse(JSON.stringify(stream.snapshot())) as { page: { messages: Array<{ id: string; pictures?: unknown }> } }
    expect(snapshot.page.messages.find((entry) => entry.id === message.id)!.pictures).toBeUndefined()
    expect(await pictures()).toBeUndefined()
    expect(devicePictureFiles(folder, botId, pictureInfos).known(join(folder, 'own.png'))).toBeUndefined()
    rmSync(away, { recursive: true, force: true })
  })

  it('opens a checked file only while it is that file: a link put at its name since is not followed', async () => {
    // As `openInside` compares it: the native form (a Windows temp folder can be named in its short 8.3 form).
    const root = realpathSync.native(dir)
    const away = mkdtempSync(join(tmpdir(), 'remote-bot-outside-'))
    const outside = join(away, 'secret.png')
    writeFileSync(outside, png(100))
    writeFileSync(join(root, 'other.png'), png(50))
    const checked = join(root, 'checked.png')
    const opens = async (): Promise<boolean> => {
      const opened = await openInside(root, checked)
      await opened?.handle.close()
      return Boolean(opened)
    }
    writeFileSync(checked, png(100))
    expect(await opens()).toBe(true)
    // Swapped for a link after the check, to a file out of the folder or to another inside it: neither is read.
    for (const target of [outside, join(root, 'other.png')]) {
      rmSync(checked)
      symlinkSync(target, checked)
      expect(await opens()).toBe(false)
    }
    rmSync(away, { recursive: true, force: true })
  })

  describe('files from another device', () => {
    const PHONE = { caller: { node: 'phone', user: 'u' } } as unknown as RpcContext
    const TABLET = { caller: { node: 'tablet', user: 'u' } } as unknown as RpcContext
    let staging: BotStaging
    let staged: RpcMethod[]
    beforeEach(() => {
      staging = new BotStaging({ folder: join(dir, 'staging'), limits: { callerFiles: 3, callerBytes: 200 * 1024 } })
      staged = remoteBotMethods({ bots: () => f.bots.service, staging })
    })
    afterEach(async () => {
      staging.close()
      await staging.settled()
    })

    /** Sends `data` a part at a time; answers its staged id. */
    const stage = async (data: Buffer, name = 'pic.png', caller = PHONE, id = botId): Promise<string> => {
      let stageId: string | undefined
      for (let offset = 0; offset < data.length;) {
        const part = data.subarray(offset, offset + 32 * 1024)
        const reply = (await call(staged, 'bots.stage', {
          botId: id, clientRequestId: `s-${offset}`, offset, dataB64: part.toString('base64'),
          ...(stageId ? { stage: stageId } : { name, size: data.length })
        }, caller)) as { stage: string; received: number }
        expect(reply.received).toBe(offset + part.length)
        stageId = reply.stage
        offset += part.length
      }
      return stageId!
    }

    it('a staged picture becomes the message\'s file in the bot\'s folder, read back the same', async () => {
      const data = png(70 * 1024)
      const id = await stage(data)
      expect(staging.count()).toBe(1)
      const { message } = (await call(staged, 'bots.chat.send', { botId, text: '', clientRequestId: 'with-pic', staged: [id] }, PHONE)) as { message: { attachments: Array<{ name: string; path: string; image?: true }> } }
      expect(message.attachments).toEqual([{ name: 'pic.png', mime: 'image/png', image: true, path: expect.stringMatching(/^attachments\/.+\/pic\.png$/) }])
      expect(readFileSync(join(f.bots.service.filesFolderOf(botId), message.attachments[0]!.path)).equals(data)).toBe(true)
      expect((await readFile(message.attachments[0]!.path, staged)).data.equals(data)).toBe(true)
      // Used once: the staged copy is gone, and naming it again is refused.
      expect(staging.count()).toBe(0)
      expect(await refused(() => call(staged, 'bots.chat.send', { botId, text: 'Again', clientRequestId: 'again', staged: [id] }, PHONE))).toMatchObject({ code: 'stream_unknown', details: { reason: 'stage_not_found' } })
    })

    it('refuses another device\'s or another bot\'s staged file, and one not all there', async () => {
      const id = await stage(png(1000))
      const other = (await createBot(f, { name: 'Otto', reply: 'Hi.' })).botId
      // Neither the file nor that it exists reaches another device or another bot's message.
      expect(await refused(() => call(staged, 'bots.chat.send', { botId, text: 'Mine', clientRequestId: 't1', staged: [id] }, TABLET))).toMatchObject({ code: 'stream_unknown', details: { reason: 'stage_not_found' } })
      expect(await refused(() => call(staged, 'bots.chat.send', { botId: other, text: 'Mine', clientRequestId: 't2', staged: [id] }, PHONE))).toMatchObject({ code: 'stream_unknown', details: { reason: 'stage_not_found' } })
      expect(await refused(() => call(staged, 'bots.stage', { botId, clientRequestId: 't3', offset: 1000, dataB64: 'aGk=', stage: id }, TABLET))).toMatchObject({ code: 'stream_unknown' })
      // Refused before anything ran: the file is still the phone's, whole and unused.
      expect(staging.count('phone')).toBe(1)
      const half = (await call(staged, 'bots.stage', { botId, clientRequestId: 'h1', offset: 0, dataB64: png(10).toString('base64'), name: 'half.png', size: 20 }, PHONE)) as { stage: string }
      expect(await refused(() => call(staged, 'bots.chat.send', { botId, text: 'Half', clientRequestId: 't4', staged: [half.stage] }, PHONE))).toMatchObject({ code: 'conflict', details: { reason: 'stage_incomplete' } })
      expect(staging.count('phone')).toBe(2)
    })

    it('takes an SVG from a phone, by its name or only by its bytes, as a file in the bot\'s folder that is never sent back', async () => {
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>')
      // Named SVG; SVG bytes under a picture's name; SVG behind a comment longer than the first part.
      const sent: Array<[string, Buffer]> = [
        ['drawing.svg', svg],
        ['notes.png', svg],
        ['notes.txt', Buffer.from(`<!--${'x'.repeat(40 * 1024)}-->${svg.toString()}`)]
      ]
      const ids: string[] = []
      for (const [name, data] of sent) ids.push(await stage(data, name))
      const { message } = (await call(staged, 'bots.chat.send', { botId, text: 'Drawings', clientRequestId: 'with-svg', staged: ids }, PHONE)) as { message: { attachments: Array<{ name: string; path: string }> } }
      expect(message.attachments.map((file) => file.name)).toEqual(sent.map(([name]) => name))
      const folder = f.bots.service.filesFolderOf(botId)
      for (const [index, file] of message.attachments.entries()) {
        expect(readFileSync(join(folder, file.path)).equals(sent[index]![1])).toBe(true)
        // The bot has it; no device is sent its bytes.
        expect(await refused(() => call(staged, 'bots.chat.file', { botId, path: file.path }, PHONE))).toMatchObject({ code: 'conflict', details: { reason: 'svg' } })
      }
      expect(staging.count()).toBe(0)
    })

    it('holds a device to its share of files and bytes', async () => {
      // 200 KiB per device here: a file that would pass it is refused at its first part, before anything is kept.
      expect(await refused(() => call(staged, 'bots.stage', { botId, clientRequestId: 'big', offset: 0, dataB64: 'aGk=', name: 'big.png', size: 201 * 1024 }, PHONE))).toMatchObject({ code: 'conflict', details: { reason: 'stage_full' } })
      for (let index = 0; index < 3; index += 1) await stage(png(100), `p${index}.png`)
      expect(await refused(() => call(staged, 'bots.stage', { botId, clientRequestId: 'fourth', offset: 0, dataB64: 'aGk=', name: 'p4.png', size: 2 }, PHONE))).toMatchObject({ code: 'conflict', details: { reason: 'stage_full' } })
      // Another device has its own share.
      expect(await stage(png(100), 'q.png', TABLET)).toMatch(/^bst_/)
    })

    it('holds all devices together to the area\'s bytes', async () => {
      staging = new BotStaging({ folder: join(dir, 'staging'), limits: { callerBytes: 200 * 1024, totalBytes: 300 * 1024 } })
      staged = remoteBotMethods({ bots: () => f.bots.service, staging })
      await stage(png(150 * 1024), 'a.png', PHONE)
      await stage(png(100 * 1024), 'b.png', TABLET)
      // Within the tablet's own share, past what all devices may hold.
      expect(await refused(() => call(staged, 'bots.stage', { botId, clientRequestId: 'more', offset: 0, dataB64: 'aGk=', name: 'c.png', size: 60 * 1024 }, TABLET))).toMatchObject({ code: 'conflict', details: { reason: 'stage_full' } })
      expect(staging.count()).toBe(2)
    })

    it('drops a file unused for its hour, off the disk too', async () => {
      let now = 1_000_000
      staging = new BotStaging({ folder: join(dir, 'staging'), clock: { now: () => now }, limits: { ttlMs: 60_000 } })
      staged = remoteBotMethods({ bots: () => f.bots.service, staging })
      const id = await stage(png(100))
      now += 60_001
      expect(await refused(() => call(staged, 'bots.chat.send', { botId, text: 'Late', clientRequestId: 'late', staged: [id] }, PHONE))).toMatchObject({ code: 'stream_unknown', details: { reason: 'stage_not_found' } })
      expect(staging.count()).toBe(0)
      await staging.settled()
      expect(readdirSync(staging.area)).toEqual([])
    })

    it('keeps nothing of a file a part of which fails', async () => {
      await expect(staging.begin('phone', botId, 'a.png', 10, png(20))).rejects.toMatchObject({ code: 'bad_request' })
      expect(staging.count()).toBe(0)
      const { stage: id } = await staging.begin('phone', botId, 'b.png', 200, png(100))
      await expect(staging.append('phone', botId, id, 50, png(50))).rejects.toMatchObject({ code: 'conflict', details: { reason: 'stage_offset' } })
      expect(staging.count()).toBe(0)
      await staging.settled()
      expect(readdirSync(staging.area)).toEqual([])
    })

    it('a part still being written when its file is dropped does not make the file again', async () => {
      const { stage: id } = await staging.begin('phone', botId, 'b.png', 200, png(100))
      const writing = staging.append('phone', botId, id, 100, png(100))
      expect(staging.dropWhere(() => true)).toBe(1)
      await expect(writing).rejects.toMatchObject({ code: 'stream_unknown', details: { reason: 'stage_not_found' } })
      await staging.settled()
      expect(readdirSync(staging.area)).toEqual([])
    })

    it('drops a device\'s files when it is blocked, leaves the account, no longer reaches the bot, or the bot goes', async () => {
      const OTHER = 'bot-ba9876543210'
      const lost = stagedFileLost({ bots: [botId], canReach: (_bot, node) => node !== 'far', blocked: (node) => node === 'bad', present: ['phone', 'bad', 'far'] })
      expect(lost(botId, 'phone')).toBe(false)
      expect([lost(botId, 'bad'), lost(botId, 'gone'), lost(botId, 'far'), lost(OTHER, 'phone')]).toEqual([true, true, true, true])
      // Without the account's devices known, only what is known drops a file.
      expect(stagedFileLost({ canReach: () => true, blocked: () => false })(botId, 'gone')).toBe(false)
      await stage(png(100))
      await stage(png(100), 'q.png', TABLET)
      expect(staging.dropWhere(stagedFileLost({ canReach: () => true, blocked: (node) => node === 'tablet' }))).toBe(1)
      expect(staging.count('tablet')).toBe(0)
      expect(staging.count('phone')).toBe(1)
    })

    it('leaves what earlier runs staged at the start, and tidies it in the background, never this run\'s files', async () => {
      const folder = join(dir, 'staging')
      mkdirSync(join(folder, 'run-old'), { recursive: true })
      writeFileSync(join(folder, 'run-old', 'bst_old'), 'x')
      writeFileSync(join(folder, 'loose'), 'x')
      const fresh = new BotStaging({ folder, limits: { tidyDelayMs: 60_000 } })
      const stop = fresh.start()
      expect(readdirSync(folder).sort()).toEqual(['loose', 'run-old'])
      await fresh.begin('phone', botId, 'p.png', 100, png(100))
      expect(await fresh.tidy()).toBe(2)
      expect(readdirSync(folder)).toEqual([basename(fresh.area)])
      expect(readdirSync(fresh.area)).toHaveLength(1)
      stop()
      fresh.close()
      await fresh.settled()
    })
  })

  it('renames a bot, lists its memory, and refuses to remove what it does not have before anything changes', async () => {
    expect(await call(methods, 'bots.update', { botId, name: 'Pip' })).toMatchObject({ bot: { id: botId, name: 'Pip' } })
    const memory = (await call(methods, 'bots.memory.list', { botId })) as { entries: unknown[]; gauge: string }
    expect(memory).toMatchObject({ entries: expect.any(Array), gauge: expect.any(String) })
    for (const [name, params] of [
      ['bots.reminders.cancel', { botId, reminderId: 'rem_00000000-0000-0000-0000-000000000000' }],
      ['bots.schedules.remove', { botId, scheduleId: 'nope' }],
      ['bots.permissions.revoke', { botId, permissionId: 'nope' }],
      ['bots.memory.forget', { botId, id: 'm999' }],
      ['bots.memory.edit', { botId, id: 'm999', text: 'Call me Sam.' }]
    ] as const) {
      const method = methods.find((entry) => entry.method === name)!
      // Refused by \`authorizeNew\`, before the dispatcher admits the call, so it is never an uncertain outcome.
      expect(() => method.authorizeNew!(params, context)).toThrow(NetError)
      expect((await refused(() => call(methods, name, params))).code).toBe('stream_unknown')
    }
  })

  it('refuses a custom slot or a schedule its computer can’t keep before the call is taken, with the reason and its words', async () => {
    /** The new call's check (`authorizeNew`): a refusal there fails the call plainly, never "it may have run". */
    const refusedFirst = async (name: RemoteBotMethod, params: Record<string, unknown>): Promise<NetError> => {
      const method = methods.find((entry) => entry.method === name)!
      const valid = method.validate!(params)
      method.authorize?.(valid, context)
      return refused(async () => method.authorizeNew!(valid, context))
    }
    const slot = (name: string, more: Record<string, unknown> = {}) => ({ botId, name, pick: null, ...more })
    const every = (minutes: number, more: Record<string, unknown> = {}) => ({ botId, when: { kind: 'interval', minutes }, prompt: 'Check the servers.', ...more })
    const many = <T>(count: number, item: (index: number) => T): T[] => Array.from({ length: count }, (_, index) => item(index))
    const cases: Array<[RemoteBotMethod, Record<string, unknown>, BotSetupRefusal, (() => void)?]> = [
      ['bots.model.setCustom', slot('Talk'), 'custom_slot_base'],
      ['bots.model.setCustom', slot('9lives'), 'custom_slot_name'],
      ['bots.model.setCustom', slot('research', { description: `Deep\n${'x'.repeat(MAX_BOT_CUSTOM_SLOT_DESCRIPTION)}` }), 'custom_slot_about'],
      ['bots.model.setCustom', slot('research'), 'custom_slot_missing'],
      ['bots.model.setCustom', slot('research', { pick: { instanceId: 'claude', model: 'opus' } }), 'custom_slot_limit',
        () => { vi.spyOn(f.bots, 'customSlots').mockReturnValue(many(MAX_BOT_CUSTOM_SLOTS, (index) => ({ name: `s${index}`, pick: null }))) }],
      ['bots.model.setCustom', slot('research', { pick: { instanceId: 'claude', model: 'no-such-model' } }), 'model_unavailable'],
      ['bots.schedules.add', every(400 * 24 * 60), 'schedule_invalid'],
      ['bots.schedules.add', { botId, when: { kind: 'cron', expr: '61 * * * *' }, prompt: 'Check the servers.' }, 'schedule_invalid'],
      ['bots.schedules.add', every(90, { model: 'no-such-model' }), 'model_unavailable'],
    ]
    const runs = f.bots.service.get(botId).runs.length
    for (const [name, params, reason, arrange] of cases) {
      arrange?.()
      try {
        const no = await refusedFirst(name, params)
        expect(no, reason).toMatchObject({ code: 'bad_request', message: BOT_SETUP_REFUSALS[reason](params), details: { reason } })
      } finally {
        vi.restoreAllMocks()
      }
    }
    // The schedule's words are its own: what is wrong with the cron field, not a generic refusal.
    expect(BOT_SETUP_REFUSALS.schedule_invalid({ when: { kind: 'cron', expr: '61 * * * *' }, prompt: 'x' })).not.toBe("This schedule can't be kept.")
    expect(f.bots.customSlots(botId)).toEqual([])
    expect(f.bots.service.get(botId).runs).toHaveLength(runs)
  })
})

function fakeTimers(timeouts: Array<() => void>) {
  return {
    setTimeout: (run: () => void) => timeouts.push(run),
    clearTimeout: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined
  }
}

function listsServices(bots: unknown): ListsServices {
  return {
    threads: Object.assign(new EventEmitter(), { listAllThreads: () => [] }),
    projects: { listProjects: () => [] },
    orchestrator: Object.assign(new EventEmitter(), { getTurnSnapshot: () => ({}) }),
    threadRuntimes: Object.assign(new EventEmitter(), { getActivitySnapshot: () => ({}) }),
    questions: new EventEmitter(),
    events: new EventEmitter(),
    platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } },
    personalBots: bots
  } as unknown as ListsServices
}

it('reports bots.browser.send at version 2, so a device sends typing for a focus, and keeps that focus', () => {
  expect(remoteBotVersions()['bots.browser.send']).toBe(2)
  const inputs = [{ seq: 1, focus: 3, input: { kind: 'back' } }]
  expect(validateRemoteBotParams('bots.browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_1', inputs }).inputs).toEqual(inputs)
})
