/**
 * "Use the browser": one bot permission for every browser tool, asked for once in plain words and
 * remembered. A bot with it gets the browser tools on its own browser and no refusal; without it,
 * one ask whatever browser tool it names; other Mousse tools that reach other threads stay refused.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_ASK_DUPLICATE_TEXT, BOT_ASK_REFUSED_TEXT } from '../../src/mms/bots/activation/BotEngine'
import type { BotBrowserHost } from '../../src/mms/bots/activation/dispatcher'
import { askFingerprintOf } from '../../src/mms/bots/chat/projection'
import { compileBotThread } from '../../src/mms/bots/grants/compile'
import { withPermission } from '../../src/shared/bots/personal/escalation'
import { BOT_BROWSER_TOOLS, botStarterManifest, describeManifest, manifestProblem } from '../../src/shared/bots/personal/manifest'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

const browserFingerprint = askFingerprintOf({ tool: 'browser' })
const act: NormalisedCall = { kind: 'app', tool: 'browser_act', args: { action: { type: 'click' } } }

describe('the browser permission, in plain words', () => {
  it('allowing any browser tool grants the browser as a whole, and the grant is valid', () => {
    const granted = withPermission(botStarterManifest(), { tool: 'browser_act' })
    expect(granted.appTools).toContain('browser')
    expect(granted.appTools.filter((tool) => tool.startsWith('browser'))).toEqual(['browser'])
    expect(manifestProblem(granted)).toBeUndefined()
    expect(describeManifest(granted).map((line) => line.text)).toContain('Use the browser')
    // A raw browser tool is not a grant of its own: only "browser" is.
    expect(manifestProblem({ ...botStarterManifest(), appTools: [...botStarterManifest().appTools, 'browser_act'] })).toMatch(/can't be given the Mousse tool browser_act/)
  })

  it('compiles to the browser tools, the handoff tool included; nothing without it', () => {
    // A run's main turn (`owner`), as the engine compiles it.
    const compile = (appTools: string[]) => compileBotThread({
      grant: { ...botStarterManifest(), appTools }, digest: 'd', thread: {}, scratch: '/tmp/mousse-browser-grant-scratch', profileHome: '/tmp/mousse-browser-grant-home',
      nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 60_000 }, botTools: { escalate: true, consult: false, memory: true, owner: true }
    })
    const withBrowser = compile([...botStarterManifest().appTools, 'browser'])
    if (!withBrowser.ok) throw new Error(withBrowser.error.message)
    expect(withBrowser.permissions.browser).toBe(true)
    for (const tool of BOT_BROWSER_TOOLS) {
      expect(withBrowser.permissions.appTools).toContain(tool)
      expect(withBrowser.policy.tools!.allow).toContain(tool)
    }
    expect(withBrowser.permissions.appTools).not.toContain('browser')
    expect(withBrowser.permissions.appTools).toContain('browser_request_human')
    const without = compile(botStarterManifest().appTools)
    if (!without.ok) throw new Error(without.error.message)
    expect(without.permissions.browser).toBeUndefined()
    expect(without.permissions.appTools.some((tool) => tool.startsWith('browser'))).toBe(false)
  })

  it('a subagent or a consult gets the browser but never asks the owner to step in', () => {
    const compile = (botTools: NonNullable<Parameters<typeof compileBotThread>[0]['botTools']>) => compileBotThread({
      grant: { ...botStarterManifest(), appTools: [...botStarterManifest().appTools, 'browser'] }, digest: 'd', thread: {}, scratch: '/tmp/mousse-browser-grant-scratch',
      profileHome: '/tmp/mousse-browser-grant-home', nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 60_000 }, botTools
    })
    for (const botTools of [{ escalate: false, consult: false, memory: false, subagent: true, owner: true }, { escalate: false, consult: false, memory: false }]) {
      const compiled = compile(botTools)
      if (!compiled.ok) throw new Error(compiled.error.message)
      expect(compiled.policy.tools!.allow).toContain('browser_act')
      expect(compiled.policy.tools!.allow).not.toContain('browser_request_human')
    }
  })
})

describe('a bot asking for and using the browser', () => {
  let f: BotFixture
  let botId: string
  let turns: Array<{ botId: string; activationId: string; lane: string; homeThreadId: string; filesFolder?: string }>
  let ended: string[]

  beforeEach(async () => {
    f = botFixture()
    turns = []
    ended = []
    const browser: BotBrowserHost = {
      turn: (input) => {
        turns.push({ botId: input.botId, activationId: input.activationId, lane: input.lane, homeThreadId: input.homeThreadId, filesFolder: input.filesFolder })
        return { binding: { mode: 'structured' } as never, runtime: { resolveTarget: () => ({ backend: 'managed-chromium' }), dispatch: async () => ({}) } }
      },
      activationEnded: (input) => { ended.push(input.activationId) }
    }
    f.host.browser = browser
    botId = (await createBot(f, { name: 'Noobesh', reply: 'Hello.', commands: false })).botId
  })

  afterEach(() => f.close())

  const chat = async (text: string, id: string) => {
    await f.bots.service.chatSend({ botId, text, clientRequestId: id })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    return { activation, ...(await start(f, activation.id)) }
  }
  const run = async (id: string) => {
    const activation = await f.bots.activate({ botId, input: 'Check the site', clientRequestId: id })
    return { activation, ...(await start(f, activation.id)) }
  }

  it('a browser call without the grant is a wall in the chat and one ask in a run, both "use the browser"; after Not now, none until the owner writes', async () => {
    const chatTurn = await chat('Open the site', 'm1')
    expect(chatTurn.prepared.authority.check(act)).toMatchObject({ ok: false, wall: { kind: 'escalated', permission: 'use the browser' } })
    await finish(f, chatTurn.payload, 'interrupted', { text: 'May I use the browser?', outcome: { interruptedBy: 'bot_wall' } })
    expect(chatOf(f, botId).at(-1)!.ask).toMatchObject({ title: 'use the browser' })
    await f.bots.service.answer(botId, chatOf(f, botId).at(-1)!.ask!.askId, 'not_now')
    // Right after Not now, asking again is a repeat (#1363): refused, no card.
    const early = await run('r0')
    expect(early.prepared.authority.check(act)).toMatchObject({ ok: false, refused: { text: BOT_ASK_DUPLICATE_TEXT, askId: '' } })
    await finish(f, early.payload, 'completed', { text: 'Report: skipped the site.' })
    expect(f.store.openAsks(botId)).toEqual([])
    await f.bots.service.chatSend({ botId, text: 'Try the site again later', clientRequestId: 'm2' })
    const runTurn = await run('r1')
    expect(runTurn.prepared.authority.check(act)).toMatchObject({ ok: false, refused: { text: BOT_ASK_REFUSED_TEXT } })
    expect(runTurn.prepared.authority.check({ kind: 'app', tool: 'browser_observe', args: {} })).toMatchObject({ ok: false, refused: { askId: f.store.openAsks(botId)[0]!.id } })
    await finish(f, runTurn.payload, 'completed', { text: 'Report: skipped the site.' })
    expect(f.store.openAsks(botId)).toMatchObject([{ fingerprint: browserFingerprint, title: 'use the browser' }])
  })
})
