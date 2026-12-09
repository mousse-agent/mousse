// @vitest-environment jsdom
/**
 * Tagging a bot of another computer that is not shared with this one (docs/bots.md, "Replies and tags across
 * computers"), as the owner sees it: an `@Loki` typed or picked becomes the same chip as a local bot's, in the composer
 * and in the sent message; a typed `@word` that names no bot it knows stays text; the owner's message shows its delivery
 * as a quiet mark. How it looks is checked in the real app (screenshots on the PR).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotTag } from '../../src/renderer/components/bots/BotTag'
import { tagDeliveryMark } from '../../src/renderer/components/bots/botChatShape'
import { botChipTokenFor, chipTypedBotNames, expandBotChips, findBotChips, tagTypedBots, type BotChipEntry, type BotChipRegistry, type TaggableBot } from '../../src/renderer/lib/composerBotChips'
import { useBotsStore } from '../../src/renderer/stores/botsStore'
import { DEFAULT_BOT_LOOK } from '../../src/shared/bots/personal/look'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PC = 'nod_0123456789abcdefghjkmnpqrs'
const LOKI_ID = `${PC}:loki`
const LOKI: TaggableBot = { id: LOKI_ID, name: 'Loki', look: DEFAULT_BOT_LOOK, computer: 'animatrix-k', across: true }
const BIG: TaggableBot = { id: 'big', name: 'Big Bot', look: DEFAULT_BOT_LOOK }

function registry() {
  const kept: BotChipRegistry = new Map()
  const register = (entry: BotChipEntry) => {
    const token = botChipTokenFor(entry, kept)
    kept.set(token, entry)
    return token
  }
  return { kept, register }
}

describe('a typed @Name', () => {
  it('for a bot it knows goes as that bot\'s tag; any other @word stays text', () => {
    expect(tagTypedBots('@Loki check the build', [LOKI])).toBe(`[@Loki](mousse://bot/${LOKI_ID}) check the build`)
    expect(tagTypedBots('hey @loki, and @Big Bot.', [LOKI, BIG])).toBe(`hey [@Loki](mousse://bot/${LOKI_ID}), and [@Big Bot](mousse://bot/big).`)
    expect(tagTypedBots('@Lokis and @coderabbitai and a@loki.com', [LOKI])).toBe('@Lokis and @coderabbitai and a@loki.com')
    expect(tagTypedBots('`@Loki` in code', [LOKI])).toBe('`@Loki` in code')
    // Already a tag: left as it is.
    const tagged = `[@Loki](mousse://bot/${LOKI_ID}) hi`
    expect(tagTypedBots(tagged, [LOKI])).toBe(tagged)
    expect(tagTypedBots('@Loki hi', [])).toBe('@Loki hi')
  })

  it('becomes its chip in the composer once a space follows it, and the chip goes out as the tag', () => {
    const { kept, register } = registry()
    const text = 'ask @Loki now'
    const chipped = chipTypedBotNames(text, [LOKI], register, { start: 9, end: 9 })
    const chips = findBotChips(chipped.value, kept)
    expect(chips).toEqual([expect.objectContaining({ botId: LOKI_ID, name: 'Loki', index: 4 })])
    expect(expandBotChips(chipped.value, kept)).toBe(`ask [@Loki](mousse://bot/${LOKI_ID}) now`)
    // The caret after the space stays after it.
    expect(chipped.value.charAt(chipped.map(10) - 1)).toBe(' ')
  })

  it('a name that holds another known name is one chip, not two', () => {
    const { kept, register } = registry()
    const alpha: TaggableBot = { id: 'alpha', name: 'Alpha @Beta', look: DEFAULT_BOT_LOOK }
    const beta: TaggableBot = { id: 'beta', name: 'Beta', look: DEFAULT_BOT_LOOK }
    const chipped = chipTypedBotNames('@Alpha @Beta ', [alpha, beta], register, { start: 12, end: 12 })
    expect(findBotChips(chipped.value, kept).map((chip) => chip.botId)).toEqual(['alpha'])
    expect(chipped.map(13)).toBe(chipped.value.length)
    expect(tagTypedBots('@Alpha @Beta hi', [alpha, beta])).toBe('[@Alpha @Beta](mousse://bot/alpha) hi')
  })

  it('stays text away from where typing just finished, or when it names no bot offered', () => {
    const { register } = registry()
    expect(chipTypedBotNames('@Loki was here, then more', [LOKI], register, { start: 20, end: 20 }).value).toBe('@Loki was here, then more')
    expect(chipTypedBotNames('@Hermes ', [LOKI], register, { start: 7, end: 7 }).value).toBe('@Hermes ')
  })
})

describe('the sent message', () => {
  let root: Root
  let host: HTMLElement
  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useBotsStore.setState({ reach: {}, reachSeen: {}, bots: [] })
  })

  it('shows a tag of a bot of another computer it knows as the bot chip, marked as on that computer', () => {
    useBotsStore.setState({ bots: [], reachSeen: { [LOKI_ID]: { name: 'Loki', computer: 'animatrix-k' } } })
    act(() => root.render(createElement(BotTag, { botId: LOKI_ID }, '@Loki')))
    const chip = host.querySelector('.bot-tag')!
    expect(chip.className).toBe('bot-tag is-across')
    expect(chip.textContent).toBe('Loki')
    expect(chip.getAttribute('title')).toBe('Loki on animatrix-k')
  })

  it('keeps a tag of a bot it does not know as quiet text', () => {
    useBotsStore.setState({ bots: [], reachSeen: {} })
    act(() => root.render(createElement(BotTag, { botId: LOKI_ID }, '@Loki')))
    expect(host.querySelector('.bot-tag')!.className).toBe('bot-tag is-gone')
  })
})

describe('delivery, on the owner\'s message', () => {
  it.each(['waiting', 'delivered'] as const)('%s shows nothing beyond the message and its chip', (state) => {
    expect(tagDeliveryMark({ state, name: 'Loki', computer: 'animatrix-k' })).toBeUndefined()
  })

  it.each(['refused', 'expired'] as const)('%s shows a quiet "Not delivered"', (state) => {
    expect(tagDeliveryMark({ state, name: 'Loki', computer: 'animatrix-k' })?.text).toBe('Not delivered')
  })
})

describe('the @ list after the window reconnects', () => {
  it('is read again even when the first read failed while disconnected', async () => {
    const { fakeBots, installPreload, summary } = await import('./fakeBotsClient')
    const { setBotsClient } = await import('../../src/renderer/stores/botsStore')
    const fake = fakeBots({ bots: [summary('orthivo')] })
    installPreload(fake)
    let up = false
    const view = { bots: [{ id: LOKI_ID, name: 'Loki', computer: 'animatrix-k' }], sent: [] }
    const down = () => { if (!up) throw new Error('disconnected') }
    const client = {
      ...fake.client,
      messages: async (...args: Parameters<typeof fake.client.messages>) => { down(); return fake.client.messages(...args) },
      reach: async () => { down(); return view }
    }
    setBotsClient(client)
    useBotsStore.getState().activate('p1')
    // Both first reads fail: no chat and no list are kept.
    await useBotsStore.getState().loadChat('orthivo').catch(() => undefined)
    await useBotsStore.getState().loadReach('orthivo')
    expect(useBotsStore.getState().chats.orthivo).toBeUndefined()
    expect(useBotsStore.getState().reach.orthivo).toBeUndefined()
    up = true
    fake.emit.reread()
    await vi.waitFor(() => expect(useBotsStore.getState().reach.orthivo?.bots).toEqual(view.bots))
    setBotsClient(null)
  })
})
