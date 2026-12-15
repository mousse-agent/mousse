/**
 * Every routed row and every event that crosses computers declares its reference fields, and the types refuse a row
 * or an event without a declaration (`refDeclarations.ts`).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { afterAll, describe, expect, it } from 'vitest'
import { ROUTED_METHODS, ROUTED_TRANSPORT_METHODS } from '../../../../src/shared/bridge/routed'
import { BOT_METHODS, type BotMethodRow } from '../../../../src/shared/bots/personal/methodTable'
import { PROTOCOL_EVENT_REFS } from '../../../../src/mms/protocol/eventRefs'
import { PROTOCOL_CONNECTION_EVENT_TYPES } from '../../../../src/mms/protocol/types'
import { EVENTS_READ_ELSEWHERE, ROUTED_EVENT_REFS, ROUTED_KEY_RULE, type EventRefs } from '../../../../src/shared/bridge/refDeclarations'
import { qualifyRoutedEvent } from '../../../../src/shared/bridge/routedIds'
import { qualifyBotEvent, qualifyBotResult } from '../../../../src/mms/bridge/routed/botIds'
import { BOT_STREAM_EVENT_TYPES, BRIDGE_ROUTED_EVENT_TYPES, BRIDGE_THREAD_EVENT_TYPES } from '../../../../src/shared/net/envelope'

const root = resolve(__dirname, '../../../..')
const scratch = mkdtempSync(join(tmpdir(), 'ref-declarations-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** The type errors of `source`, compiled with the main process's settings. */
function typeErrors(source: string): string[] {
  const file = join(scratch, 'probe.ts')
  writeFileSync(file, source)
  const config = ts.readConfigFile(join(root, 'tsconfig.node.json'), ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root)
  const program = ts.createProgram([file], { ...parsed.options, noEmit: true, skipLibCheck: true, noUnusedLocals: false })
  return ts
    .getPreEmitDiagnostics(program, program.getSourceFile(file))
    .map((d) => `${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`)
}

