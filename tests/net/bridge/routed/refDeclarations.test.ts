/**
 * Every routed row and every event that crosses computers declares its reference fields, and the types refuse a row
 * or an event without a declaration (`refDeclarations.ts`).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { afterAll, describe, expect, it } from 'vitest'
import { ROUTED_METHODS } from '../../../../src/shared/bridge/routed'
import { EVENTS_READ_ELSEWHERE, ROUTED_EVENT_REFS, ROUTED_KEY_RULE, type EventRefs } from '../../../../src/shared/bridge/refDeclarations'
import { qualifyRoutedEvent } from '../../../../src/shared/bridge/routedIds'
import { qualifyBotResult } from '../../../../src/mms/bridge/routed/botIds'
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

  it('a row or an event without a declaration does not compile', () => {
    const from = (path: string): string => JSON.stringify(join(root, path).replace(/\.ts$/, ''))
    const errors = typeErrors(`
import type { RoutedRow } from ${from('src/shared/bridge/routed.ts')}
import { qualifyRoutedEvent } from ${from('src/shared/bridge/routedIds.ts')}
import { KEYS } from ${from('src/shared/bridge/refDeclarations.ts')}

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
`)
    // An unused @ts-expect-error is itself an error, so none at all means every marked line is refused and nothing else is.
    expect(errors).toEqual([])
  }, 120_000)
})
