/**
 * The marks this computer keeps on bots (`bots.marks.*`, `bot-marks.json`): pin, hide, mute and marked unread for its
 * own bots and the other computers' alike, asked for by a window of this computer only, kept across a restart, and
 * dropped with a bot of this computer that is gone for good. A bot of another computer that is lost takes its marks
 * with it in `tests/net/bridge/routed/remoteBotRegistry.test.ts`.
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** The next writes of the marks file that fail, as a full disk would. */
const writes = vi.hoisted(() => ({ fail: 0 }))
vi.mock('../../src/mms/data/AtomicFs', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/mms/data/AtomicFs')>()
  return {
    ...real,
    atomicWriteJsonSync: (...args: Parameters<typeof real.atomicWriteJsonSync>) => {
      if (writes.fail > 0) {
        writes.fail -= 1
        throw new Error('The disk is full.')
      }
      return real.atomicWriteJsonSync(...args)
    }
  }
})
import { BOT_MARKS_FILE, BotMarksStore } from '../../src/mms/bots/marks/BotMarksStore'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-marks-'))
  dirs.push(dir)
  return join(dir, 'bots')
}

const NODE = `nod_${'a'.repeat(26)}`
const REMOTE = `${NODE}:inbox-helper`
const T0 = Date.parse('2026-11-28T09:00:00.000Z')

describe('the marks on disk', () => {
  it('are kept across a restart, an earlier pin keeps its time, and a bot with no marks left has no entry', () => {
    const dir = folder()
    let now = T0
    const store = new BotMarksStore(dir, () => now)
    store.set('desk-helper', 'pinned', true)
    now += 60_000
    store.set('desk-helper', 'pinned', true)
    store.set(REMOTE, 'hidden', true)
    store.set(REMOTE, 'muted', true)
    store.set('desk-helper', 'unread', true)
    const again = new BotMarksStore(dir)
    expect(again.list()).toEqual({ 'desk-helper': { pinnedAt: '2026-11-28T09:00:00.000Z', unread: true }, [REMOTE]: { hidden: true, muted: true } })
    again.set(REMOTE, 'hidden', false)
    again.set(REMOTE, 'muted', false)
    expect(JSON.parse(readFileSync(join(dir, BOT_MARKS_FILE), 'utf8'))).toEqual({ version: 1, bots: { 'desk-helper': { pinnedAt: '2026-11-28T09:00:00.000Z', unread: true } } })
  })

  it('keeps no change it could not write, so the same change is written whole when tried again', () => {
    const dir = folder()
    const store = new BotMarksStore(dir)
    store.set(REMOTE, 'muted', true)
    writes.fail = 1
    expect(() => store.set('desk-helper', 'pinned', true)).toThrow('The disk is full.')
    expect(store.list()).toEqual({ [REMOTE]: { muted: true } })
    store.set('desk-helper', 'pinned', true)
    expect(Object.keys(new BotMarksStore(dir).list()).sort()).toEqual([REMOTE, 'desk-helper'].sort())
    writes.fail = 1
    expect(() => store.dropComputer(NODE)).toThrow('The disk is full.')
    expect(store.dropComputer(NODE)).toBe(true)
    expect(new BotMarksStore(dir).list()).toEqual({ 'desk-helper': { pinnedAt: expect.any(String) } })
  })

  it('never writes over a file there that it can\'t read: it is set aside on the first change', () => {
    const dir = folder()
    mkdirSync(dir, { recursive: true })
    const file = join(dir, BOT_MARKS_FILE)
    const saved = JSON.stringify({ version: 1, bots: { 'desk-helper': { muted: true } } })
    writeFileSync(file, saved)
    chmodSync(file, 0o000)
    const store = new BotMarksStore(dir)
    expect(store.list()).toEqual({})
    store.set(REMOTE, 'pinned', true)
    const aside = readdirSync(dir).filter((name) => name.startsWith(`${BOT_MARKS_FILE}.corrupt-`))
    expect(aside).toHaveLength(1)
    chmodSync(join(dir, aside[0]), 0o600)
    expect(readFileSync(join(dir, aside[0]), 'utf8')).toBe(saved)
    expect(Object.keys(new BotMarksStore(dir).list())).toEqual([REMOTE])
  })
})

describe('bots.marks.list and bots.marks.set', () => {
  const setup = (bots: string[] = ['desk-helper'], listed: string[] = [REMOTE]) => {
    const botMarks = new BotMarksStore(folder())
    const emit = vi.fn()
    const botRouter = { list: () => listed.map((id) => ({ id })) }
    const mms = { botMarks, events: { emit }, botRouter, personalBots: { botName: (botId: string) => (bots.includes(botId) ? 'A bot' : undefined) } }
    const connection = (over: Record<string, unknown> = {}) => ({ id: 'conn-1', clientType: 'gui', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>(), ...over })
    const call = (method: string, params: unknown, conn = connection()) => dispatchMethod({ mms, connection: conn } as unknown as HandlerContext, method, params)
    return { botMarks, emit, call, connection }
  }

  it('are a window\'s of this computer only: a command line, another computer and the renderer\'s bridge are refused', async () => {
    const { call, connection, botMarks } = setup()
    for (const stranger of [connection({ clientType: 'cli' }), connection({ clientType: 'bridge' }), connection({ bridgeCaller: { node: NODE, user: 'u', maxPermissionMode: 'ask' } })]) {
      await expect(call('bots.marks.set', { botId: 'desk-helper', mark: 'pinned', on: true }, stranger)).rejects.toMatchObject({ code: 'forbidden' })
      await expect(call('bots.marks.list', {}, stranger)).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect(botMarks.list()).toEqual({})
  })
})