describe('reference declarations', () => {
  it('every routed row declares its references, and names the param that picks the computer', () => {
    for (const [method, row] of Object.entries(ROUTED_METHODS)) {
      expect(row.refs, method).toBeDefined()
      if (row.refs === 'none') continue
      // Today every routed result is read by the key rule; a row that stops relying on it says so with `'none'` or
      // without `keys`.
      expect(row.refs.keys, method).toBe('routed')
      if (row.target === 'computer') expect(row.refs.target, method).toBeUndefined()
      else expect(row.refs.target, method).toBeDefined()
    }
    expect(ROUTED_METHODS['threads.get'].refs).toMatchObject({ target: 'threadId', result: { threads: ['thread.id'] } })
    expect(ROUTED_METHODS['thread.snapshot'].refs).toMatchObject({ result: { transcript: true } })
    expect(ROUTED_METHODS['scheduled.run'].refs).toMatchObject({ params: { jobs: ['id'] } })
  })

  it('every event that crosses computers has a declaration', () => {
    for (const type of [...BRIDGE_THREAD_EVENT_TYPES, ...BRIDGE_ROUTED_EVENT_TYPES, ...BOT_STREAM_EVENT_TYPES])
      expect(ROUTED_EVENT_REFS[type], type).toBeDefined()
    expect(ROUTED_KEY_RULE.threads).toContain('threadId')
  })

  it('every event the router qualifies is read by the key rule, as every event was before declarations', () => {
    const elsewhere: readonly string[] = EVENTS_READ_ELSEWHERE
    for (const [type, refs] of Object.entries(ROUTED_EVENT_REFS)) {
      if (elsewhere.includes(type)) continue
      const declared = refs as EventRefs
      expect(declared === 'none' ? declared : declared.keys, type).toBe('routed')
    }
    // A thread's events keep naming the thread as the owner's.
    expect(qualifyRoutedEvent('turn.started', { threadId: 't' }, { node: 'own' })).toEqual({ threadId: 'own:t' })
  })

  // What a bot's stream record says is read by the bot rule (`botIds.ts`), never by `qualifyRoutedEvent`: the thread
  // a message came from is named as the owner's, as the router named it before.
  it.each([
    ['bots.message', { message: { seq: 1, author: 'owner', text: 'hi', fromThread: { threadId: 't' } } }, { message: { seq: 1, author: 'owner', text: 'hi', fromThread: { threadId: 'own:t' } } }],
    ['bots.changed', { bot: { id: 'b', homeThreadId: 'h', threads: [{ threadId: 't' }] } }, { bot: { id: 'own:b', homeThreadId: 'own:h', threads: [{ threadId: 'own:t' }] } }]
  ])('%s names the threads it carries as the owner\'s', (_type, data, named) => {
    expect(qualifyBotResult('own', data)).toEqual(named)
  })

  it('every bot method, transport row and daemon event declares its references', () => {
    for (const [method, row] of Object.entries(BOT_METHODS) as Array<[string, BotMethodRow]>) {
      // Every bot result is read by the bot rule today (`BotRouter`); a call about one bot runs on its computer.
      expect(row.refs, method).toMatchObject({ keys: 'bot' })
      if (row.refs !== 'none' && row.local?.keys.includes('botId')) expect(row.refs.target, method).toBe('botId')
    }
    for (const [method, row] of Object.entries(ROUTED_TRANSPORT_METHODS)) expect(row.refs, method).toBeDefined()
    // A stream's `subject` is a marker for the lists stream (`mousse:lists`), never declared as a thread.
    expect(ROUTED_TRANSPORT_METHODS['stream.open'].refs).toEqual({ target: ['threadId', 'botId'], params: { threads: ['threadId'], bots: ['botId'] } })
    for (const type of PROTOCOL_CONNECTION_EVENT_TYPES) expect(PROTOCOL_EVENT_REFS[type], type).toBeDefined()
    expect(PROTOCOL_EVENT_REFS['thread.message']).toBe(ROUTED_EVENT_REFS['thread.message'])
  })

  it('declares what the daemon really sends: appends, busy threads by id, jobs and their bots, a thread or bot that sent', () => {
    expect(PROTOCOL_EVENT_REFS['thread.message-appended']).toEqual({ keys: 'routed', transcript: true, text: ['thinking'] })
    expect(PROTOCOL_EVENT_REFS.activity).toEqual({ keys: 'routed', threads: ['activity{}'] })
    expect(PROTOCOL_EVENT_REFS['scheduled.updated']).toMatchObject({
      jobs: ['jobs[].id', 'jobs[].draft.draftId'],
      bots: expect.arrayContaining(['jobs[].bot.botId', 'jobs[].heldTo.botId']),
      threads: ['jobs[].draft.managerThreadId']
    })
    expect(PROTOCOL_EVENT_REFS['scheduled.status']).toMatchObject({ jobs: ['status.activeJobId', 'status.activeJobIds[]'] })
    expect(PROTOCOL_EVENT_REFS['scheduled.runEnded']).toMatchObject({ jobs: ['jobId'] })
    expect(PROTOCOL_EVENT_REFS['bots.changed']).toMatchObject({ bots: ['botId', 'bot.id', 'grant'] })
    expect(PROTOCOL_EVENT_REFS['threads.updated']).toMatchObject({ jobs: ['threads[].scheduledJobId'], bots: ['threads[].startedByBot.botId', 'threads[].answeredAs.botId'] })
    const rows = BOT_METHODS as Record<string, BotMethodRow>
    expect(rows['bots.threadMessage.send'].refs).toMatchObject({ params: { threads: ['thread.id'], pointers: ['thread.id'] } })
    expect(rows['bots.botMessage.send'].refs).toMatchObject({ params: { bots: ['from.botId'], pointers: ['from.botId'] } })
    expect(rows['bots.botMessage.news'].refs).toMatchObject({ params: { bots: ['from.botId'], pointers: ['from.botId'] } })
  })

  // What a window here is given for a bot of another computer, made from the declarations (`BOT_EVENT_REFS`): the bot by
  // its qualified id, its words' thread links named with its computer, and its message and row read by the bot rule.
  const bot = { node: 'pc', qualified: 'pc:b1' }
  it.each([
    ['bots.message' as const, { botId: 'b1', message: { seq: 1, author: 'bot', text: 'see mousse://thread/t1', threadId: 't2' } }, { botId: 'pc:b1', message: { seq: 1, author: 'bot', text: 'see mousse://thread/pc:t1', threadId: 'pc:t2' } }],
    ['bots.changed' as const, { botId: 'b1', bot: { id: 'b1', homeThreadId: 'h' } }, { botId: 'pc:b1', bot: { id: 'pc:b1', homeThreadId: 'pc:h' } }],
    ['bots.changed' as const, { botId: 'b1', reread: true }, { botId: 'pc:b1', reread: true }],
    ['bots.changed' as const, { botId: 'b1', grant: 'b1' }, { botId: 'pc:b1', grant: 'pc:b1' }],
    ['bots.activity' as const, { activationId: 'a', chip: null }, { activationId: 'a', chip: null, botId: 'pc:b1' }],
    ['bots.reply' as const, { botId: 'b1', messageId: 'm', text: 'r mousse://thread/t5', added: true }, { botId: 'pc:b1', messageId: 'm', text: 'r mousse://thread/pc:t5', added: true }],
    ['bots.reply' as const, { botId: 'b1', messageId: 'm', added: false }, { botId: 'pc:b1', messageId: 'm', added: false }],
    ['bots.usage' as const, { botId: 'b1', usage: null }, { botId: 'pc:b1', usage: null }]
  ])('%s is named as its declaration says', (type, data, named) => {
    expect(qualifyBotEvent(type, data, bot)).toEqual(named)
  })

  it('a row or an event without a declaration does not compile', () => {
    const from = (path: string): string => JSON.stringify(join(root, path).replace(/\.ts$/, ''))
    const errors = typeErrors(`
import type { RoutedRow } from ${from('src/shared/bridge/routed.ts')}
import { qualifyRoutedEvent } from ${from('src/shared/bridge/routedIds.ts')}
import { KEYS } from ${from('src/shared/bridge/refDeclarations.ts')}
import type { BotMethodRow } from ${from('src/shared/bots/personal/methodTable.ts')}
import type { RoutedTransportRow } from ${from('src/shared/bridge/routed.ts')}
import type { EventSequenceRing } from ${from('src/mms/protocol/eventRing.ts')}
import type { DaemonProtocolEvent } from ${from('src/mms/protocol/types.ts')}
import type { DomainHandlerRegistry } from ${from('src/mms/protocol/domainRegistry.ts')}
import type { ExtensionMethodHandler } from ${from('src/mms/extensions/registerMethods.ts')}
import type { ExtensionPanelMethodHandler } from ${from('src/mms/extensions/registerPanelMethods.ts')}

export const declared: RoutedRow = { capability: 'read', durable: false, version: 1, target: 'thread', keys: ['threadId'], via: 'protocol', refs: KEYS }
export const none: RoutedRow = { capability: 'read', durable: false, version: 1, target: 'thread', keys: ['threadId'], via: 'protocol', refs: 'none' }
// @ts-expect-error a row must declare its references
export const undeclared: RoutedRow = { capability: 'read', durable: false, version: 1, target: 'thread', keys: ['threadId'], via: 'protocol' }

qualifyRoutedEvent('thread.message', {}, { node: 'n' })
// @ts-expect-error an event must be declared in ROUTED_EVENT_REFS before it is qualified
qualifyRoutedEvent('thread.undeclared', {}, { node: 'n' })
// @ts-expect-error a bot's stream record is read by the bot rule, not by the router
qualifyRoutedEvent('bots.message', {}, { node: 'n' })
// @ts-expect-error a terminal's output names only its terminal
qualifyRoutedEvent('pty.data', {}, { node: 'n' })

export const botRow: BotMethodRow = { level: 'use', refs: 'none' }
// @ts-expect-error a bot method must declare its references
export const undeclaredBot: BotMethodRow = { level: 'use' }
export const transport: RoutedTransportRow = { capability: 'read', version: 1, keys: [], required: [], refs: 'none' }
// @ts-expect-error a transport row must declare its references
export const undeclaredTransport: RoutedTransportRow = { capability: 'read', version: 1, keys: [], required: [] }
// @ts-expect-error every event the daemon sends has a declared type
export const undeclaredEvent: DaemonProtocolEvent = { kind: 'event', sequence: 1, type: 'thread.undeclared', data: {}, ts: '' }
export const appended: DaemonProtocolEvent = { kind: 'event', sequence: 1, type: 'thread.message-appended', data: {}, ts: '' }
declare const registry: DomainHandlerRegistry
registry.register({ method: 'probe.declared', scope: 'profile', validate: () => ({}), handle: () => null, refs: 'none' })
// @ts-expect-error a domain method must declare its references
registry.register({ method: 'probe.undeclared', scope: 'profile', validate: () => ({}), handle: () => null })
export const extension: ExtensionMethodHandler<{}> = { method: 'extensions.list', refs: KEYS, validate: () => ({}), handle: async () => null }
// @ts-expect-error an extension method must declare its references
export const undeclaredExtension: ExtensionMethodHandler<{}> = { method: 'extensions.list', validate: () => ({}), handle: async () => null }
export const panel: ExtensionPanelMethodHandler<{}> = { method: 'extensions.panel.open', refs: KEYS, validate: () => ({}), handle: async () => null }
// @ts-expect-error an extension panel method must declare its references
export const undeclaredPanel: ExtensionPanelMethodHandler<{}> = { method: 'extensions.panel.open', validate: () => ({}), handle: async () => null }
declare const ring: EventSequenceRing
ring.push('threads.updated', {})
// @ts-expect-error a daemon event must be a ProtocolEventType, each declared in PROTOCOL_EVENT_REFS
ring.push('threads.undeclared', {})
`)
    // An unused @ts-expect-error is itself an error, so none at all means every marked line is refused and nothing else is.
    expect(errors).toEqual([])
  }, 120_000)
})
