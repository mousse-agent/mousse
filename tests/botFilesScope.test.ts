import { describe, expect, it } from 'vitest'
import { BOT_FILES_UNAVAILABLE, checkedFilesRoot, filesScopeParams } from '../src/main/ipc/botFilesScope'
import { FILES_BOT_HOME_CAPABILITY } from '../src/mms/protocol/types'
import { filesThreadId } from '../src/shared/botFilesScope'

/** The window's side of a bot's Files panel: a bot scope reaches only a service that answers for it, and is shown only on its answer. */
describe("a window's bot files scope", () => {
  const scope = { threadId: 'home-1', botId: 'bot-1' }
  const current = [FILES_BOT_HOME_CAPABILITY]

  it('sends a bot scope as the thread and the bot, and a thread or project as before', () => {
    expect(filesScopeParams(undefined, scope, current)).toEqual({ threadId: 'home-1', botId: 'bot-1' })
    expect(filesScopeParams('p1', 'thread-1', [])).toEqual({ projectId: 'p1', threadId: 'thread-1' })
    expect(filesScopeParams(undefined, null, undefined)).toEqual({})
  })

  it('refuses a bot scope an older service, another computer or a project would answer for another folder', () => {
    expect(() => filesScopeParams(undefined, scope, [])).toThrow(BOT_FILES_UNAVAILABLE)
    expect(() => filesScopeParams(undefined, scope, undefined)).toThrow(BOT_FILES_UNAVAILABLE)
    expect(() => filesScopeParams('p1', scope, current)).toThrow(BOT_FILES_UNAVAILABLE)
    expect(() => filesScopeParams(undefined, { threadId: 'computer-2:home-1', botId: 'bot-1' }, current)).toThrow(BOT_FILES_UNAVAILABLE)
    expect(() => filesScopeParams(undefined, { threadId: 'home-1' }, current)).toThrow(BOT_FILES_UNAVAILABLE)
  })

  it('takes a bot folder only when the service names that bot', () => {
    expect(checkedFilesRoot({ root: '/p/bots/files/bot-1', bot: { botId: 'bot-1' } }, scope)).toBe('/p/bots/files/bot-1')
    expect(() => checkedFilesRoot({ root: '/home/me' }, scope)).toThrow(BOT_FILES_UNAVAILABLE)
    expect(() => checkedFilesRoot({ root: '/p/bots/files/bot-2', bot: { botId: 'bot-2' } }, scope)).toThrow(BOT_FILES_UNAVAILABLE)
    expect(checkedFilesRoot({ root: '/home/me' }, 'thread-1')).toBe('/home/me')
  })

  it('reads the thread id of either reference', () => {
    expect(filesThreadId(scope)).toBe('home-1')
    expect(filesThreadId('t')).toBe('t')
    expect(filesThreadId(null)).toBeUndefined()
  })
})
